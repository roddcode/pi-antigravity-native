import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ToolDefinition,
	ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Message, Model, TranscriptContext } from "@earendil-works/pi-ai";
import agyBridgeExtension from "../src/index.ts";
import { AgyRuntime } from "../src/runtime.ts";
import { makeStreamAgy } from "../src/stream.ts";
import { runGoogleSearch } from "../src/search.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = path.resolve(HERE, "helpers", "fake-acp.mjs");
const ENV_KEYS = [
	"PI_AGY_HOME",
	"PI_AGY_COMMAND",
	"PI_AGY_RESUME",
	"PI_AGY_FOLLOW_DIR",
	"PI_AGY_SEARCH_TIMEOUT_SEC",
	"PI_AGY_CANCEL_GRACE_MS",
	"FAKE_ACP_ENTRY",
	"FAKE_ACP_EVENT_LOG",
	"FAKE_ACP_PROMPT_LOG",
	"FAKE_ACP_INVOCATION_LOG",
	"FAKE_ACP_SIGNED_OUT",
	"PI_SUBAGENT_CHILD",
] as const;

interface Notice {
	message: string;
	level?: string;
}

interface TestContext {
	hasUI: boolean;
	mode: "rpc";
	model: { provider: string; id: string };
	ui: {
		notify: (message: string, level?: string) => void;
		setStatus?: () => void;
	};
}

function makeContext(notices: Notice[], model = { provider: "openai", id: "other-model" }): TestContext & ExtensionCommandContext {
	return {
		hasUI: false,
		mode: "rpc",
		model,
		ui: {
			notify: (message: string, level?: string) => notices.push({ message, level }),
			setStatus: () => undefined,
		},
	} as unknown as TestContext & ExtensionCommandContext;
}

interface FakeHost {
	pi: ExtensionAPI;
	handlers: Map<string, Array<(event: unknown, ctx: unknown) => unknown>>;
	commands: Map<string, { getArgumentCompletions?: (prefix: string) => Array<{ value?: string; label?: string; description?: string }> | null; handler: (args: string, ctx: unknown) => Promise<void> }>;
	active: string[];
	allTools: Map<string, { definition: ToolDefinition; sourceInfo: { path: string } }>;
	ownRegistrations: ToolDefinition[];
}

function makeHost(): FakeHost {
	const host: FakeHost = {
		pi: undefined as unknown as ExtensionAPI,
		handlers: new Map(),
		commands: new Map(),
		active: ["read", "bash"],
		allTools: new Map(),
		ownRegistrations: [],
	};
	const builtins = new Set(["read", "bash", "edit", "write"]);
	host.pi = {
		events: { emit: () => undefined },
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			const list = host.handlers.get(event) ?? [];
			list.push(handler);
			host.handlers.set(event, list);
			return () => undefined;
		},
		registerCommand: (
			name: string,
			options: { getArgumentCompletions?: (prefix: string) => Array<{ value?: string; label?: string; description?: string }> | null; handler: (args: string, ctx: unknown) => Promise<void> },
		) => {
			host.commands.set(name, options);
		},
		registerTool: (tool: ToolDefinition) => {
			host.ownRegistrations.push(tool);
			if (host.allTools.has(tool.name)) return;
			host.allTools.set(tool.name, { definition: tool, sourceInfo: { path: "pi-antigravity-native" } });
			if (tool.defaultActive !== false && !host.active.includes(tool.name)) host.active.push(tool.name);
		},
		getActiveTools: () => [...host.active],
		getAllTools: () =>
			[...host.allTools.values()].map(({ definition, sourceInfo }) => ({
				name: definition.name,
				description: definition.description,
				parameters: definition.parameters,
				exposure: "direct",
				sourceInfo,
			})) as unknown as ToolInfo[],
		setActiveTools: (names: string[]) => {
			host.active = [...new Set(names)].filter((name) => builtins.has(name) || host.allTools.has(name));
		},
		registerProvider: () => undefined,
		unregisterProvider: () => undefined,
	} as unknown as ExtensionAPI;
	return host;
}

