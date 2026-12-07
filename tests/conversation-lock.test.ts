import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConversationLocks } from "../src/conversation-lock.ts";
import { writeFileAtomic } from "../src/atomic-write.ts";

test("ConversationLocks: exclusive ownership and single-winner stale-PID takeover", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "agy-lock-test-"));
	try {
		const sessionId = "12345678-1234-1234-1234-123456789abc";
		let deadPidAlive = true;
		const isAlive = (pid: number) => (pid === 999_999 ? deadPidAlive : pid === process.pid);

		const owner1 = new ConversationLocks(dir, 999_999, isAlive);
		assert.equal(await owner1.acquire(sessionId), true);

		// While live, another contender cannot take over.
		const contenderA = new ConversationLocks(dir, 1001, isAlive);
		const contenderB = new ConversationLocks(dir, 1002, isAlive);
		assert.equal(await contenderA.acquire(sessionId), false);

		// Owner dies -> concurrent takeover race must yield strictly 1 winner.
		deadPidAlive = false;
		const results = await Promise.all([contenderA.acquire(sessionId), contenderB.acquire(sessionId)]);
		const winners = results.filter(Boolean).length;
		assert.equal(winners, 1, `expected strictly 1 takeover winner, got ${winners}`);

		await contenderA.release(sessionId);
		await contenderB.release(sessionId);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("writeFileAtomic: concurrent writers never produce truncated or corrupt JSON", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "agy-atomic-test-"));
	const file = path.join(dir, "state.json");
	try {
		await Promise.all(
			Array.from({ length: 16 }, (_, i) =>
				writeFileAtomic(file, JSON.stringify({ writer: i, payload: "x".repeat(256) }) + "\n"),
			),
		);
		const raw = await readFile(file, "utf8");
		const parsed = JSON.parse(raw) as { writer: number; payload: string };
		assert.equal(typeof parsed.writer, "number");
		assert.equal(parsed.payload.length, 256);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
