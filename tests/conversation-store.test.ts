// Regression coverage for the bridge's read-only view of agy's conversation store. The resume check and the
// silent-retry/step-inspection reads take a recorded step count and must select the steps added after it, even when
// `idx` is not a dense zero-based sequence.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	checkConversation,
	conversationDbPath,
	readBackendAttempts,
	readConversationSteps,
	readErrorSteps,
	stepCount,
} from "../src/conversation-store.ts";

const SESSION = "12345678-1234-1234-1234-123456789abc";
const USER_INPUT = 14;
const PLANNER = 15;
const ERROR = 17;

interface StepRow {
	idx: number;
	stepType: number;
	payload?: string;
}

interface Fixture {
	geminiDir: string;
	append(rows: StepRow[]): Promise<void>;
	cleanup(): Promise<void>;
}

const backendPayload = (attempt: number): string =>
	`API error (attempt ${attempt}): Error 503, Message: busy, Status: UNAVAILABLE`;

function insertRows(db: DatabaseSync, rows: StepRow[]): void {
	const insert = db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)");
	for (const row of rows) insert.run(row.idx, row.stepType, row.payload ?? "{}");
}

async function conversationFixture(rows: StepRow[]): Promise<Fixture> {
	const root = await mkdtemp(path.join(os.tmpdir(), "agy-conversation-store-"));
	const geminiDir = path.join(root, "gemini");
	const file = conversationDbPath(geminiDir, SESSION);
	await mkdir(path.dirname(file), { recursive: true });
	const db = new DatabaseSync(file);
	try {
		db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload TEXT)");
		insertRows(db, rows);
	} finally {
		db.close();
	}
	return {
		geminiDir,
		async append(more) {
			const writer = new DatabaseSync(file);
			try {
				insertRows(writer, more);
			} finally {
				writer.close();
			}
		},
		async cleanup() {
			await rm(root, { recursive: true, force: true });
		},
	};
}

test("conversation store: dense zero-based idx keeps step counts and new-step inspection exact", async () => {
	const fixture = await conversationFixture([
		{ idx: 0, stepType: USER_INPUT },
		{ idx: 1, stepType: PLANNER },
		{ idx: 2, stepType: ERROR, payload: backendPayload(1) },
		{ idx: 3, stepType: PLANNER },
	]);
	try {
		const { geminiDir } = fixture;
		assert.equal(await stepCount(geminiDir, SESSION), 4);
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 0), { steps: 4, promptsSince: 1 });
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 3), { steps: 4, promptsSince: 0 });
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 4), { steps: 4, promptsSince: 0 });
		assert.equal(await checkConversation(geminiDir, SESSION, 4), "continued");
		assert.deepEqual(await readBackendAttempts(geminiDir, SESSION, 2), [
			{ idx: 2, attempt: 1, detail: "Error 503, Message: busy, Status: UNAVAILABLE" },
		]);
		assert.deepEqual(await readErrorSteps(geminiDir, SESSION, 2), [
			{ idx: 2, kind: "backend", detail: "attempt 1: Error 503, Message: busy, Status: UNAVAILABLE" },
		]);

		await fixture.append([{ idx: 4, stepType: ERROR, payload: backendPayload(2) }]);
		assert.equal(await stepCount(geminiDir, SESSION), 5);
		assert.equal(await checkConversation(geminiDir, SESSION, 4), "continued");
		assert.deepEqual(await readBackendAttempts(geminiDir, SESSION, 4), [
			{ idx: 4, attempt: 2, detail: "Error 503, Message: busy, Status: UNAVAILABLE" },
		]);
		assert.deepEqual(await readErrorSteps(geminiDir, SESSION, 4), [
			{ idx: 4, kind: "backend", detail: "attempt 2: Error 503, Message: busy, Status: UNAVAILABLE" },
		]);

		await fixture.append([{ idx: 5, stepType: USER_INPUT }]);
		assert.equal(await stepCount(geminiDir, SESSION), 6);
		assert.equal(await checkConversation(geminiDir, SESSION, 5), "prompted");
		assert.equal(await checkConversation(geminiDir, SESSION, 6), "continued");
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 5), { steps: 6, promptsSince: 1 });
		assert.equal(await checkConversation(geminiDir, SESSION, 7), "lost");
		assert.equal(await checkConversation(geminiDir, "12345678-1234-1234-1234-123456789fff", 1), "lost");
	} finally {
		await fixture.cleanup();
	}
});

