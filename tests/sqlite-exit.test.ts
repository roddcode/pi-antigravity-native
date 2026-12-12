// A conversation-store read must not hold the process open. The SQLite worker is an implementation detail: once the
// query resolved, the host process must exit as soon as its own work is done, not when the idle shutdown timer fires.
// The read runs in a child process, so the assertion is about real process exit.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { conversationDbPath } from "../src/conversation-store.ts";

const STORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "conversation-store.ts");
const EXIT_BUDGET_MS = 8_000;
const SESSION = "12345678-1234-1234-1234-123456789abc";

const PROBE = `
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [storePath, home, session] = process.argv.slice(2);
const { conversationDbPath, readConversationSteps } = await import(pathToFileURL(storePath).href);
const file = conversationDbPath(home, session);
mkdirSync(path.dirname(file), { recursive: true });
const db = new DatabaseSync(file);
db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type TEXT, step_payload TEXT)");
db.exec("INSERT INTO steps (idx, step_type, step_payload) VALUES (0, 'USER_INPUT', '{}')");
db.close();
const result = await readConversationSteps(home, session, 0);
if (result === undefined) {
	console.error("the store read returned nothing");
	process.exit(2);
}
console.log(JSON.stringify(result));
`;

test("conversation store: a completed read never keeps the host process alive", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "agy-sqlite-exit-"));
	const probe = path.join(root, "probe.mjs");
	await writeFile(probe, PROBE, "utf8");
	const started = Date.now();
	try {
		const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
			const child = spawn(process.execPath, [probe, STORE, path.join(root, "home"), SESSION], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk: Buffer) => {
				stdout += chunk.toString("utf8");
			});
			child.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString("utf8");
			});
			child.once("close", (code) => resolve({ code, stdout, stderr }));
		});
		const elapsed = Date.now() - started;
		assert.equal(result.code, 0, result.stderr || result.stdout);
		assert.match(result.stdout, /\{"steps":1,"promptsSince":0\}/);
		assert.ok(elapsed < EXIT_BUDGET_MS, `the process took ${elapsed}ms to exit after the read finished`);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("conversation store: the db path is the agy layout this test builds", () => {
	assert.equal(conversationDbPath("C:/home", SESSION), path.join("C:/home", "antigravity-cli", "conversations", `${SESSION}.db`));
	assert.equal(path.basename(pathToFileURL(STORE).pathname), "conversation-store.ts");
});
