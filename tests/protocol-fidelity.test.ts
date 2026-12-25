// Protocol fidelity against additive ACP changes and event ordering.
// These cases use the fake ACP peer only; no agy process, credential or token spend.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Message, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { AgyRuntime, type RuntimeOptions } from "../src/runtime.ts";
import { AcpProcess } from "../src/acp/connection.ts";
import { makeStreamAgy } from "../src/stream.ts";
import { toPiModels } from "../src/model-catalog.ts";

const FAKE_ACP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers", "fake-acp.mjs");
const ctx = (messages: Message[]): TranscriptContext => ({ messages } as unknown as TranscriptContext);
const user = (text: string): Message => ({ role: "user", content: text, timestamp: Date.now() });

async function withRuntime(
	fn: (runtime: AgyRuntime) => Promise<void>,
	env: Record<string, string> = {},
): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-fidelity-"));
	const runtime = new AgyRuntime({
		env: {
			PI_AGY_COMMAND: process.execPath,
			PI_AGY_HOME: home,
			PI_AGY_RESUME: "0",
			...env,
		},
		pool: {
			buildArgs: () => [FAKE_ACP],
			env: { ...process.env, ...env },
		},
	});
	try {
		await fn(runtime);
	} finally {
		await runtime.dispose();
		await rm(home, { recursive: true, force: true });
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

async function collect(stream: ReturnType<ReturnType<typeof makeStreamAgy>>) {
	const events = [];
	for await (const event of stream) events.push(event);
	return events;
}

function textOf(message: AssistantMessage): string {
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

const READ_TOOL = {
	name: "read",
	description: "Read a file from disk",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function systemWithRead(content = "Use the read tool."): Message {
	return { role: "system", content, toolsAdded: [READ_TOOL], timestamp: 1 } as Message;
}

test("ACP fidelity: usage_update in the same chunk as session/new is delivered to the turn listener", async () => {
	await withRuntime(
		async (runtime) => {
			const model = modelOf(runtime);
			const events = await collect(
				makeStreamAgy(runtime)(model, ctx([user("[SCENARIO:ECHO] early usage")]), { sessionId: "early-usage" }),
			);
			const done = events.at(-1);
			assert.equal(done?.type, "done");
			// Without buffering, the update is parsed before listen() exists and this window observation is lost.
			assert.equal(runtime.observedWindows.get(model.id), 1048576);
		},
		{ FAKE_ACP_EARLY_USAGE: "1" },
	);
});

test("ACP fidelity: a native tool_call keeps its ACP toolCallId and ignores tool_call_update", async () => {
	await withRuntime(async (runtime) => {
		const model = modelOf(runtime);
		const system: Message = {
			role: "system",
			content: "Use the read tool to read files.",
			toolsAdded: [
				{
					name: "read",
					description: "Read a file from disk",
					parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				},
			],
			timestamp: 1,
		};
		const events = await collect(
			makeStreamAgy(runtime)(model, ctx([system, user("[SCENARIO:NATIVE_TOOL] read it")]), { sessionId: "native-tool" }),
		);
		const toolEnd = events.find((event) => event.type === "toolcall_end");
		assert.ok(toolEnd && toolEnd.type === "toolcall_end");
		assert.equal(toolEnd.toolCall.id, "call_native_fixed");
		assert.equal(toolEnd.toolCall.name, "read");
		const done = events.at(-1);
		assert.equal(done?.type, "done");
		assert.equal(done.reason, "toolUse");
	});
});

test("ACP fidelity: unknown session updates and additive fields do not break a turn", async () => {
	await withRuntime(async (runtime) => {
		const model = modelOf(runtime);
		const events = await collect(
			makeStreamAgy(runtime)(model, ctx([user("[SCENARIO:UNKNOWN_UPDATE] hi")]), { sessionId: "unknown-update" }),
		);
		const done = events.at(-1);
		assert.equal(done?.type, "done");
		if (done?.type !== "done") return;
		assert.equal(textOf(done.message), "Tolerated unknown update fields.");
		assert.equal(done.message.usage.totalTokens, 14);
	});
});

test("ACP fidelity: a phantom completion after a tool result keeps the answer, flags it and nudges once", async () => {
	await withRuntime(async (runtime) => {
		const model = modelOf(runtime);
		const first = await collect(
			makeStreamAgy(runtime)(model, ctx([systemWithRead(), user("[SCENARIO:PHANTOM] read it")]), { sessionId: "phantom" }),
		);
		const done1 = first.at(-1);
		assert.equal(done1?.type, "done");
		if (done1?.type !== "done") return;
		assert.equal(done1.reason, "toolUse");
		const toolCall = done1.message.content.find((block) => block.type === "toolCall");
		assert.ok(toolCall && toolCall.type === "toolCall");
		const second = await collect(
			makeStreamAgy(runtime)(
				model,
				ctx([
					systemWithRead(),
					user("[SCENARIO:PHANTOM] read it"),
					done1.message,
					{
						role: "toolResult",
						toolCallId: toolCall.id,
						toolName: toolCall.name,
						content: [{ type: "text", text: "PHANTOM_TOOL_RESULT" }],
						isError: false,
						timestamp: Date.now(),
					} as Message,
				]),
				{ sessionId: "phantom" },
			),
		);
		const done2 = second.at(-1);
		assert.equal(done2?.type, "done");
		if (done2?.type !== "done") return;
		const text = textOf(done2.message);
		assert.ok(text.includes("Done, I wrote the file."));
		assert.ok(text.includes("pi-antigravity-native: no tool ran"));
		assert.ok(text.includes("Completed after nudge."));
		assert.equal(second.some((event) => event.type === "toolcall_end"), false, "the nudge inference adds no duplicate tool call");
	});
});

test("ACP fidelity: recovery after a tool result never replays the executed tool", async () => {
	const logDir = await mkdtemp(path.join(os.tmpdir(), "agy-recovery-log-"));
	const promptLog = path.join(logDir, "prompts.jsonl");
	try {
		await withRuntime(
			async (runtime) => {
				const model = modelOf(runtime);
				const first = await collect(
					makeStreamAgy(runtime)(model, ctx([systemWithRead(), user("[SCENARIO:TOOL] read it")]), { sessionId: "recovery-tool" }),
				);
				const done1 = first.at(-1);
				assert.equal(done1?.type, "done");
				if (done1?.type !== "done") return;
				assert.equal(done1.reason, "toolUse");
				const toolCall = done1.message.content.find((block) => block.type === "toolCall");
				assert.ok(toolCall && toolCall.type === "toolCall");
				assert.equal(
					(await readFile(promptLog, "utf8")).trim().split(/\r?\n/).length,
					1,
					"a turn that called a tool never receives a recovery prompt",
				);
				const second = await collect(
					makeStreamAgy(runtime)(
						model,
						ctx([
							systemWithRead(),
							user("[SCENARIO:TOOL] read it"),
							done1.message,
							{
								role: "toolResult",
								toolCallId: toolCall.id,
								toolName: toolCall.name,
								content: [{ type: "text", text: "TOOL_RESULT_MARKER [SCENARIO:EMPTY_AFTER_TOOL]" }],
								isError: false,
								timestamp: Date.now(),
							} as Message,
						]),
						{ sessionId: "recovery-tool" },
					),
				);
				const done2 = second.at(-1);
				assert.equal(done2?.type, "done");
				if (done2?.type !== "done") return;
				assert.equal(textOf(done2.message), "Recovered visible answer.");
				assert.equal(second.some((event) => event.type === "toolcall_end"), false, "recovery emits no tool call");
				const prompts = (await readFile(promptLog, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line) as { text: string });
				assert.equal(prompts.length, 3, "one prompt for the tool turn and two inference prompts for the recovery turn");
				assert.match(prompts[2]?.text ?? "", /Your previous response contained no visible answer/);
				assert.equal(/<pi_tool_call|TOOL_RESULT_MARKER/.test(prompts[2]?.text ?? ""), false, "the recovery prompt replays no tool call or side effect");
			},
			{ FAKE_ACP_PROMPT_LOG: promptLog },
		);
	} finally {
		await rm(logDir, { recursive: true, force: true });
	}
});

test("ACP fidelity: text held by the system-message filter before a parsed tool call is not lost", async () => {
	await withRuntime(async (runtime) => {
		const model = modelOf(runtime);
		const events = await collect(
			makeStreamAgy(runtime)(model, ctx([systemWithRead(), user("[SCENARIO:PROBE_FLUSH] go")]), { sessionId: "probe-flush" }),
		);
		const done = events.at(-1);
		assert.equal(done?.type, "done");
		if (done?.type !== "done") return;
		assert.equal(done.reason, "toolUse");
		assert.equal(textOf(done.message), "Checking FooT");
		const toolCall = done.message.content.find((block) => block.type === "toolCall");
		assert.ok(toolCall && toolCall.type === "toolCall");
		assert.equal(toolCall.name, "read");
	});
});

test("ACP fidelity: a legitimate answer beginning with a warning-like HTTP literal stays an answer", async () => {
	await withRuntime(async (runtime) => {
		const model = modelOf(runtime);
		const events = await collect(
			makeStreamAgy(runtime)(model, ctx([user("[SCENARIO:HTTP_WARNING] explain 404")]), { sessionId: "http-warning" }),
		);
		const done = events.at(-1);
		assert.equal(done?.type, "done");
		if (done?.type !== "done") return;
		assert.equal(textOf(done.message), "⚠ HTTP (code 404): the requested page was not found. Check the URL and retry.");
	});
});

test("ACP fidelity: reuse and fork require a matching contract and skip awaiting-tool sources", async () => {
	await withRuntime(async (runtime) => {
		const base = {
			piSessionId: "pi-a",
			chain: ["contract-A", "u1"],
			latestCount: 1,
			modelId: "gemini-4-neon",
			thoughtLevel: undefined,
			systemAppend: "",
			systemInline: true,
		};
		const first = await runtime.pool.acquire(base);
		const source = first.acpSessionId;
		// Finish idle (awaitingTool false) so the changed-contract request below is genuinely rejected by the chain check.
		await first.finish({ reusable: true, chain: ["contract-A", "u1", "answer1"] });

		const changed = await runtime.pool.acquire({
			...base,
			piSessionId: "pi-b",
			chain: ["contract-B", "u1", "answer1", "u2"],
			latestCount: 1,
		});
		try {
			assert.equal(changed.reused, false);
			assert.equal(changed.forked, undefined, "a changed system/tool/model contract is not forked");
			assert.notEqual(changed.acpSessionId, source);
		} finally {
			await changed.finish({ reusable: false });
		}

		const active = await runtime.pool.acquire({
			...base,
			chain: ["contract-A", "u1", "answer1", "u2"],
			latestCount: 1,
		});
		try {
			assert.equal(active.reused, true);
			assert.equal(active.acpSessionId, source);
		} finally {
			await active.finish({ reusable: true, chain: ["contract-A", "u1", "answer1", "u2"], awaitingTool: true });
		}

		const pending = await runtime.pool.acquire({
			...base,
			piSessionId: "pi-c",
			chain: ["contract-A", "u1", "answer1", "u2", "u3"],
			latestCount: 1,
		});
		try {
			assert.equal(pending.reused, false);
			assert.equal(pending.forked, undefined, "an awaiting-tool source is not forked");
			assert.notEqual(pending.acpSessionId, source);
		} finally {
			await pending.finish({ reusable: false });
		}

		const same = await runtime.pool.acquire({
			...base,
			chain: ["contract-A", "u1", "answer1", "u2", "u3"],
			latestCount: 1,
		});
		try {
			assert.equal(same.reused, true);
			assert.equal(same.acpSessionId, source);
		} finally {
			await same.finish({ reusable: false });
		}
	});
});

test("ACP fidelity: leaseCount is cumulative across finished leases on one process", async () => {
	await withRuntime(async (runtime) => {
		const request = {
			piSessionId: "lease-count",
			chain: ["seed"],
			latestCount: 1,
			modelId: "gemini-4-neon",
			thoughtLevel: undefined,
			systemAppend: "",
			systemInline: true,
		};
		const first = await runtime.pool.acquire(request);
		const proc = first.process;
		try {
			assert.equal(runtime.pool.leaseCount(proc), 1);
			await first.finish({ reusable: true, chain: ["seed", "out1"] });
			assert.equal(runtime.pool.leaseCount(proc), 1, "a finished lease remains in the cumulative count");
			const second = await runtime.pool.acquire({ ...request, piSessionId: undefined, chain: ["other"], latestCount: 1 });
			assert.equal(second.process, proc);
			assert.equal(runtime.pool.leaseCount(proc), 2);
			await second.finish({ reusable: false });
		} finally {
			await first.finish({ reusable: false });
		}
	});
});

test("ACP fidelity: reasoning-only end_turn gets one visible-answer recovery in the same session", async () => {
	await withRuntime(async (runtime) => {
		const model = modelOf(runtime);
		const events = await collect(
			makeStreamAgy(runtime)(model, ctx([user("[SCENARIO:EMPTY_OUTPUT] hello")]), { sessionId: "empty-output" }),
		);
		const done = events.at(-1);
		assert.equal(done?.type, "done");
		if (done?.type !== "done") return;
		assert.equal(textOf(done.message), "Recovered visible answer.");
	});
});

test("ACP fidelity: notifications batched with session/resume are buffered after a prior close", async () => {
	const cwd = await mkdtemp(path.join(os.tmpdir(), "agy-resume-early-"));
	const proc = AcpProcess.start({
		command: process.execPath,
		args: [FAKE_ACP],
		cwd,
		env: { ...process.env, FAKE_ACP_RESUME_ANY: "1", FAKE_ACP_RESUME_EARLY_USAGE: "1" },
		controlTimeoutMs: 5_000,
	});
	try {
		await proc.initialize();
		const created = await proc.newSession({ cwd });
		const sessionId = created.sessionId as string;
		assert.ok(sessionId);
		await proc.closeSession(sessionId);
		const resumed = await proc.resumeSession({ sessionId, cwd });
		const updates: Array<{ sessionUpdate?: string; size?: number }> = [];
		const off = proc.listen(resumed.sessionId as string, (update) => updates.push(update));
		try {
			assert.ok(
				updates.some((update) => update.sessionUpdate === "usage_update" && update.size === 1048576),
				"the early resume notification is delivered instead of dropped by the closed-session marker",
			);
		} finally {
			off();
		}
	} finally {
		await proc.dispose();
		await rm(cwd, { recursive: true, force: true });
	}
});

test("ACP fidelity: a requested config option the server reports as unchanged fails the turn", async () => {
	await withRuntime(
		async (runtime) => {
			const model = modelOf(runtime);
			const events = await collect(
				makeStreamAgy(runtime)(model, ctx([user("hello")]), { sessionId: "config-verify", reasoning: "high" }),
			);
			const last = events.at(-1);
			assert.equal(last?.type, "error");
			if (last?.type !== "error") return;
			assert.match(last.error.errorMessage ?? "", /did not apply the requested thought_level: high/);
		},
		{ FAKE_ACP_IGNORE_CONFIG: "1" },
	);
});

test("ACP fidelity: a mid-conversation system/tool delta rides a warm session inline", async () => {
	const logDir = await mkdtemp(path.join(os.tmpdir(), "agy-prompt-log-"));
	const promptLog = path.join(logDir, "prompts.jsonl");
	try {
		await withRuntime(
			async (runtime) => {
				const model = modelOf(runtime);
				const base = systemWithRead("BASE_SYSTEM_PROMPT");
				const firstUser = user("first");
				const first = await collect(
					makeStreamAgy(runtime)(model, ctx([base, firstUser]), { sessionId: "sysdelta" }),
				);
				const done1 = first.at(-1);
				assert.equal(done1?.type, "done");
				if (done1?.type !== "done") return;
				const delta = {
					role: "system",
					content: "DELTA_SYSTEM_TEXT",
					sections: { extra: "DELTA_SECTION" },
					timestamp: 2,
				} as Message;
				const second = await collect(
					makeStreamAgy(runtime)(
						model,
						ctx([base, firstUser, done1.message, delta, user("second")]),
						{ sessionId: "sysdelta" },
					),
				);
				assert.equal(second.at(-1)?.type, "done");
			},
			{ FAKE_ACP_PROMPT_LOG: promptLog },
		);
		const entries = (await readFile(promptLog, "utf8"))
			.trim()
			.split(/\r?\n/)
			.map((line) => JSON.parse(line) as { sid: string; text: string });
		assert.equal(entries.length, 2);
		assert.equal(entries[1]?.sid, entries[0]?.sid, "the warm session is reused");
		assert.ok(entries[0]?.text.includes("BASE_SYSTEM_PROMPT"));
		assert.equal(entries[1]?.text.includes("BASE_SYSTEM_PROMPT"), false, "no full system replay on the warm session");
		assert.ok(entries[1]?.text.includes("# System update (pi)"));
		assert.ok(entries[1]?.text.includes("DELTA_SYSTEM_TEXT"));
		assert.ok(entries[1]?.text.includes('System section "extra"'));
		assert.ok(entries[1]?.text.includes("second"));
	} finally {
		await rm(logDir, { recursive: true, force: true });
	}
});
