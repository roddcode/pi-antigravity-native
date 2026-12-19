// Fork-based context reuse across Pi sessions, against the fake ACP peer.
// No agy process, credential or token spend.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Message, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { AgyRuntime } from "../src/runtime.ts";
import { makeStreamAgy } from "../src/stream.ts";
import { toPiModels } from "../src/model-catalog.ts";

const FAKE_ACP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers", "fake-acp.mjs");
const ctx = (messages: Message[]): TranscriptContext => ({ messages } as unknown as TranscriptContext);
const user = (text: string): Message => ({ role: "user", content: text, timestamp: Date.now() });

interface Harness {
	runtime: AgyRuntime;
	logs: string[];
	promptLog: string;
	forkLog: string;
	home: string;
}

async function withHarness(fn: (harness: Harness) => Promise<void>, env: Record<string, string> = {}): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-fork-test-"));
	const promptLog = path.join(home, "prompts.jsonl");
	const forkLog = path.join(home, "forks.jsonl");
	const logs: string[] = [];
	const runtime = new AgyRuntime({
		env: { ...process.env, PI_AGY_COMMAND: process.execPath, PI_AGY_HOME: home, PI_AGY_RESUME: "0" },
		log: (line) => logs.push(line),
		pool: {
			buildArgs: () => [FAKE_ACP],
			env: {
				...process.env,
				FAKE_ACP_PROMPT_LOG: promptLog,
				FAKE_ACP_FORK_LOG: forkLog,
				...env,
			},
		},
	});
	try {
		await fn({ runtime, logs, promptLog, forkLog, home });
	} finally {
		await runtime.dispose();
		await rm(home, { recursive: true, force: true, maxRetries: 5 });
	}
}

function modelOf(runtime: AgyRuntime): Model<any> {
	const [model] = toPiModels(
		[{ id: "gemini-4-neon", name: "Gemini 4 Neon", levels: ["low", "medium", "high", "xhigh"] }],
		runtime.observedWindows,
		runtime.providerIds,
	);
	assert.ok(model);
	return model;
}

async function turn(runtime: AgyRuntime, messages: Message[], sessionId: string): Promise<AssistantMessage> {
	const model = modelOf(runtime);
	const events = [];
	for await (const event of makeStreamAgy(runtime)(model, ctx(messages), { sessionId, reasoning: "high" })) events.push(event);
	const done = events.at(-1);
	assert.equal(done?.type, "done", `turn for ${sessionId} ended without done: ${JSON.stringify(done)?.slice(0, 300)}`);
	if (done?.type !== "done") throw new Error("unreachable");
	return done.message;
}

function textOf(message: AssistantMessage): string {
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

async function readLines(file: string): Promise<Array<Record<string, string>>> {
	try {
		const text = (await readFile(file, "utf8")).trim();
		return text ? text.split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, string>) : [];
	} catch {
		return [];
	}
}

/** Prompts as the fake peer received them: the wire text, including any replayed history. */
async function promptLogs(file: string): Promise<string[]> {
	return (await readLines(file)).map((entry) => entry.text ?? "");
}

const firstUser = user("remember ALPHA-7");
const secondUser = user("what token?");

test("fork reuse: a second Pi session copies an idle prefix without replaying history, source stays usable", async () => {
	await withHarness(async ({ runtime, logs, promptLog, forkLog }) => {
		const answerA = await turn(runtime, [firstUser], "pi-A");
		assert.match(textOf(answerA), /^Session .* ok\.$/);

		const answerB = await turn(runtime, [firstUser, answerA, secondUser], "pi-B");
		assert.match(textOf(answerB), /^Session .* ok\.$/);

		const forks = await readLines(forkLog);
		assert.equal(forks.length, 1, "the second Pi session forks the idle source once");
		const prompts = await promptLogs(promptLog);
		assert.equal(prompts.length, 2);
		assert.ok(prompts[0]?.includes("remember ALPHA-7"));
		const forkedPrompt = prompts[1] ?? "";
		assert.ok(forkedPrompt.includes("what token?"), `the forked turn sends the new input:\n${forkedPrompt}`);
		assert.equal(forkedPrompt.includes("remember ALPHA-7"), false, "no replayed history in the forked prompt");
		assert.equal(forkedPrompt.includes("# Conversation so far"), false, "no replay heading in the forked prompt");
		assert.ok(logs.some((line) => /acquire: forked pooled session \(\d+ messages already held\)/.test(line)));

		const answerA2 = await turn(runtime, [firstUser, answerA, user("and now?")], "pi-A");
		assert.match(textOf(answerA2), /^Session .* ok\.$/);
		const promptsAfter = await promptLogs(promptLog);
		assert.equal(promptsAfter.length, 3);
		assert.ok(promptsAfter[2]?.includes("and now?"), "source session still accepts its own continuation");
		assert.equal(promptsAfter[2]?.includes("remember ALPHA-7"), false, "source continuation is not replayed either");
		assert.equal((await readLines(forkLog)).length, 1, "source continuation reuses its own entry, no second fork");
		assert.ok(logs.some((line) => line.includes("acquire: reusing pooled session")));
	});
});

test("fork failure: an unavailable session/fork falls back to a fresh session with replayed history", async () => {
	await withHarness(
		async ({ runtime, logs, promptLog, forkLog }) => {
			const answerA = await turn(runtime, [firstUser], "pi-A");
			const answerB = await turn(runtime, [firstUser, answerA, secondUser], "pi-B");
			assert.match(textOf(answerB), /^Session .* ok\.$/);
			assert.equal((await readLines(forkLog)).length, 0, "no fork was logged");
			const prompts = await promptLogs(promptLog);
			const replayed = prompts[1] ?? "";
			assert.ok(replayed.includes("# Conversation so far (replayed by pi)"), "fallback replays the history");
			assert.ok(replayed.includes("what token?"));
			assert.ok(logs.some((line) => line.includes("acquire: session/fork failed") && line.includes("replaying history")));
		},
		{ FAKE_ACP_FORK_FAIL: "1" },
	);
});

test("fork absent: without the advertised capability the second session replays and never calls fork", async () => {
	await withHarness(
		async ({ runtime, logs, promptLog, forkLog }) => {
			const answerA = await turn(runtime, [firstUser], "pi-A");
			const answerB = await turn(runtime, [firstUser, answerA, secondUser], "pi-B");
			assert.match(textOf(answerB), /^Session .* ok\.$/);
			assert.equal((await readLines(forkLog)).length, 0);
			const prompts = await promptLogs(promptLog);
			assert.ok((prompts[1] ?? "").includes("# Conversation so far (replayed by pi)"));
			assert.equal(logs.some((line) => line.includes("acquire: forked pooled session")), false);
		},
		{ FAKE_ACP_NO_FORK: "1" },
	);
});
