// Protocol fidelity against additive ACP changes and event ordering.
// These cases use the fake ACP peer only; no agy process, credential or token spend.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Message, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { AgyRuntime, type RuntimeOptions } from "../src/runtime.ts";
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
