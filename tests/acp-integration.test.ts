import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Message, TranscriptContext } from "@earendil-works/pi-ai";
import { AgyRuntime } from "../src/runtime.ts";
import { makeStreamAgy } from "../src/stream.ts";
import { setCachedQuota, parseQuotaJson } from "../src/quota.ts";
import { STATIC_MODELS } from "../src/model-catalog.ts";

const FAKE_ACP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers", "fake-acp.mjs");
const MODEL = STATIC_MODELS[0]!;
const ctx = (messages: Message[]): TranscriptContext => ({ messages } as unknown as TranscriptContext);

async function withRuntime(fn: (runtime: AgyRuntime, home: string) => Promise<void>): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-int-test-"));
	const runtime = new AgyRuntime({
		env: {
			PI_AGY_COMMAND: process.execPath,
			PI_AGY_HOME: home,
			PI_AGY_RESUME: "0",
		},
		pool: {
			buildArgs: () => [FAKE_ACP],
		},
	});
	try {
		await fn(runtime, home);
	} finally {
		await runtime.dispose();
		await rm(home, { recursive: true, force: true });
	}
}

async function collectEvents(stream: ReturnType<ReturnType<typeof makeStreamAgy>>) {
	const events = [];
	for await (const e of stream) events.push(e);
	return events;
}

test("ACP integration: native thinking + text streaming + onResponse quota headers", async () => {
	await withRuntime(async (runtime) => {
		setCachedQuota(
			parseQuotaJson(
				JSON.stringify({
					status: "SUCCESS",
					command: {
						name: "usage",
						data: {
							groups: [
								{
									name: "Gemini Models",
									buckets: [{ name: "5h", window: "5h", remaining_fraction: 0.88 }],
								},
							],
						},
					},
				}),
			),
			{ command: runtime.config.command },
		);

		let seenHeaders: Record<string, string> | undefined;
		const streamAgy = makeStreamAgy(runtime);
		const stream = streamAgy(
			MODEL,
			ctx([{ role: "user", content: "[SCENARIO:THINK] hello", timestamp: Date.now() }]),
			{
				sessionId: "sess-think-1",
				onResponse: (res) => {
					seenHeaders = res.headers;
				},
			},
		);
		const events = await collectEvents(stream);
		const types = events.map((e) => e.type);
		assert.ok(types.includes("thinking_start"), "should emit native thinking_start");
		assert.ok(types.includes("thinking_delta"), "should emit native thinking_delta");
		assert.ok(types.includes("thinking_end"), "should emit native thinking_end");
		assert.ok(types.includes("text_delta"), "should emit text_delta");
		const done = events.find((e) => e.type === "done");
		assert.ok(done && done.type === "done");
		assert.equal(done.reason, "stop");
		assert.equal(seenHeaders?.["x-provider"], "antigravity-native");
		assert.equal(seenHeaders?.["x-antigravity-transport"], "acp");
		assert.equal(seenHeaders?.["x-antigravity-quota-5h"], "88");

		setCachedQuota(undefined, { command: runtime.config.command });
	});
});

test("ACP integration: tool call cancels ACP turn (nothing parked) and reuses session on toolResult", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const firstMsg = { role: "user" as const, content: "[SCENARIO:TOOL] inspect README", timestamp: Date.now() };
		const events1 = await collectEvents(
			streamAgy(MODEL, ctx([firstMsg]), { sessionId: "sess-tool-1" }),
		);
		const done1 = events1.find((e) => e.type === "done");
		assert.ok(done1 && done1.type === "done");
		assert.equal(done1.reason, "toolUse");
		const toolCall = done1.message.content.find((b) => b.type === "toolCall");
		assert.ok(toolCall && toolCall.type === "toolCall");
		assert.equal(toolCall.name, "read");
		assert.deepEqual(toolCall.arguments, { path: "README.md" });

		// Session must be pooled (idle=1, busy=0) while pi executes the tool.
		assert.equal(runtime.pool.status().idle, 1);
		assert.equal(runtime.pool.status().busy, 0);

		// Second request carries toolResult and continues cleanly.
		const events2 = await collectEvents(
			streamAgy(
				MODEL,
				ctx([
					firstMsg,
					done1.message,
					{
						role: "toolResult",
						toolCallId: toolCall.id,
						toolName: "read",
						content: [{ type: "text", text: "TOOL_RESULT_MARKER: # README" }],
						isError: false,
						timestamp: Date.now(),
					},
				]),
				{ sessionId: "sess-tool-1" },
			),
		);
		const done2 = events2.find((e) => e.type === "done");
		assert.ok(done2 && done2.type === "done");
		assert.equal(done2.reason, "stop");
		const text2 = done2.message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
		assert.ok(text2.includes("Tool result received cleanly."));
	});
});