test("conversation store: non-zero-based idx counts steps and inspects only steps added after the recorded count", async () => {
	const fixture = await conversationFixture([
		{ idx: 12, stepType: ERROR, payload: backendPayload(1) },
		{ idx: 10, stepType: PLANNER },
		{ idx: 11, stepType: USER_INPUT },
	]);
	try {
		const { geminiDir } = fixture;
		assert.equal(await stepCount(geminiDir, SESSION), 3);
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 1), { steps: 3, promptsSince: 1 });
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 2), { steps: 3, promptsSince: 0 });
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 3), { steps: 3, promptsSince: 0 });
		assert.equal(await checkConversation(geminiDir, SESSION, 3), "continued");
		assert.deepEqual(await readBackendAttempts(geminiDir, SESSION, 3), []);
		assert.deepEqual(await readErrorSteps(geminiDir, SESSION, 3), []);

		await fixture.append([{ idx: 15, stepType: ERROR, payload: backendPayload(2) }]);
		assert.equal(await stepCount(geminiDir, SESSION), 4);
		assert.equal(await checkConversation(geminiDir, SESSION, 3), "continued");
		assert.deepEqual(await readBackendAttempts(geminiDir, SESSION, 3), [
			{ idx: 15, attempt: 2, detail: "Error 503, Message: busy, Status: UNAVAILABLE" },
		]);
		assert.deepEqual(await readErrorSteps(geminiDir, SESSION, 3), [
			{ idx: 15, kind: "backend", detail: "attempt 2: Error 503, Message: busy, Status: UNAVAILABLE" },
		]);

		await fixture.append([{ idx: 20, stepType: USER_INPUT }]);
		assert.equal(await stepCount(geminiDir, SESSION), 5);
		assert.equal(await checkConversation(geminiDir, SESSION, 3), "prompted");
		assert.equal(await checkConversation(geminiDir, SESSION, 4), "prompted");
		assert.equal(await checkConversation(geminiDir, SESSION, 5), "continued");
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 4), { steps: 5, promptsSince: 1 });
		assert.equal(await checkConversation(geminiDir, SESSION, 6), "lost");
	} finally {
		await fixture.cleanup();
	}
});

test("conversation store: gapped idx counts all rows and inspects only steps added after the recorded count", async () => {
	const fixture = await conversationFixture([
		{ idx: 9, stepType: ERROR, payload: backendPayload(1) },
		{ idx: 2, stepType: PLANNER },
		{ idx: 5, stepType: USER_INPUT },
	]);
	try {
		const { geminiDir } = fixture;
		assert.equal(await stepCount(geminiDir, SESSION), 3);
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 1), { steps: 3, promptsSince: 1 });
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 3), { steps: 3, promptsSince: 0 });
		assert.equal(await checkConversation(geminiDir, SESSION, 3), "continued");
		assert.deepEqual(await readBackendAttempts(geminiDir, SESSION, 3), []);
		assert.deepEqual(await readErrorSteps(geminiDir, SESSION, 3), []);

		await fixture.append([{ idx: 12, stepType: ERROR, payload: backendPayload(2) }]);
		assert.equal(await stepCount(geminiDir, SESSION), 4);
		assert.equal(await checkConversation(geminiDir, SESSION, 3), "continued");
		assert.deepEqual(await readBackendAttempts(geminiDir, SESSION, 3), [
			{ idx: 12, attempt: 2, detail: "Error 503, Message: busy, Status: UNAVAILABLE" },
		]);
		assert.deepEqual(await readErrorSteps(geminiDir, SESSION, 3), [
			{ idx: 12, kind: "backend", detail: "attempt 2: Error 503, Message: busy, Status: UNAVAILABLE" },
		]);

		await fixture.append([{ idx: 20, stepType: USER_INPUT }]);
		assert.equal(await stepCount(geminiDir, SESSION), 5);
		assert.equal(await checkConversation(geminiDir, SESSION, 4), "prompted");
		assert.equal(await checkConversation(geminiDir, SESSION, 5), "continued");
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 4), { steps: 5, promptsSince: 1 });
		assert.equal(await checkConversation(geminiDir, SESSION, 6), "lost");
	} finally {
		await fixture.cleanup();
	}
});

test("conversation store: an empty conversation accepts its first step at a non-zero idx", async () => {
	const fixture = await conversationFixture([]);
	try {
		const { geminiDir } = fixture;
		assert.equal(await stepCount(geminiDir, SESSION), 0);
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 0), { steps: 0, promptsSince: 0 });
		assert.equal(await checkConversation(geminiDir, SESSION, 0), "continued");

		await fixture.append([{ idx: 50, stepType: USER_INPUT }]);
		assert.equal(await stepCount(geminiDir, SESSION), 1);
		assert.equal(await checkConversation(geminiDir, SESSION, 0), "prompted");
		assert.equal(await checkConversation(geminiDir, SESSION, 1), "continued");
		assert.deepEqual(await readConversationSteps(geminiDir, SESSION, 0), { steps: 1, promptsSince: 1 });
	} finally {
		await fixture.cleanup();
	}
});
