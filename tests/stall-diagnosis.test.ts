import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { classifyErrorPayload } from "../src/conversation-store.ts";
import { diagnoseStall, parseAgyLogLine, statusOf } from "../src/stall-diagnosis.ts";

function glog(now: number, source: string, text: string): string {
	const d = new Date(now);
	const p = (value: number, width = 2): string => String(value).padStart(width, "0");
	return `I${p(d.getMonth() + 1)}${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}000   1234 ${source}] ${text}`;
}

test("stall diagnosis: parses agy glog lines and keeps only 429/5xx statuses", () => {
	const now = Date.now();
	const line = parseAgyLogLine(glog(now, "retry.go:64", "transport error (Unavailable, HTTP 503): backend"), now);
	assert.ok(line);
	assert.equal(line.source, "retry.go:64");
	assert.equal(statusOf(line.text), "503 UNAVAILABLE");
	assert.equal(statusOf("API error (attempt 1): Error 503, Status: UNAVAILABLE"), "503 UNAVAILABLE");
	assert.equal(statusOf("HTTP 401 unauthorized"), undefined, "auth codes are not surfaced through stall status");
});

test("stall diagnosis: classifies empty-output and executor error steps separately", () => {
	assert.equal(classifyErrorPayload("Model produced invalid output. model output must contain either output text or tool calls").kind, "emptyOutput");
	assert.equal(classifyErrorPayload("agent executor error: Output retries exhausted after 3 attempts").kind, "executor");
	assert.equal(classifyErrorPayload("API error (attempt 2): Error 503, Status: UNAVAILABLE").kind, "backend");
});

test("stall diagnosis: an exclusive process log line names the backend cause in the suffix", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "agy-stall-"));
	try {
		const now = Date.now();
		const logFile = path.join(dir, "agy.log");
		await writeFile(
			logFile,
			`${glog(now - 2_000, "retry.go:64", "transport error (Unavailable, HTTP 503): backend error")}\n`,
			"utf8",
		);
		const diagnosis = await diagnoseStall({
			geminiDir: undefined,
			acpSessionId: "session-test",
			fromStep: 0,
			startedAt: now - 10_000,
			stalledAt: now,
			pid: 1234,
			logFile,
			exclusive: true,
			now,
		});
		assert.match(diagnosis.suffix ?? "", /agy log: backend 503 UNAVAILABLE, still retrying/);
		assert.match(diagnosis.trace, /stall-diagnosis: session=session-test/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