function addExternalTool(host: FakeHost, name: string): void {
	host.allTools.set(name, {
		definition: {
			name,
			label: "Other search",
			description: "Another extension's search tool",
			parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
			defaultActive: false,
			execute: async () => ({ content: [{ type: "text", text: "other" }], details: {} }),
		} as unknown as ToolDefinition,
		sourceInfo: { path: "other-extension" },
	});
}

interface BootedHost {
	host: FakeHost;
	startupNotices: Notice[];
	command(args: string): Promise<Notice[]>;
	shutdown(): Promise<void>;
	fire(event: string, payload: unknown, ctx?: unknown): Promise<void>;
	tool(name: string): ToolDefinition | undefined;
}

async function bootExtension(
	home: string,
	options: { prepareHost?: (host: FakeHost) => void; fireSessionStart?: boolean } = {},
): Promise<BootedHost> {
	const host = makeHost();
	options.prepareHost?.(host);
	await agyBridgeExtension(host.pi);
	const startupNotices: Notice[] = [];
	const listeners = host.handlers;
	const fire = async (event: string, payload: unknown, ctx?: unknown): Promise<void> => {
		for (const handler of listeners.get(event) ?? []) await handler(payload, ctx ?? makeContext(startupNotices));
	};
	const startCtx = makeContext(startupNotices);
	if (options.fireSessionStart !== false) await fire("session_start", { type: "session_start" }, startCtx);
	let stopped = false;
	return {
		host,
		startupNotices,
		fire,
		async command(args: string): Promise<Notice[]> {
			const command = host.commands.get("agy-native");
			assert.ok(command, "/agy-native is registered");
			const notices: Notice[] = [];
			await command.handler(args, makeContext(notices));
			return notices;
		},
		async shutdown(): Promise<void> {
			if (stopped) return;
			stopped = true;
			await fire("session_shutdown", { type: "session_shutdown" }, makeContext([])).catch(() => undefined);
		},
		tool(name: string): ToolDefinition | undefined {
			return host.allTools.get(name)?.definition;
		},
	};
}

interface SearchSession {
	home: string;
	eventLog: string;
	promptLog: string;
	invocationLog: string;
	boot(options?: { prepareHost?: (host: FakeHost) => void; fireSessionStart?: boolean }): Promise<BootedHost>;
}

async function withHome(
	run: (session: SearchSession) => Promise<void>,
	env: Record<string, string> = {},
): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-search-test-"));
	await mkdir(path.join(home, "work"), { recursive: true });
	const eventLog = path.join(home, "events.jsonl");
	const promptLog = path.join(home, "prompts.jsonl");
	const invocationLog = path.join(home, "invocations.jsonl");
	// The extension constructs its own AgyRuntime from env. A tiny script named `acp` in the private work directory
	// lets the default argv (`node acp --gemini-dir ...`) launch the fake ACP server with no live agy process.
	const launcher = `const { pathToFileURL } = require("node:url");\nimport(pathToFileURL(process.env.FAKE_ACP_ENTRY).href).catch((error) => { console.error(error); process.exit(1); });\n`;
	await writeFile(path.join(home, "work", "acp"), launcher, "utf8");
	const saved = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]));
	process.env.PI_AGY_HOME = home;
	process.env.PI_AGY_COMMAND = process.execPath;
	process.env.PI_AGY_RESUME = "0";
	process.env.PI_AGY_FOLLOW_DIR = "off";
	process.env.FAKE_ACP_ENTRY = FAKE_ACP;
	process.env.FAKE_ACP_EVENT_LOG = eventLog;
	process.env.FAKE_ACP_PROMPT_LOG = promptLog;
	process.env.FAKE_ACP_INVOCATION_LOG = invocationLog;
	delete process.env.FAKE_ACP_SIGNED_OUT;
	delete process.env.PI_AGY_SEARCH_TIMEOUT_SEC;
	delete process.env.PI_AGY_CANCEL_GRACE_MS;
	delete process.env.PI_SUBAGENT_CHILD;
	for (const [key, value] of Object.entries(env)) process.env[key] = value;
	const hosts: BootedHost[] = [];
	try {
		await run({
			home,
			eventLog,
			promptLog,
			invocationLog,
			async boot(options = {}): Promise<BootedHost> {
				const booted = await bootExtension(home, options);
				hosts.push(booted);
				return booted;
			},
		});
	} finally {
		for (const booted of hosts) await booted.shutdown();
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(home, { recursive: true, force: true });
	}
}