test("ACP adversarial: user abort mid-reasoning cancels cleanly without poisoning next turn", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const ac = new AbortController();
		const stream = streamAgy(
			MODEL,
			ctx([{ role: "user", content: "[SCENARIO:SLOW_ABORT]", timestamp: Date.now() }]),
			{ sessionId: "sess-abort-1", signal: ac.signal },
		);
		setTimeout(() => ac.abort(), 80);
		const events = await collectEvents(stream);
		const err = events.find((e) => e.type === "error");
		assert.ok(err && err.type === "error");
		assert.equal(err.reason, "aborted");

		// Next turn on same session recovers cleanly.
		const events2 = await collectEvents(
			streamAgy(
				MODEL,
				ctx([{ role: "user", content: "[SCENARIO:THINK] after abort", timestamp: Date.now() }]),
				{ sessionId: "sess-abort-1" },
			),
		);
		const done2 = events2.find((e) => e.type === "done");
		assert.ok(done2 && done2.type === "done");
		assert.equal(done2.reason, "stop");
	});
});

test("ACP adversarial: ACP process crash mid-turn reports error and pool recovers on next turn", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const events1 = await collectEvents(
			streamAgy(
				MODEL,
				ctx([{ role: "user", content: "[SCENARIO:CRASH]", timestamp: Date.now() }]),
				{ sessionId: "sess-crash-1" },
			),
		);
		const err = events1.find((e) => e.type === "error");
		assert.ok(err && err.type === "error");
		assert.equal(err.reason, "error");

		// Pool respawns cleanly on next turn.
		const events2 = await collectEvents(
			streamAgy(
				MODEL,
				ctx([{ role: "user", content: "[SCENARIO:THINK] recovered", timestamp: Date.now() }]),
				{ sessionId: "sess-crash-1" },
			),
		);
		const done2 = events2.find((e) => e.type === "done");
		assert.ok(done2 && done2.type === "done");
		assert.equal(done2.reason, "stop");
	});
});

test("ACP adversarial: quota exhaustion (429) surfaces explicit quota error", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const events = await collectEvents(
			streamAgy(
				MODEL,
				ctx([{ role: "user", content: "[SCENARIO:QUOTA]", timestamp: Date.now() }]),
				{ sessionId: "sess-quota-1" },
			),
		);
		const err = events.find((e) => e.type === "error");
		assert.ok(err && err.type === "error");
		assert.match(err.error.errorMessage ?? "", /quota|429|RESOURCE_EXHAUSTED/i);
	});
});

test("ACP adversarial: two concurrent sessions on different tabs stay isolated", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const [e1, e2] = await Promise.all([
			collectEvents(
				streamAgy(
					MODEL,
					ctx([{ role: "user", content: "[SCENARIO:THINK] tab A", timestamp: Date.now() }]),
					{ sessionId: "tab-A" },
				),
			),
			collectEvents(
				streamAgy(
					MODEL,
					ctx([{ role: "user", content: "[SCENARIO:THINK] tab B", timestamp: Date.now() }]),
					{ sessionId: "tab-B" },
				),
			),
		]);
		const t1 = e1.find((e) => e.type === "done")?.message.content.filter((b) => b.type === "text").map((b) => b.text).join("") ?? "";
		const t2 = e2.find((e) => e.type === "done")?.message.content.filter((b) => b.type === "text").map((b) => b.text).join("") ?? "";
		assert.ok(t1.includes("Session "));
		assert.ok(t2.includes("Session "));
		assert.notEqual(t1, t2, "concurrent tabs must get distinct ACP sessions");
	});
});
