// Competitor issue regressions and replay reliability checks against deterministic fake ACP peers.
// No agy process, credential or token spend.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, type AssistantMessage, type Message, type Model, type TranscriptContext } from "@earendil-works/pi-ai";
import { AgyRuntime } from "../src/runtime.ts";
import { makeStreamAgy } from "../src/stream.ts";
import { splitContext } from "../src/transcript.ts";
import { toPiModels } from "../src/model-catalog.ts";

const FAKE_ACP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers", "fake-acp.mjs");
const ctx = (messages: Message[]): TranscriptContext => ({ messages } as unknown as TranscriptContext);
const user = (text: string, timestamp = Date.now()): Message => ({ role: "user", content: text, timestamp });

const READ_TOOL = {
	name: "read",
	description: "Read a file from disk",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};
const SEARCH_TOOL = {
	name: "tool_search",
	description: "Search for tools",
	parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
};
const FIXTURE_TOOL = {
	name: "fixture_lookup",
	description: "FIXTURE_DESCRIPTION_MARKER",
	parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
};

function systemWithRead(content = "Use the read tool."): Message {
	return { role: "system", content, toolsAdded: [READ_TOOL], timestamp: 1 } as Message;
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

async function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms}ms`)), ms);
		timer.unref();
	});
	try {
		return await Promise.race([work, deadline]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function textOf(message: AssistantMessage): string {
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function sessionOf(text: string): string | undefined {
	return /Session (\S+) ok\./.exec(text)?.[1];
}

interface PromptLogBlock {
	type?: string;
	text?: string;
	resource?: { uri?: string; mimeType?: string; text?: string };
}

interface PromptLogEntry {
	sid?: string;
	text?: string;
	blocks?: PromptLogBlock[];
}

const PROMPT_CHUNK_BYTES = 128 * 1024;

function blockByteLength(block: PromptLogBlock): number {
	const text = block.type === "text" ? block.text ?? "" : block.type === "resource" ? block.resource?.text ?? "" : "";
	return Buffer.byteLength(text, "utf8");
}

function nonImageBlockBytes(blocks: readonly PromptLogBlock[] | undefined): number {
	return (blocks ?? []).reduce((sum, block) => sum + blockByteLength(block), 0);
}

async function promptLogEntries(file: string): Promise<PromptLogEntry[]> {
	const raw = await readFile(file, "utf8").catch(() => "");
	return raw
		.trim()
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => JSON.parse(line) as PromptLogEntry);
}

async function withRuntime(
	fn: (runtime: AgyRuntime, home: string, logs: string[]) => Promise<void>,
	runtimeOptions: Record<string, unknown> = {},
	env: Record<string, string> = {},
): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-competitor-"));
	const logs: string[] = [];
	const runtime = new AgyRuntime({
		env: { PI_AGY_COMMAND: process.execPath, PI_AGY_HOME: home, PI_AGY_RESUME: "0", ...env },
		pool: { buildArgs: () => [FAKE_ACP] },
		log: (line: string) => logs.push(line),
		...(runtimeOptions as ConstructorParameters<typeof AgyRuntime>[0]),
	});
	try {
		await fn(runtime, home, logs);
	} finally {
		await runtime.dispose();
		await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
}

const CUSTOM_FAKE = String.raw`
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import readline from "node:readline";