async function readJsonLines(file: string): Promise<Record<string, any>[]> {
	try {
		const text = await readFile(file, "utf8");
		return text
			.split(/\r?\n/)
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, any>);
	} catch {
		return [];
	}
}

async function waitForEvent(
	file: string,
	predicate: (event: Record<string, any>) => boolean,
	what: string,
	timeoutMs = 30_000, // only a limit for a stuck test: a busy CI machine is slow, not broken
): Promise<Record<string, any>> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const hit = (await readJsonLines(file)).find(predicate);
		if (hit) return hit;
		if (Date.now() >= deadline) throw new Error(`${what} did not appear in ${file} within ${timeoutMs}ms`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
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

function textOf(blocks: Array<{ type: string; text?: string }>): string {
	return blocks.map((block) => (block.type === "text" ? block.text ?? "" : "")).join("");
}

const toolCtx = {} as never;

async function enableSearch(host: BootedHost): Promise<ToolDefinition> {
	const notices = await host.command("search on");
	assert.equal(notices.length, 1, `one search command notice:\n${JSON.stringify(notices)}`);
	assert.equal(notices[0]!.level, "info");
	const tool = host.tool("google_search");
	assert.ok(tool, "google_search tool is registered after search on");
	return tool;
}

test("google_search: off by default and hidden, appears in completions and help", async () => {
	await withHome(async (session) => {
		const host = await session.boot();
		assert.deepEqual(host.host.active, ["read", "bash"], "no google_search tool is active by default");
		assert.equal(host.tool("google_search"), undefined, "off by default registers no google_search tool");
		const state = await host.command("search");
		assert.equal(state.length, 1);
		assert.equal(state[0]!.level, "info");
		assert.match(state[0]!.message, /google_search is off/);
		assert.match(state[0]!.message, /Antigravity quota/);
		const completions = host.host.commands.get("agy-native")?.getArgumentCompletions?.("se") ?? [];
		assert.ok(completions.some((item) => item.value === "search"), `search is a completion:\n${JSON.stringify(completions)}`);
		const sub = host.host.commands.get("agy-native")?.getArgumentCompletions?.("search ") ?? [];
		assert.deepEqual(sub.map((item) => item.value), ["search on", "search off"]);
		const help = await host.command("help");
		assert.equal(help.length, 1);
		assert.match(help[0]!.message, /search \[on\|off\]/);
		assert.match(help[0]!.message, /google_search/);
	});
});

test("google_search: /agy-native search on|off persists under the bridge home and applies at once", async () => {
	await withHome(async (session) => {
		const first = await session.boot();
		assert.equal(first.tool("google_search"), undefined);
		const on = await first.command("search on");
		assert.equal(on[0]!.level, "info");
		assert.match(on[0]!.message, /google_search on/);
		assert.ok(first.host.active.includes("google_search"), "search on activates the tool at once");
		const stateOn = await first.command("search");
		assert.match(stateOn[0]!.message, /google_search is on/);
		await first.shutdown();

		const reloaded = await session.boot();
		assert.ok(reloaded.host.active.includes("google_search"), "persisted on is reapplied at session start");
		assert.ok(reloaded.tool("google_search"));
		const off = await reloaded.command("search off");
		assert.equal(off[0]!.level, "info");
		assert.match(off[0]!.message, /google_search off/);
		assert.equal(reloaded.host.active.includes("google_search"), false, "search off deactivates the tool at once");
		const stateOff = await reloaded.command("search");
		assert.match(stateOff[0]!.message, /google_search is off/);
		await reloaded.shutdown();

		const afterOff = await session.boot();
		assert.equal(afterOff.tool("google_search"), undefined, "persisted off stays hidden after reload");
		assert.equal(afterOff.host.active.includes("google_search"), false);
	});
});

test("google_search: success returns a bounded answer with sources from a fresh default-model session and no Pi history", async () => {
	await withHome(async (session) => {
		const host = await session.boot();
		const tool = await enableSearch(host);
		const notices = await host.command("search");
		assert.match(notices[0]!.message, /google_search is on/);
		const result = await withDeadline(
			tool.execute(
				"call-search-1",
				{ query: "[SCENARIO:SEARCH_OK] latest pi release", instruction: "Prefer official sources" },
				undefined,
				undefined,
				toolCtx,
			),
			10_000,
			"google_search success",
		);
		const text = textOf(result.content as Array<{ type: string; text?: string }>);
		assert.match(text, /untrusted web content/i);
		assert.match(text, /Grounded answer\./);
		const expectedSources = [
			"https://vertexaisearch.cloud.google.com/grounding-api-redirect/SEARCH_UPDATE?x=1",
			"https://vertexaisearch.cloud.google.com/grounding-api-redirect/SEARCH_ANSWER?authuser=0&x=1",
		];
		assert.deepEqual(
			[...((result.details as { sources?: string[] }).sources ?? [])].sort(),
			[...expectedSources].sort(),
			"both source links are returned unchanged",
		);
		for (const url of expectedSources) assert.ok(text.includes(url), `answer includes ${url} unchanged`);
		for (const url of expectedSources) assert.equal(text.split(url).length - 1, 1, `${url} is listed once`);

		const prompts = await readJsonLines(session.promptLog);
		assert.equal(prompts.length, 1, "one fresh search prompt was sent");
		const sent = prompts[0]!;
		assert.equal(sent.text.includes("latest pi release"), true, "query reaches agy");
		assert.equal(sent.text.includes("Prefer official sources"), true, "instruction focus reaches agy");
		assert.equal(sent.text.includes("search_web"), true, "prompt asks agy for its native search_web");
		assert.match(sent.text, /Do not use any other tool\./);
		assert.equal(sent.text.includes("conversation.md"), false, "no Pi conversation history is sent");
		assert.equal(sent.text.includes("<pi_tool_call>"), false, "no Pi system prompt or tool protocol is sent");
		assert.deepEqual(
			(sent.blocks as Array<{ type?: string }>).map((block) => block.type),
			["text"],
			"the one-shot prompt is plain search text only",
		);

		const promptEvent = await waitForEvent(session.eventLog, (event) => event.event === "session/prompt", "search prompt event");
		const sid = String(promptEvent.sessionId);
		const events = await readJsonLines(session.eventLog);
		assert.equal(events.some((event) => event.event === "session/resume"), false, "search never resumes a conversation");
		const searchNew = events.filter((event) => event.event === "session/new/ok" && event.sessionId === sid);
		assert.equal(searchNew.length, 1, "the search session is a fresh session/new");
		const config = events.filter((event) => event.event === "set_config" && event.sessionId === sid);
		assert.ok(config.some((event) => event.configId === "model" && event.value === "gemini-4-neon"), "default account model selected");
		assert.ok(config.some((event) => event.configId === "thought_level" && event.value === "low"), "lowest advertised thinking level selected");
		await waitForEvent(session.eventLog, (event) => event.event === "session/close" && event.sessionId === sid, "search session close");
	});
});

test("google_search: output is bounded and framed as untrusted with bounded sources", async () => {
	await withHome(async (session) => {
		const host = await session.boot();
		const tool = await enableSearch(host);
		const result = await withDeadline(
			tool.execute("call-search-long", { query: "[SCENARIO:SEARCH_LONG] long result" }, undefined, undefined, toolCtx),
			10_000,
			"google_search long result",
		);
		const text = textOf(result.content as Array<{ type: string; text?: string }>);
		assert.match(text, /untrusted web content/i);
		assert.ok(text.length < 16_000, `output is bounded (got ${text.length} chars)`);
		assert.match(text, /truncated/i);
		const sources = (result.details as { sources?: string[] }).sources ?? [];
		assert.ok(sources.length <= 8, `sources are bounded (got ${sources.length})`);
		assert.equal(sources[0], "https://vertexaisearch.cloud.google.com/grounding-api-redirect/LINK_0?x=0");
		assert.equal(sources.some((url) => url.includes("LINK_11")), false);
	});
});

test("google_search: an answer without a completed search_web call is an error and other native tools are not executed", async () => {
	await withHome(async (session) => {
		const host = await session.boot();
		const tool = await enableSearch(host);
		for (const scenario of ["[SCENARIO:SEARCH_NO_COMPLETION]", "[SCENARIO:SEARCH_NO_TOOL]"]) {
			await assert.rejects(
				tool.execute("call-ungrounded", { query: `${scenario} ungrounded` }, undefined, undefined, toolCtx),
				/completed search_web|ungrounded/i,
				`${scenario} must not return an ungrounded answer`,
			);
		}
		await assert.rejects(
			tool.execute("call-other", { query: "[SCENARIO:SEARCH_OTHER_TOOL] other tool" }, undefined, undefined, toolCtx),
			/run_command|native tool|not executed/i,
			"a non-search native tool attempt fails clearly",
		);
		const events = await readJsonLines(session.eventLog);
		const prompts = events.filter((event) => event.event === "session/prompt");
		assert.equal(prompts.length, 3, "one prompt per search call, no retry");
		const otherSid = String(prompts.at(-1)!.sessionId);
		await waitForEvent(
			session.eventLog,
			(event) => event.event === "session/cancel" && event.sessionId === otherSid,
			"other native tool cancel",
		);
	});
});

test("google_search: permission requests are still rejected", async () => {
	await withHome(async (session) => {
		const host = await session.boot();
		const tool = await enableSearch(host);
		const result = await withDeadline(
			tool.execute("call-perm", { query: "[SCENARIO:SEARCH_PERMISSION] permission check" }, undefined, undefined, toolCtx),
			10_000,
			"google_search permission scenario",
		);
		assert.match(textOf(result.content as Array<{ type: string; text?: string }>), /Permission-checked answer\./);
		const reply = await waitForEvent(session.eventLog, (event) => event.event === "permission_reply", "permission reply");
		assert.equal(reply.result?.outcome?.outcome, "selected");
		assert.equal(reply.result?.outcome?.optionId, "reject_search", "the bridge selects the reject option");
	});
});

test("google_search: abort cancels the ACP turn promptly", async () => {
	await withHome(async (session) => {
		const host = await session.boot();
		const tool = await enableSearch(host);
		const controller = new AbortController();
		const work = tool.execute(
			"call-abort",
			{ query: "[SCENARIO:SEARCH_ABORT] abort me" },
			controller.signal,
			undefined,
			toolCtx,
		);
		const promptEvent = await waitForEvent(session.eventLog, (event) => event.event === "session/prompt", "abort prompt");
		const started = Date.now();
		controller.abort();
		await assert.rejects(withDeadline(work, 15_000, "aborted google_search"), /aborted/i);
		assert.ok(Date.now() - started < 10_000, "abort settles promptly");
		await waitForEvent(
			session.eventLog,
			(event) => event.event === "session/cancel" && event.sessionId === promptEvent.sessionId,
			"abort cancel",
		);
	});
});

test("google_search: a bounded total timeout applies", async () => {
	await withHome(
		async (session) => {
			const host = await session.boot();
			const tool = await enableSearch(host);
			const work = tool.execute(
				"call-timeout",
				{ query: "[SCENARIO:SEARCH_TIMEOUT] hang" },
				undefined,
				undefined,
				toolCtx,
			);
			const failed = assert.rejects(withDeadline(work, 30_000, "timed out google_search"), /timed out/i);
			const promptEvent = await waitForEvent(session.eventLog, (event) => event.event === "session/prompt", "timeout prompt");
			await failed;
			await waitForEvent(session.eventLog, (event) => event.event === "session/cancel" && event.sessionId === promptEvent.sessionId, "timeout cancel");
			const events = await readJsonLines(session.eventLog);
			assert.equal(events.filter((event) => event.event === "session/prompt").length, 1, "timeout is not retried");
			const invocations = await readJsonLines(session.invocationLog);
			assert.equal(invocations.length, 1, "one fake agy process started");
		},
		{ PI_AGY_SEARCH_TIMEOUT_SEC: "8", PI_AGY_CANCEL_GRACE_MS: "200" },
	);
});

test("google_search: quota and auth errors surface readably without retry, and missing agy is readable", async () => {
	await withHome(async (session) => {
		const host = await session.boot();
		const tool = await enableSearch(host);
		await assert.rejects(
			tool.execute("call-quota", { query: "[SCENARIO:QUOTA] quota failure" }, undefined, undefined, toolCtx),
			/quota|429|RESOURCE_EXHAUSTED/i,
		);
		const events = await readJsonLines(session.eventLog);
		assert.equal(events.filter((event) => event.event === "session/prompt").length, 1, "quota failure is not retried");
		assert.equal((await readJsonLines(session.promptLog)).length, 1, "one prompt reached agy");
		assert.equal((await readJsonLines(session.invocationLog)).length, 1, "one process served the quota failure");
	});

	await withHome(
		async (session) => {
			const host = await session.boot();
			const tool = await enableSearch(host);
			await assert.rejects(
				tool.execute("call-auth", { query: "[SCENARIO:SEARCH_OK] auth failure" }, undefined, undefined, toolCtx),
				/authentication required|not logged in/i,
			);
			const events = await readJsonLines(session.eventLog);
			assert.equal(events.filter((event) => event.event === "session/new").length, 1, "the auth failure is not retried");
			assert.equal(events.filter((event) => event.event === "session/prompt").length, 0);
			assert.equal((await readJsonLines(session.invocationLog)).length, 1, "one process attempted the session");
		},
		{ FAKE_ACP_SIGNED_OUT: "1" },
	);

	await withHome(
		async (session) => {
			const host = await session.boot();
			const tool = await enableSearch(host);
			await assert.rejects(
				tool.execute("call-missing", { query: "[SCENARIO:SEARCH_OK] missing agy" }, undefined, undefined, toolCtx),
				/spawn failed|ENOENT|not found|missing-agy/i,
			);
		},
		{ PI_AGY_COMMAND: "pi-antigravity-native-missing-agy" },
	);
});

test("google_search: a concurrent conversation session on the same process is unaffected", async () => {
	await withHome(async (session) => {
		const runtime = new AgyRuntime();
		try {
			const model = {
				id: "gemini-4-neon",
				name: "Gemini 4 Neon",
				api: "agy-acp",
				provider: "agy",
				baseUrl: "process://agy-acp",
				reasoning: true,
				thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 64_000,
			} as unknown as Model<any>;
			const context = (messages: Message[]): TranscriptContext => ({ messages }) as unknown as TranscriptContext;
			const collect = async (stream: ReturnType<ReturnType<typeof makeStreamAgy>>) => {
				const events = [];
				for await (const event of stream) events.push(event);
				return events;
			};
			const conversation = collect(
				makeStreamAgy(runtime)(
					model,
					context([{ role: "user", content: "[SCENARIO:SLOW_OK] keep alive", timestamp: Date.now() }]),
					{ sessionId: "conversation-session-1" },
				),
			);
			const conversationPrompt = await waitForEvent(
				session.eventLog,
				(event) => event.event === "session/prompt",
				"conversation prompt",
			);
			const search = runGoogleSearch(runtime, {
				query: "[SCENARIO:SEARCH_OK] concurrent search",
				instruction: "Stay separate",
			});
			const [searchResult, conversationEvents] = await Promise.all([search, conversation]);
			assert.match(searchResult.text, /Grounded answer\./);
			const done = conversationEvents.find((event) => event.type === "done");
			assert.ok(done && done.type === "done");
			const reply = (done.message as AssistantMessage).content
				.map((block) => (block.type === "text" ? block.text : ""))
				.join("");
			assert.match(reply, /SLOW_OK/);
			const conversationSid = String(conversationPrompt.sessionId);
			const events = await readJsonLines(session.eventLog);
			const prompts = events.filter((event) => event.event === "session/prompt");
			assert.equal(prompts.length, 2, "the conversation and the search each sent one prompt");
			assert.notEqual(String(prompts[1]!.sessionId), conversationSid, "the search uses its own fresh session");
			assert.equal(String(prompts[1]!.pid), String(prompts[0]!.pid), "the search shares the existing process");
			assert.equal(
				events.some((event) => event.event === "session/close" && event.sessionId === conversationSid),
				false,
				"the search never closes the conversation session",
			);
			const status = runtime.pool.status();
			assert.equal(status.busy, 0);
			assert.equal(status.idle, 1, "the conversation stays pooled after the search");
			await waitForEvent(
				session.eventLog,
				(event) => event.event === "session/close" && event.sessionId === String(prompts[1]!.sessionId),
				"search session close after concurrent use",
			);
		} finally {
			await runtime.dispose();
		}
	});
});

test("google_search: subagent child extension returns early and registers no tool or command", async () => {
	await withHome(
		async (session) => {
			const child = await session.boot();
			assert.equal(child.host.commands.size, 0, "the child extension returns before registering commands");
			assert.equal(child.host.ownRegistrations.length, 0, "the child registers no google_search tool");
			assert.equal(child.tool("google_search"), undefined);
		},
		{ PI_SUBAGENT_CHILD: "1" },
	);
});

test("google_search: a conflicting google_search from another extension fails enabling readably and never crashes startup", async () => {
	await withHome(async (session) => {
		const first = await session.boot({ prepareHost: (host) => addExternalTool(host, "google_search") });
		const notices = await first.command("search on");
		assert.equal(notices[0]!.level, "error");
		assert.match(notices[0]!.message, /google_search.*(already|conflict)/i);
		assert.equal(
			first.host.ownRegistrations.some((tool) => tool.name === "google_search"),
			false,
			"the bridge does not register over another extension's tool",
		);
		const state = await first.command("search");
		assert.match(state[0]!.message, /google_search is off/, "a rejected enable leaves the persisted choice off");
		await first.shutdown();

		const enabled = await session.boot();
		await enabled.command("search on");
		await enabled.shutdown();

		const duplicate = await session.boot({ prepareHost: (host) => addExternalTool(host, "google_search") });
		assert.ok(
			duplicate.startupNotices.some((notice) => notice.level === "error" && /google_search.*(already|conflict)/i.test(notice.message)),
			`startup reports the conflict readably:\n${JSON.stringify(duplicate.startupNotices)}`,
		);
		assert.equal(
			duplicate.host.ownRegistrations.some((tool) => tool.name === "google_search"),
			false,
			"startup does not register over another extension's tool",
		);
		const conflicted = await duplicate.command("search");
		assert.equal(conflicted[0]!.level, "warning");
		assert.match(conflicted[0]!.message, /google_search is on but unavailable: .*another extension/);
		duplicate.host.active.push("google_search");
		await duplicate.command("search off");
		assert.ok(duplicate.host.active.includes("google_search"), "search off leaves another extension's tool active");
	});
});

test("google_search: a pending backend notice is reported as quota, and a recovered one is not", async () => {
	await withHome(async (session) => {
		const host = await session.boot();
		const tool = await enableSearch(host);
		for (const mode of ["EARLY", "LATE"]) {
			await assert.rejects(
				tool.execute(`call-notice-${mode}`, { query: `[SCENARIO:SEARCH_NOTICE_${mode}]` }, undefined, undefined, toolCtx),
				/quota exceeded.*RESOURCE_EXHAUSTED/,
				mode,
			);
		}
		const result = await tool.execute("call-notice-ok", { query: "[SCENARIO:SEARCH_NOTICE_RECOVERED]" }, undefined, undefined, toolCtx);
		const text = textOf(result.content as Array<{ type: string; text?: string }>);
		assert.match(text, /Recovered answer\./);
		assert.doesNotMatch(text, /API error/);
	});
});

test("google_search: a lease that arrives after an abort is finished once and its close failure is contained", async () => {
	let deliver: (lease: unknown) => void = () => undefined;
	let acquired: () => void = () => undefined;
	const acquiring = new Promise<void>((resolve) => (acquired = resolve));
	let finished = 0;
	const runtime = {
		config: { searchTimeoutMs: 5_000, cancelGraceMs: 10 },
		decorateError: (message: string) => message,
		pool: {
			discover: async () => ({ configOptions: [{ id: "model", currentValue: "gemini-4-neon" }] }),
			acquire: () => {
				acquired();
				return new Promise((resolve) => (deliver = resolve));
			},
		},
	} as unknown as AgyRuntime;
	const controller = new AbortController();
	const work = runGoogleSearch(runtime, { query: "late lease" }, controller.signal);
	await acquiring;
	controller.abort();
	await assert.rejects(work, /aborted/);
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		deliver({
			finish: async () => {
				finished += 1;
				throw new Error("close failed");
			},
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
	assert.equal(finished, 1);
	assert.deepEqual(unhandled, []);
});