const env = process.env;
const sessions = new Map();
const active = new Map();
const clientReplies = new Map();
let serverSeq = 0;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}
function sendUpdate(sid, update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update } });
}
function logPrompt(sid, text, blocks) {
  const file = env.CUSTOM_FAKE_PROMPT_LOG;
  if (!file) return;
  try {
    appendFileSync(file, JSON.stringify({ sid, text, blocks: Array.isArray(blocks) ? blocks : [] }) + "\n");
  } catch {}
}
function configOptions(state) {
  return [
    { id: "model", name: "Model", category: "model", currentValue: state.model, options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
    { id: "thought_level", name: "Thinking", category: "thought_level", currentValue: state.thought, options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
  ];
}
function finishPrompt(sid, result) {
  const entry = active.get(sid);
  if (!entry || entry.settled) return;
  entry.settled = true;
  active.delete(sid);
  if (entry.timer) clearTimeout(entry.timer);
  send({ jsonrpc: "2.0", id: entry.id, result });
}
function arm(sid, id) {
  const entry = { id, settled: false, timer: undefined, onCancel: undefined };
  active.set(sid, entry);
  return entry;
}
function requestPermission(sid, toolCall) {
  const id = "srv-" + (++serverSeq);
  return new Promise((resolve) => {
    clientReplies.set(id, resolve);
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: { sessionId: sid, toolCall, options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }] },
    });
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = msg;
  if (method === undefined) {
    const resolve = clientReplies.get(id);
    if (resolve) { clientReplies.delete(id); resolve(msg); }
    return;
  }
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" },
        agentCapabilities: {
          promptCapabilities: { embeddedContext: true, image: true },
          sessionCapabilities: { close: {}, resume: {}, fork: {} },
        },
        authMethods: [],
      },
    });
    return;
  }
  if (method === "session/new") {
    const sid = randomUUID();
    const state = { model: "gemini-4-neon", thought: "medium" };
    sessions.set(sid, state);
    send({ jsonrpc: "2.0", id, result: { sessionId: sid, configOptions: configOptions(state) } });
    return;
  }
  if (method === "session/set_config_option") {
    const state = sessions.get(params?.sessionId);
    if (state) {
      if (params?.configId === "model" && typeof params?.value === "string") state.model = params.value;
      if (params?.configId === "thought_level" && typeof params?.value === "string") state.thought = params.value;
    }
    send({ jsonrpc: "2.0", id, result: { configOptions: state ? configOptions(state) : [] } });
    return;
  }
  if (method === "session/close") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "session/cancel") {
    const sid = params?.sessionId;
    const entry = active.get(sid);
    if (entry && !entry.settled) {
      const result = entry.onCancel ? entry.onCancel() : { stopReason: "cancelled" };
      finishPrompt(sid, result);
    }
    if (id !== undefined) send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "session/prompt") {
    const sid = params?.sessionId;
    const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
    const texts = blocks.map((b) => typeof b?.text === "string" ? b.text : typeof b?.resource?.text === "string" ? b.resource.text : "");
    const text = texts.join("\n");
    const latest = texts.filter(Boolean).at(-1) || "";
    logPrompt(sid, text, blocks);
    const entry = arm(sid, id);
    const mode = env.CUSTOM_FAKE_MODE || "default";
    const isReplay = text.includes("bounded replay parts");
    const say = (value) => sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });
    const finish = (stopReason, usage) => finishPrompt(sid, { stopReason, usage });
    const fallbackAck = (ms) => {
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        say("ACK");
        finish("end_turn", { inputTokens: 10, outputTokens: 1 });
      }, ms);
    };
    const usage = { inputTokens: 120, outputTokens: 15, thoughtTokens: 10, cachedReadTokens: 80 };

    if (isReplay && mode === "replay-tool") {
      entry.onCancel = () => ({ stopReason: "cancelled", usage });
      sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "call_replay_tool", name: "read_file", status: "in_progress", rawInput: { Path: "README.md" } });
      fallbackAck(2000);
      return;
    }
    if (isReplay && mode === "replay-tool-long") {
      entry.onCancel = () => ({ stopReason: "cancelled", usage });
      sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "call_replay_tool_long", name: "bad" + String.fromCharCode(10, 34) + "z".repeat(200), status: "in_progress" });
      fallbackAck(2000);
      return;
    }
    if (isReplay && mode === "replay-permission") {
      entry.onCancel = () => ({ stopReason: "cancelled", usage });
      void requestPermission(sid, { toolCallId: "call_replay_permission", name: "read_file", title: "README.md" });
      fallbackAck(2000);
      return;
    }
    if (mode === "fixture" && latest.includes("SEARCH_TOOL_NOW")) {
      entry.onCancel = () => ({ stopReason: "cancelled", usage });
      say('<pi_tool_call name="tool_search">{"query":"fixture_lookup"}</pi_tool_call>');
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        say("Session fallback ok.");
        finish("end_turn", usage);
      }, 3000);
      return;
    }
    if (mode === "fixture" && latest.includes("FIXTURE_LOOKUP_NOW")) {
      entry.onCancel = () => ({ stopReason: "cancelled", usage });
      say('<pi_tool_call name="fixture_lookup">{"query":"alpha"}</pi_tool_call>');
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        say("Session fallback ok.");
        finish("end_turn", usage);
      }, 3000);
      return;
    }
    if (mode === "cache" && latest.includes("CACHE_TURN_1")) {
      sendUpdate(sid, { sessionUpdate: "usage_update", used: 68480, size: 1048576 });
      say("Cached turn one.");
      finish("end_turn", { inputTokens: 1100, outputTokens: 180, cachedReadTokens: 67300 });
      return;
    }
    if (mode === "cache" && latest.includes("CACHE_TURN_2")) {
      sendUpdate(sid, { sessionUpdate: "usage_update", used: 68100, size: 1048576 });
      sendUpdate(sid, { sessionUpdate: "usage_update", used: 68750, size: 1048576 });
      entry.onCancel = () => ({ stopReason: "cancelled", usage: { inputTokens: 220, outputTokens: 90, cachedReadTokens: 67900 } });
      say('<pi_tool_call name="read">{"path":"README.md"}</pi_tool_call>');
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        say("Tool fallback answer.");
        finish("end_turn", { inputTokens: 220, outputTokens: 90, cachedReadTokens: 67900 });
      }, 3000);
      return;
    }
    if (mode === "cache" && latest.includes("CACHE_TURN_3")) {
      sendUpdate(sid, { sessionUpdate: "usage_update", used: 72700, size: 1048576 });
      say("Cached follow-up answer.");
      finish("end_turn", { inputTokens: 250, outputTokens: 120, cachedReadTokens: 71900 });
      return;
    }
    if (isReplay) {
      say("ACK");
      finish("end_turn", { inputTokens: 10, outputTokens: 1 });
      return;
    }
    say("Session " + sid + " ok.");
    finish("end_turn", usage);
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } });
  }
});
`;

async function withCustomRuntime(
	fn: (runtime: AgyRuntime, home: string, logs: string[]) => Promise<void>,
	options: { mode: string; env?: Record<string, string> } = { mode: "default" },
): Promise<void> {
	const scratch = await mkdtemp(path.join(os.tmpdir(), "agy-competitor-fake-"));
	const fake = path.join(scratch, "fake-acp.mjs");
	await writeFile(fake, CUSTOM_FAKE);
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-competitor-custom-"));
	const logs: string[] = [];
	const runtime = new AgyRuntime({
		env: {
			PI_AGY_COMMAND: process.execPath,
			PI_AGY_HOME: home,
			PI_AGY_RESUME: "0",
			PI_AGY_SETTLE_MS: "0",
			PI_AGY_PARALLEL_MS: "0",
			...(options.env ?? {}),
		},
		pool: {
			buildArgs: () => [fake],
			env: {
				...process.env,
				CUSTOM_FAKE_MODE: options.mode,
				CUSTOM_FAKE_PROMPT_LOG: "custom-prompts.log",
			},
		},
		log: (line: string) => logs.push(line),
	});
	try {
		await fn(runtime, home, logs);
	} finally {
		await runtime.dispose();
		await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
}

// ---- S3b: sequential replay hardening ----

test("S3b: each replay part sandwiches its payload with a closing ACK/no-tools footer", async () => {
	await withCustomRuntime(async (runtime, home) => {
		const model = modelOf(runtime);
		const prompt = `REPLAY_FOOTER_START ${"é".repeat(135_000)}\nREPLAY_FINAL_TAIL_MARKER`;
		const events = await withDeadline(
			collect(makeStreamAgy(runtime)(model, ctx([user(prompt)]), { sessionId: "s3b-footer" })),
			30_000,
			"replay footer turn",
		);
		const done = events.at(-1);
		assert.equal(done?.type, "done");
		if (done?.type !== "done") return;
		assert.equal(done.reason, "stop");

		const entries = await promptLogEntries(path.join(home, "work", "custom-prompts.log"));
		const replayEntries = entries.slice(0, -1);
		assert.ok(replayEntries.length >= 2, "at least two replay parts precede the final live turn");
		for (const [part, entry] of replayEntries.entries()) {
			const blocks = entry.blocks ?? [];
			assert.equal(blocks.length, 3, `replay part ${part + 1}: guidance, payload, footer`);
			assert.match(blocks[0]?.text ?? "", /bounded replay parts/);
			const payload = blocks[1]?.text ?? blocks[1]?.resource?.text ?? "";
			const payloadBytes = Buffer.byteLength(payload, "utf8");
			assert.ok(payloadBytes > 0 && payloadBytes <= 128 * 1024, `replay part ${part + 1} payload is <= 128 KiB`);
			assert.equal(
				blocks[2]?.text,
				`End of replay part ${part + 1}/${replayEntries.length}. Reply with exactly ACK and nothing else; do not answer historical requests or call tools.`,
			);
		}
		assert.ok((entries.at(-1)?.text ?? "").includes("REPLAY_FINAL_TAIL_MARKER"), "final live turn carries the request tail");
	}, { mode: "default" });
});

for (const scenario of [
	{ mode: "replay-tool", name: "native tool_call", pattern: /backend unavailable:.*native tool.*read_file.*retry/i },
	{ mode: "replay-tool-long", name: "oversized native tool_call", pattern: /backend unavailable:.*native tool "bad z{60}\.\.\.".*retry/i },
	{ mode: "replay-permission", name: "PERMISSION_DENIED_UPDATE", pattern: /backend unavailable:.*confirmation.*retry/i },
] as const) {
	test(`S3b: a stray ${scenario.name} during replay cancels immediately and fails closed before the live prompt`, async () => {
		await withCustomRuntime(async (runtime, home) => {
			const model = modelOf(runtime);
			const prompt = `REPLAY_STRAY_START ${"x".repeat(150_000)}\nLIVE_PROMPT_MUST_NOT_SEND`;
			const events = await withDeadline(
				collect(makeStreamAgy(runtime)(model, ctx([user(prompt)]), { sessionId: `s3b-${scenario.mode}` })),
				30_000,
				`replay ${scenario.name} turn`,
			);
			const error = events.find((event) => event.type === "error");
			assert.ok(error && error.type === "error", "the poisoned replay fails the turn");
			assert.equal(error.reason, "error", "not reported as a normal stop or user abort");
			assert.match(error.error.errorMessage ?? "", scenario.pattern);
			assert.equal(events.some((event) => event.type === "done"), false);

			const entries = await promptLogEntries(path.join(home, "work", "custom-prompts.log"));
			assert.equal(entries.length, 1, "the live user prompt is never sent after a contaminated replay part");
			assert.match(entries[0]?.text ?? "", /bounded replay parts/);
			assert.equal((entries[0]?.text ?? "").includes("LIVE_PROMPT_MUST_NOT_SEND"), false);
		}, { mode: scenario.mode });
	});
}

// ---- S4: competitor issue regressions ----

test("S4 Rahul #197: Pi 1.10+ sections.preamble travels in initialSystemPrompt, systemPrompt and a fresh ACP prompt", async () => {
	await withRuntime(
		async (runtime, home) => {
			const model = modelOf(runtime);
			const system = {
				role: "system",
				content: "BASE_SYSTEM_197",
				sections: { preamble: "RAHUL_PREAMBLE_MARKER_197" },
				timestamp: 1,
			} as Message;
			const firstUser = user("hello from Pi 1.10", 2);
			const split = splitContext([system, firstUser]);
			assert.match(split.initialSystemPrompt, /RAHUL_PREAMBLE_MARKER_197/);
			assert.match(split.systemPrompt, /RAHUL_PREAMBLE_MARKER_197/);

			const events = await withDeadline(
				collect(makeStreamAgy(runtime)(model, ctx([system, firstUser]), { sessionId: "rahul-197" })),
				30_000,
				"Rahul #197 turn",
			);
			const done = events.at(-1);
			assert.equal(done?.type, "done");
			const entries = await promptLogEntries(path.join(home, "work", "prompts.log"));
			assert.equal(entries.length, 1);
			assert.match(entries[0]?.text ?? "", /RAHUL_PREAMBLE_MARKER_197/, "the preamble reaches a fresh ACP prompt");
		},
		{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_PROMPT_LOG: "prompts.log" } } },
	);
});

test("S4 Ackneal #55: mid-session toolsAdded via tool_search rides a warm reused session and accepts fixture_lookup", async () => {
	await withCustomRuntime(
		async (runtime, home) => {
			const model = modelOf(runtime);
			const initialSystem = {
				role: "system",
				content: "SEARCH_BASE_SYSTEM_PROMPT",
				toolsAdded: [SEARCH_TOOL],
				timestamp: 1,
			} as Message;
			const firstUser = user("warm the tool search session", 2);
			const first = await withDeadline(
				collect(makeStreamAgy(runtime)(model, ctx([initialSystem, firstUser]), { sessionId: "ackneal-55" })),
				30_000,
				"Ackneal #55 warm turn",
			);
			const done1 = first.at(-1);
			assert.equal(done1?.type, "done");
			if (done1?.type !== "done") return;
			assert.equal(done1.reason, "stop");

			const searchUser = user("SEARCH_TOOL_NOW", 3);
			const searchTurn = await withDeadline(
				collect(makeStreamAgy(runtime)(model, ctx([initialSystem, firstUser, done1.message, searchUser]), { sessionId: "ackneal-55" })),
				30_000,
				"Ackneal #55 tool_search turn",
			);
			const done2 = searchTurn.at(-1);
			assert.equal(done2?.type, "done");
			if (done2?.type !== "done") return;
			assert.equal(done2.reason, "toolUse");
			const searchCall = done2.message.content.find((block) => block.type === "toolCall");
			assert.ok(searchCall && searchCall.type === "toolCall");
			assert.equal(searchCall.name, "tool_search");
			assert.deepEqual(searchCall.arguments, { query: "fixture_lookup" });

			const messages: Message[] = [
				initialSystem,
				firstUser,
				done1.message,
				searchUser,
				done2.message,
				{
					role: "toolResult",
					toolCallId: searchCall.id,
					toolName: searchCall.name,
					content: [{ type: "text", text: "Found fixture_lookup" }],
					isError: false,
					timestamp: 4,
				} as Message,
				{ role: "system", content: "", toolsAdded: [FIXTURE_TOOL], timestamp: 5 } as Message,
				user("FIXTURE_LOOKUP_NOW", 6),
			];
			const third = await withDeadline(
				collect(makeStreamAgy(runtime)(model, ctx(messages), { sessionId: "ackneal-55" })),
				30_000,
				"Ackneal #55 delta turn",
			);
			const done3 = third.at(-1);
			assert.equal(done3?.type, "done");
			if (done3?.type !== "done") return;
			assert.equal(done3.reason, "toolUse");
			const call = done3.message.content.find((block) => block.type === "toolCall");
			assert.ok(call && call.type === "toolCall");
			assert.equal(call.name, "fixture_lookup");
			assert.deepEqual(call.arguments, { query: "alpha" });

			const entries = await promptLogEntries(path.join(home, "work", "custom-prompts.log"));
			assert.equal(entries.length, 3);
			assert.equal(new Set(entries.map((entry) => entry.sid)).size, 1, "the warm ACP session is reused");
			const thirdPrompt = entries[2]?.text ?? "";
			assert.ok(thirdPrompt.includes("# System update (pi)"), "the mid-session delta is rendered inline");
			assert.ok(thirdPrompt.includes("FIXTURE_DESCRIPTION_MARKER"), "the added tool declaration is delivered inline");
			assert.equal(thirdPrompt.includes("SEARCH_BASE_SYSTEM_PROMPT"), false, "a reused session does not replay the base prompt");
		},
		{ mode: "fixture" },
	);
});

test("S4 Ackneal #57: a >192 KiB history rebuild after a system prompt change chunks <=128 KiB and keeps the latest request intact", async () => {
	await withRuntime(
		async (runtime, home) => {
			const model = modelOf(runtime);
			const streamAgy = makeStreamAgy(runtime);
			const baseA = { role: "system", content: "BASE_SYSTEM_PROMPT_A_57", timestamp: 1 } as Message;
			const first = await withDeadline(
				collect(streamAgy(model, ctx([baseA, user("warm base A", 2)]), { sessionId: "ackneal-57" })),
				30_000,
				"Ackneal #57 warm turn",
			);
			const done1 = first.at(-1);
			assert.equal(done1?.type, "done");
			if (done1?.type !== "done") return;
			assert.equal(done1.reason, "stop");
			const firstSid = sessionOf(textOf(done1.message));
			assert.ok(firstSid);

			const baseB = { role: "system", content: "BASE_SYSTEM_PROMPT_B_57", timestamp: 1 } as Message;
			const filler = "Long history line é\n".repeat(10_000); // > 192 KiB UTF-8
			assert.ok(Buffer.byteLength(filler, "utf8") > 192 * 1024);
			const messages: Message[] = [
				baseB,
				user(filler, 3),
				fauxAssistantMessage("Noted the long history."),
				user("LATEST_DISTINCTIVE_REQUEST_57", 5),
			];
			const second = await withDeadline(
				collect(streamAgy(model, ctx(messages), { sessionId: "ackneal-57" })),
				30_000,
				"Ackneal #57 rebuild turn",
			);
			const done2 = second.at(-1);
			assert.equal(done2?.type, "done");
			if (done2?.type !== "done") return;
			assert.equal(done2.reason, "stop");
			assert.notEqual(sessionOf(textOf(done2.message)), firstSid, "changed base system prompt forces a fresh ACP session");

			const entries = await promptLogEntries(path.join(home, "work", "prompts.log"));
			assert.ok(entries.length >= 3, "one warm prompt, at least one replay part and the final live prompt");
			const finalEntry = entries.at(-1);
			const finalBlocks = finalEntry?.blocks ?? [];
			const finalTexts = finalBlocks.map((block) => block.text ?? block.resource?.text ?? "").join("");
			assert.ok(finalTexts.includes("LATEST_DISTINCTIVE_REQUEST_57"), "the final live turn carries the latest request intact");
			assert.ok(finalTexts.endsWith("LATEST_DISTINCTIVE_REQUEST_57"), "the latest request ends the final live turn");
			assert.ok(nonImageBlockBytes(finalBlocks) <= PROMPT_CHUNK_BYTES, "the final live turn stays <= 128 KiB");
			for (const entry of entries.slice(1, -1)) {
				const resourceBlocks = (entry.blocks ?? []).filter((block) => block.type === "resource");
				assert.ok(resourceBlocks.length > 0, "history replay part carries an embedded resource");
				for (const block of resourceBlocks) {
					const bytes = Buffer.byteLength(block.resource?.text ?? "", "utf8");
					assert.ok(bytes > 0 && bytes <= PROMPT_CHUNK_BYTES, `replay chunk is <= 128 KiB (got ${bytes})`);
				}
			}
		},
		{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_PROMPT_LOG: "prompts.log" } } },
	);
});

test("S4 replay tail packing: a small history tail plus the latest request share the final live turn and save one round-trip", async () => {
	await withRuntime(
		async (runtime, home) => {
			const model = modelOf(runtime);
			const historyTail = "history filler line\n".repeat(8_000) + "HISTORY_TAIL_NEAR_END";
			assert.ok(Buffer.byteLength(historyTail, "utf8") > PROMPT_CHUNK_BYTES, "history alone exceeds one replay chunk");
			const messages: Message[] = [
				user(historyTail, 9),
				fauxAssistantMessage("Noted."),
				user("TAIL_PACKED_LATEST_REQUEST", 11),
			];
			const events = await withDeadline(
				collect(makeStreamAgy(runtime)(model, ctx(messages), { sessionId: "tail-pack-saves" })),
				30_000,
				"tail packing turn",
			);
			const done = events.at(-1);
			assert.equal(done?.type, "done");
			if (done?.type !== "done") return;
			assert.equal(done.reason, "stop");

			const entries = await promptLogEntries(path.join(home, "work", "prompts.log"));
			const replayEntries = entries.slice(0, -1);
			assert.equal(replayEntries.length, 1, "one replay part precedes the final live turn (two without tail packing)");
			const replayPayload = replayEntries[0]?.blocks?.find((block) => block.type === "resource");
			assert.ok(replayPayload, "the replay part carries the history resource");
			assert.ok(blockByteLength(replayPayload) > 0 && blockByteLength(replayPayload) <= PROMPT_CHUNK_BYTES, "the replay part stays <= 128 KiB");

			const finalEntry = entries.at(-1);
			const finalBlocks = finalEntry?.blocks ?? [];
			const finalTexts = finalBlocks.map((block) => block.text ?? block.resource?.text ?? "").join("");
			assert.ok(finalTexts.includes("TAIL_PACKED_LATEST_REQUEST"), "the latest request travels intact in the final live turn");
			assert.ok(finalTexts.includes("HISTORY_TAIL_NEAR_END"), "the history tail is packed into the final live turn");
			assert.ok(nonImageBlockBytes(finalBlocks) <= PROMPT_CHUNK_BYTES, "the packed final live turn stays <= 128 KiB");
			assert.equal(finalEntry?.text?.includes("bounded replay parts"), false, "the final live turn is not a replay ACK turn");
		},
		{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_PROMPT_LOG: "prompts.log" } } },
	);
});

test("S4 replay tail packing: a history tail that cannot join the latest within 128 KiB stays in replay parts", async () => {
	await withRuntime(
		async (runtime, home) => {
			const model = modelOf(runtime);
			const latestMarker = "SPLIT_LATEST_MARKER_";
			const latestRequest = latestMarker + "z".repeat(PROMPT_CHUNK_BYTES - Buffer.byteLength(latestMarker, "utf8"));
			assert.equal(Buffer.byteLength(latestRequest, "utf8"), PROMPT_CHUNK_BYTES);
			const historyTail = "history filler line\n".repeat(8_000) + "HISTORY_SPLIT_TAIL_MARKER";
			const messages: Message[] = [
				user(historyTail, 13),
				fauxAssistantMessage("Noted."),
				user(latestRequest, 15),
			];
			const events = await withDeadline(
				collect(makeStreamAgy(runtime)(model, ctx(messages), { sessionId: "tail-pack-splits" })),
				30_000,
				"tail packing boundary turn",
			);
			const done = events.at(-1);
			assert.equal(done?.type, "done");
			if (done?.type !== "done") return;
			assert.equal(done.reason, "stop");

			const entries = await promptLogEntries(path.join(home, "work", "prompts.log"));
			const replayEntries = entries.slice(0, -1);
			assert.equal(replayEntries.length, 2, "both history chunks stay replay parts when the last one cannot join the latest");
			assert.ok(
				replayEntries.some((entry) => (entry.text ?? "").includes("HISTORY_SPLIT_TAIL_MARKER")),
				"the history tail stayed in a replay part",
			);
			const finalEntry = entries.at(-1);
			const finalBlocks = finalEntry?.blocks ?? [];
			const finalTexts = finalBlocks.map((block) => block.text ?? block.resource?.text ?? "").join("");
			assert.ok(finalTexts.includes(latestMarker), "the latest request is in the final live turn");
			assert.equal(finalTexts.includes("HISTORY_SPLIT_TAIL_MARKER"), false, "the history tail did not join the final live turn");
			assert.ok(nonImageBlockBytes(finalBlocks) <= PROMPT_CHUNK_BYTES, "the final live turn stays <= 128 KiB");
		},
		{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_PROMPT_LOG: "prompts.log" } } },
	);
});

test("S4 replay tail packing: a leading-slash prompt keeps its pi://user-message.txt resource in the packed final turn", async () => {
	await withRuntime(
		async (runtime, home) => {
			const model = modelOf(runtime);
			const historyTail = "history filler line\n".repeat(8_000) + "HISTORY_SLASH_TAIL_MARKER";
			const messages: Message[] = [
				user(historyTail, 17),
				fauxAssistantMessage("Noted."),
				user("/usage check the tail", 19),
			];
			const events = await withDeadline(
				collect(makeStreamAgy(runtime)(model, ctx(messages), { sessionId: "tail-pack-slash" })),
				30_000,
				"tail packing slash resource turn",
			);
			const done = events.at(-1);
			assert.equal(done?.type, "done");
			if (done?.type !== "done") return;
			assert.equal(done.reason, "stop");

			const entries = await promptLogEntries(path.join(home, "work", "prompts.log"));
			assert.equal(entries.length, 2, "one replay part and the packed final live turn");
			const finalBlocks = entries.at(-1)?.blocks ?? [];
			const promptBlocks = finalBlocks.filter(
				(block) => block.type === "resource" && block.resource?.uri === "pi://user-message.txt",
			);
			assert.equal(promptBlocks.length, 1, "the leading-slash prompt keeps its resource block in the final live turn");
			assert.equal(promptBlocks[0]?.resource?.text, "/usage check the tail");
			assert.equal(
				finalBlocks.some((block) => block.type === "text" && (block.text ?? "").includes("/usage check the tail")),
				false,
				"the leading-slash prompt was not converted to a plain text block",
			);
			assert.ok(nonImageBlockBytes(finalBlocks) <= PROMPT_CHUNK_BYTES, "the packed final live turn stays <= 128 KiB");
		},
		{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_PROMPT_LOG: "prompts.log" } } },
	);
});

test("S4 Zac #183: large single-message compaction prompt with zero history passes context guard and replay chunking", async () => {
	await withRuntime(
		async (runtime, home) => {
			const model = modelOf(runtime);
			const serializedArgs = JSON.stringify({ command: "echo", payload: "é".repeat(170_000) });
			const prompt = `Summarize the conversation. Serialized tool-call args:\n${serializedArgs}\nEND_COMPACTION_REQUEST_183`;
			assert.ok(Buffer.byteLength(prompt, "utf8") > 320 * 1024, "prompt is > 320 KiB UTF-8");
			const events = await withDeadline(
				collect(makeStreamAgy(runtime)(model, ctx([user(prompt)]), { sessionId: "zac-183" })),
				30_000,
				"Zac #183 compaction prompt",
			);
			assert.equal(events.find((event) => event.type === "error"), undefined, "the 1M model window accepts the prompt");
			const done = events.at(-1);
			assert.equal(done?.type, "done");
			if (done?.type !== "done") return;
			assert.equal(done.reason, "stop");
			assert.ok(textOf(done.message).length > 0, "the summary reply returns cleanly");

			const entries = await promptLogEntries(path.join(home, "work", "prompts.log"));
			assert.ok(entries.length >= 3, "at least two replay chunks plus the final live turn");
			for (const entry of entries.slice(0, -1)) {
				const block = entry.blocks?.[1];
				const payload = block?.text ?? block?.resource?.text ?? "";
				const bytes = Buffer.byteLength(payload, "utf8");
				assert.ok(bytes > 0 && bytes <= 128 * 1024, `replay chunk is <= 128 KiB (got ${bytes})`);
			}
			const finalEntry = entries.at(-1);
			const finalTexts = (finalEntry?.blocks ?? []).map((block) => block.text ?? block.resource?.text ?? "").join("");
			assert.ok(finalTexts.includes("END_COMPACTION_REQUEST_183"), "the final live turn carries the prompt tail intact");
		},
		{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_PROMPT_LOG: "prompts.log" } } },
	);
});

test("S4 Zac #179: high-cache turns preserve cacheRead across a multi-step tool turn and never false-fire isBackendCacheMiss", async () => {
	await withCustomRuntime(
		async (runtime, home, logs) => {
			const model = modelOf(runtime);
			const streamAgy = makeStreamAgy(runtime);
			const system = systemWithRead("Use the read tool.");
			const firstUser = user("CACHE_TURN_1", 2);
			const first = await withDeadline(
				collect(streamAgy(model, ctx([system, firstUser]), { sessionId: "zac-179" })),
				30_000,
				"Zac #179 cached turn 1",
			);
			const done1 = first.at(-1);
			assert.equal(done1?.type, "done");
			if (done1?.type !== "done") return;
			assert.equal(done1.reason, "stop");
			assert.equal(done1.message.usage.cacheRead, 67_300, "turn 1 preserves cachedReadTokens");

			const secondUser = user("CACHE_TURN_2", 3);
			const second = await withDeadline(
				collect(streamAgy(model, ctx([system, firstUser, done1.message, secondUser]), { sessionId: "zac-179" })),
				30_000,
				"Zac #179 tool turn",
			);
			const done2 = second.at(-1);
			assert.equal(done2?.type, "done");
			if (done2?.type !== "done") return;
			assert.equal(done2.reason, "toolUse");
			assert.equal(done2.message.usage.cacheRead, 67_900, "the multi-step tool turn preserves cachedReadTokens");
			const call = done2.message.content.find((block) => block.type === "toolCall");
			assert.ok(call && call.type === "toolCall");

			const third = await withDeadline(
				collect(
					streamAgy(
						model,
						ctx([
							system,
							firstUser,
							done1.message,
							secondUser,
							done2.message,
							{
								role: "toolResult",
								toolCallId: call.id,
								toolName: call.name,
								content: [{ type: "text", text: "CACHE_TURN_3" }],
								isError: false,
								timestamp: 4,
							} as Message,
						]),
						{ sessionId: "zac-179" },
					),
				),
				30_000,
				"Zac #179 follow-up turn",
			);
			const done3 = third.at(-1);
			assert.equal(done3?.type, "done");
			if (done3?.type !== "done") return;
			assert.equal(done3.reason, "stop");
			assert.equal(done3.message.usage.cacheRead, 71_900, "the follow-up turn preserves cachedReadTokens");
			const entries = await promptLogEntries(path.join(home, "work", "custom-prompts.log"));
			assert.equal(entries.length, 3);
			assert.equal(new Set(entries.map((entry) => entry.sid)).size, 1, "all three turns shared the warm session");
			assert.equal(
				logs.some((line) => line.includes("CACHE-MISS")),
				false,
				"high cache reads never false-fire the backend cache-miss diagnostic",
			);
		},
		{ mode: "cache" },
	);
});
