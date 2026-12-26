import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import agyBridgeExtension from "../src/index.ts";
import { apiKeyPathsFor, DEFAULT_ACCOUNT } from "../src/accounts.ts";
import type { Api, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { quotaOptionsFor } from "../src/account-usage.ts";
import { AgyRuntime } from "../src/runtime.ts";
import { makeStreamAgy } from "../src/stream.ts";
import { fetchQuota, GENTLE_USAGE_SOURCE_EVENT, setCachedQuota, type GentleUsageSource } from "../src/quota.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_USAGE_ACP = path.resolve(HERE, "helpers", "fake-usage-acp.mjs");
const SYNTHETIC_KEY = "AIzaSyntheticExtensionQuotaKey000001";

const ENV_KEYS = [
	"PI_AGY_HOME",
	"PI_AGY_COMMAND",
	"PI_AGY_RESUME",
	"PI_AGY_FOLLOW_DIR",
	"PI_AGY_ACCOUNTS",
	"PI_AGY_CANCEL_GRACE_MS",
	"NODE_OPTIONS",
	"FAKE_USAGE_ENTRY",
	"FAKE_USAGE_CONFIG",
	"QUOTA_FAKE_PAYLOAD",
	"QUOTA_FAKE_SPAWN_LOG",
	"GENTLE_SHELL",
	"GENTLE_SHELL_VERSION",
	"GENTLE_SHELL_USER_PI_HOME",
	"PI_CODING_AGENT_DIR",
] as const;

// A Node --require preload makes `node usage --json` (the default account's free quota query) answer from
// QUOTA_FAKE_PAYLOAD without running a real agy. Extra-account ACP processes (entry `acp`) continue to the launcher.
const PRELOAD = `
const { appendFileSync, writeSync } = require("node:fs");
const path = require("node:path");
const entry = process.argv[1] ? path.basename(process.argv[1]) : "";
if (entry === "usage" && process.argv.includes("--json")) {
	const log = process.env.QUOTA_FAKE_SPAWN_LOG;
	if (log) {
		try {
			appendFileSync(log, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + "\\n");
		} catch {}
	}
	try {
		writeSync(1, process.env.QUOTA_FAKE_PAYLOAD ?? "");
	} catch {}
	process.exit(0);
}
`;

function usageMarkdown(weekly: number, fiveHour = 100): string {
	return `### Session
- Context: 0 / 1048576 tokens (0%)
- Total tokens: 0

### Quota
- **Gemini Models**
  - Weekly Limit Remaining: ${weekly}% (resets 2026-12-28 13:28 -05)
  - Five Hour Limit Remaining: ${fiveHour}% (resets 2026-12-26 17:01 -05)
- **Claude and GPT models**
  - Weekly Limit Remaining: 50% (resets 2027-01-01 22:03 -05)
  - Five Hour Limit Remaining: 100%`;
}

function usageJsonPayload(fraction: number): string {
	return JSON.stringify({
		conversation_id: "",
		status: "SUCCESS",
		num_turns: 0,
		usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 },
		command: {
			name: "usage",
			data: {
				groups: [
					{
						name: "Gemini Models",
						buckets: [
							{ id: "g-5h", name: "5h", window: "5h", remaining_fraction: fraction },
							{ id: "g-weekly", name: "weekly", window: "weekly", remaining_fraction: fraction },
						],
					},
				],
			},
		},
	});
}

interface TestContext {
	hasUI: boolean;
	mode: "rpc";
	model?: { provider: string; id: string };
	notices: Array<{ message: string; level?: string }>;
	statuses: Array<string | undefined>;
	ui: {
		notify(message: string, level?: string): void;
		setStatus(key: string, value: string | undefined): void;
		input(): Promise<string | undefined>;
		confirm(): Promise<boolean>;
	};
}

function makeContext(options: { model?: { provider: string; id: string } } = {}): TestContext {
	const notices: Array<{ message: string; level?: string }> = [];
	const statuses: Array<string | undefined> = [];
	return {
		hasUI: true,
		mode: "rpc",
		...(options.model ? { model: options.model } : {}),
		notices,
		statuses,
		ui: {
			notify: (message, level) => void notices.push({ message, level }),
			setStatus: (key, value) => {
				if (key === "agy-quota") statuses.push(value);
			},
			input: async () => undefined,
			confirm: async () => true,
		},
	};
}

interface Bridge {
	pi: ExtensionAPI;
	providers: string[];
	sources: GentleUsageSource[];
	tools: string[];
	complete(prefix: string): string[];
	command(args: string, ctx: TestContext): Promise<void>;
	fire(event: string, payload: unknown, ctx: TestContext): Promise<void>;
}

function makeBridge(): Bridge {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const providers: string[] = [];
	const sources: GentleUsageSource[] = [];
	const tools: string[] = [];
	let complete: ((prefix: string) => Array<{ value: string }> | null) | undefined;
	const pi = {
		events: {
			emit: (event: string, payload: unknown) => {
				if (event === GENTLE_USAGE_SOURCE_EVENT) sources.push(payload as GentleUsageSource);
			},
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, handler);
			return () => handlers.delete(event);
		},
		registerCommand: (_name: string, options: { handler: (args: string, ctx: unknown) => Promise<void>; getArgumentCompletions?: typeof complete }) => {
			complete = options.getArgumentCompletions;
			commands.set(_name, options.handler);
		},
		registerProvider: (provider: { id?: string }) => {
			providers.push(String(provider.id));
		},
		unregisterProvider: () => undefined,
		registerTool: (tool: { name: string }) => void tools.push(tool.name),
	} as unknown as ExtensionAPI;
	return {
		pi,
		providers,
		sources,
		tools,
		complete: (prefix) => (complete?.(prefix) ?? []).map((item) => item.value),
		command: async (args, ctx) => {
			const handler = commands.get("agy-native");
			assert.ok(handler, "/agy-native is registered");
			await handler(args, ctx as unknown as ExtensionCommandContext);
		},
		fire: async (event, payload, ctx) => {
			const handler = handlers.get(event);
			assert.ok(handler, `${event} is handled`);
			await handler(payload, ctx as unknown as ExtensionContext);
		},
	};
}

interface AccountOption {
	id: string;
	alias?: string;
	email?: string;
	enabled?: boolean;
	weekly?: number;
	fiveHour?: number;
	fake?: Record<string, unknown>;
}

interface HomeOptions {
	accounts?: AccountOption[];
	defaultText?: string;
	defaultFake?: Record<string, unknown>;
	defaultUsagePayload?: string;
	apiKeyAccounts?: string[];
}

interface HomeSession {
	bridge: Bridge;
	home: string;
	promptLog: string;
	eventLog: string;
	invocationLog: string;
	spawnLog: string;
	ctx: TestContext;
}

function makeLauncher(): string {
	return `const { pathToFileURL } = require("node:url");\nimport(pathToFileURL(process.env.FAKE_USAGE_ENTRY).href).catch((error) => { console.error(error); process.exit(1); });\n`;
}

async function withHome(run: (session: HomeSession) => Promise<void>, options: HomeOptions = {}): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-extension-quota-"));
	const accounts = options.accounts ?? [];
	const promptLog = path.join(home, "prompts.jsonl");
	const eventLog = path.join(home, "events.jsonl");
	const invocationLog = path.join(home, "invocations.jsonl");
	const spawnLog = path.join(home, "usage-spawns.jsonl");
	const preload = path.join(home, "fake-usage-preload.cjs");
	await writeFile(preload, PRELOAD, "utf8");
	const launcher = makeLauncher();
	for (const id of [DEFAULT_ACCOUNT, ...accounts.map((account) => account.id)]) {
		const workDir = id === DEFAULT_ACCOUNT ? path.join(home, "work") : path.join(home, "accounts", id, "work");
		await mkdir(workDir, { recursive: true });
		await writeFile(path.join(workDir, "acp"), launcher, "utf8");
	}
	await writeFile(
		path.join(home, "accounts.json"),
		`${JSON.stringify(
			{
				version: 1,
				accounts: accounts.map((account) => ({
					id: account.id,
					...(account.alias ? { alias: account.alias } : {}),
					...(account.email ? { email: account.email } : {}),
					enabled: account.enabled !== false,
					createdAt: 0,
				})),
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	const configFile = path.join(home, "fake-usage-config.json");
	await writeFile(
		configFile,
		JSON.stringify({
			promptLog,
			eventLog,
			invocationLog,
			default: { mode: "ok", text: options.defaultText ?? usageMarkdown(42), email: "default@example.com", ...(options.defaultFake ?? {}) },
			accounts: Object.fromEntries(
				accounts.map((account) => [
					account.id,
					{
						mode: "ok",
						text: usageMarkdown(account.weekly ?? 42, account.fiveHour ?? 100),
						email: account.email ?? `${account.id}@example.com`,
						...(account.fake ?? {}),
					},
				]),
			),
		}),
		"utf8",
	);
	for (const id of options.apiKeyAccounts ?? []) {
		const file = apiKeyPathsFor(home, id).apiKeyFile;
		await mkdir(path.dirname(file), { recursive: true });
		await writeFile(file, `${SYNTHETIC_KEY}\n`, "utf8");
	}

	const saved = new Map<string, string | undefined>(ENV_KEYS.map((name) => [name, process.env[name]]));
	const clearQuotaCaches = (): void => {
		setCachedQuota(undefined, { command: process.execPath });
		setCachedQuota(undefined, { command: process.execPath, authMode: "api-key" });
		for (const account of accounts) {
			const geminiDir = path.join(home, "accounts", account.id);
			setCachedQuota(undefined, { command: process.execPath, geminiDir, authMode: "google" });
			setCachedQuota(undefined, { command: process.execPath, geminiDir, authMode: "api-key" });
		}
	};
	process.env.PI_AGY_HOME = home;
	process.env.PI_AGY_COMMAND = process.execPath;
	process.env.PI_AGY_RESUME = "0";
	process.env.PI_AGY_FOLLOW_DIR = "off";
	process.env.PI_AGY_CANCEL_GRACE_MS = "200";
	process.env.NODE_OPTIONS = `--require "${preload.replace(/\\/g, "/")}"`;
	process.env.FAKE_USAGE_ENTRY = FAKE_USAGE_ACP;
	process.env.FAKE_USAGE_CONFIG = configFile;
	process.env.QUOTA_FAKE_PAYLOAD = options.defaultUsagePayload ?? usageJsonPayload(0.42);
	process.env.QUOTA_FAKE_SPAWN_LOG = spawnLog;
	for (const name of [
		"PI_AGY_ACCOUNTS",
		"GENTLE_SHELL",
		"GENTLE_SHELL_VERSION",
		"GENTLE_SHELL_USER_PI_HOME",
		"PI_CODING_AGENT_DIR",
	] as const) {
		delete process.env[name];
	}
	clearQuotaCaches();
	const bridge = makeBridge();
	try {
		await agyBridgeExtension(bridge.pi);
		await run({ bridge, home, promptLog, eventLog, invocationLog, spawnLog, ctx: makeContext() });
	} finally {
		await bridge.fire("session_shutdown", { type: "session_shutdown" }, makeContext()).catch(() => undefined);
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		clearQuotaCaches();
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(check: () => T | undefined, what: string, timeoutMs = 6_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = check();
		if (value !== undefined) return value;
		if (Date.now() >= deadline) throw new Error(`${what} did not happen within ${timeoutMs}ms`);
		await sleep(20);
	}
}

test("quota <id>: an extra Google account answers from its own /usage and names that source", async () => {
	await withHome(async ({ bridge, ctx, promptLog, invocationLog, spawnLog }) => {
		await bridge.command("quota work", ctx);
		assert.equal(ctx.notices.length, 1, JSON.stringify(ctx.notices));
		const notice = ctx.notices[0]!;
		assert.equal(notice.level, "info");
		assert.match(
			notice.message,
			/^pi-antigravity-native quota · agy-work \(reported by \/usage in the account's own agy\)/,
		);
		assert.match(notice.message, /87% remaining/);
		assert.match(notice.message, /100% remaining/);
		assert.equal(notice.message.includes("42%"), false, "the default account's numbers are not shown for work");

		const prompts = await readJsonLines(promptLog);
		assert.equal(prompts.length, 1);
		assert.equal(prompts[0]!.key, "work");
		assert.equal(prompts[0]!.text, "/usage");
		const invocations = await readJsonLines(invocationLog);
		assert.deepEqual([...new Set(invocations.map((entry) => entry.key))], ["work"], "only the account's own agy ran");
		assert.deepEqual(await readJsonLines(spawnLog), [], "agy usage --json was not spawned for the extra account");
	}, { accounts: [{ id: "work", alias: "work", email: "work@example.com", weekly: 87 }] });
});

test("usage sources, status chip and low-quota alert work for an enabled extra Google account without sharing numbers", async () => {
	await withHome(
		async ({ bridge, invocationLog, spawnLog, promptLog }) => {
			const providers = [...new Set(bridge.sources.map((source) => source.provider))].sort();
			assert.deepEqual(providers, ["agy", "agy-other", "agy-work"]);
			const sourceFor = (provider: string): GentleUsageSource => {
				const found = [...bridge.sources].reverse().find((source) => source.provider === provider);
				assert.ok(found, `${provider} source emitted`);
				return found;
			};

			const workUsage = await sourceFor("agy-work").fetch(undefined, fetch, 1000);
			assert.ok(workUsage);
			assert.equal(workUsage.provider, "agy-work");
			const workWeek = workUsage.limits[0]!.windows.find((window) => window.label === "week");
			assert.equal(workWeek?.usedPercent, 84, "16% remaining is 84% used for this account");

			const defaultUsage = await sourceFor("agy").fetch(undefined, fetch, 1000);
			assert.ok(defaultUsage);
			const defaultWeek = defaultUsage.limits[0]!.windows.find((window) => window.label === "week");
			assert.equal(defaultWeek?.usedPercent, 58, "the default account keeps its own 42% remaining");

			const otherUsage = await sourceFor("agy-other").fetch(undefined, fetch, 1000);
			assert.ok(otherUsage);
			const otherWeek = otherUsage.limits[0]!.windows.find((window) => window.label === "week");
			assert.equal(otherWeek?.usedPercent, 36, "64% remaining is 36% used for the other account");

			const chipCtx = makeContext({ model: { provider: "agy-work", id: "gemini-4-neon" } });
			await bridge.fire("session_start", { type: "session_start" }, chipCtx);
			const chip = await waitFor(
				() => chipCtx.statuses.find((text) => typeof text === "string" && text.includes("agy(work)")),
				"work quota status chip",
			);
			assert.equal(chip, "agy(work) · gemini low 100% · 16% week");
			assert.ok(
				chipCtx.notices.some((notice) => notice.level === "warning" && /quota low/i.test(notice.message)),
				`low-quota alert was reported:\n${JSON.stringify(chipCtx.notices)}`,
			);

			const invocations = await readJsonLines(invocationLog);
			assert.deepEqual([...new Set(invocations.map((entry) => entry.key))].sort(), ["other", "work"], "no default ACP process started");
			assert.equal((await readJsonLines(spawnLog)).length, 1, "the default source used agy usage --json once");
			assert.ok((await readJsonLines(promptLog)).some((entry) => entry.key === "work" && entry.text === "/usage"));
		},
		{
			accounts: [
				{ id: "work", alias: "work", email: "work@example.com", weekly: 16, fiveHour: 100 },
				{ id: "other", alias: "other", email: "other@example.com", weekly: 64, fiveHour: 30 },
			],
		},
	);
});

test("a turn of an extra account reports that account's cached quota in the response headers", async () => {
	const work = { id: "work", alias: "work", email: "work@example.com", enabled: true, createdAt: 0 };
	await withHome(async () => {
		const runtime = new AgyRuntime({ account: work });
		try {
			await fetchQuota(quotaOptionsFor(runtime));
			let headers: Record<string, string> = {};
			const model = { id: "gemini-helium", provider: "agy-work", api: "agy-acp-work", input: ["text"], contextWindow: 200_000, maxTokens: 64_000 } as unknown as Model<Api>;
			const context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] } as unknown as TranscriptContext;
			const stream = makeStreamAgy(runtime)(model, context, { onResponse: (response) => void (headers = response.headers) });
			for await (const _event of stream) void _event;
			assert.equal(headers["x-antigravity-quota-weekly"], "87");
		} finally {
			await runtime.dispose();
		}
	}, { accounts: [{ ...work, weekly: 87 }] });
});

test("an extra account moved to another Google sign-in never shows the previous sign-in's cached quota", async () => {
	await withHome(async ({ bridge, ctx, promptLog }) => {
		await bridge.command("quota work", ctx);
		await bridge.command("doctor work", ctx);
		assert.match(ctx.notices.at(-1)!.message, /87%/, "the doctor reads the cached report of this sign-in");
		await bridge.command("email work other@example.com", ctx);
		await bridge.command("doctor work", ctx);
		assert.doesNotMatch(ctx.notices.at(-1)!.message, /87%/);
		assert.equal((await readJsonLines(promptLog)).length, 1, "the doctor never asks for quota");
	}, { accounts: [{ id: "work", alias: "work", email: "work@example.com", weekly: 87 }] });
});

test("generate_image: /agy-native images on|off persists beside google_search and is in completions and help", async () => {
	await withHome(async ({ bridge, ctx, home }) => {
		await bridge.command("images", ctx);
		assert.match(ctx.notices.at(-1)!.message, /generate_image is off.*\/agy-native images on enables it/);
		await bridge.command("images on", ctx);
		assert.deepEqual(ctx.notices.at(-1), { message: "pi-antigravity-native: generate_image on (each image spends Antigravity quota and a separate image limit)", level: "info" });
		assert.deepEqual(bridge.tools, ["generate_image"], "search stays off");
		assert.deepEqual(JSON.parse(await readFile(path.join(home, "image.json"), "utf8")), { enabled: true });
		await bridge.command("images maybe", ctx);
		assert.deepEqual(ctx.notices.at(-1), { message: "Usage: /agy-native images [on|off]", level: "warning" });
		await bridge.command("images off", ctx);
		assert.equal(ctx.notices.at(-1)!.message, "pi-antigravity-native: generate_image off");
		await bridge.command("help", ctx);
		assert.match(ctx.notices.at(-1)!.message, /images \[on\|off\]/);
		assert.deepEqual(bridge.complete("images o"), ["images on", "images off"]);
	});
});

test("quota all: prints the default and every enabled extra account and keeps one readable line per failed or unavailable account", async () => {
	await withHome(
		async ({ bridge, ctx, invocationLog, promptLog }) => {
			await bridge.command("quota all", ctx);
			const messages = ctx.notices.map((notice) => notice.message);
			const text = messages.join("\n");
			assert.equal(ctx.notices.some((notice) => /^Usage:/.test(notice.message)), false, "quota all is a real command");

			const defaultIndex = messages.findIndex(
				(message) => /^pi-antigravity-native quota · agy \(reported by agy usage --json\)/.test(message),
			);
			const workIndex = messages.findIndex(
				(message) =>
					/^pi-antigravity-native quota · agy-work \(reported by \/usage in the account's own agy\)/.test(message) &&
					message.includes("87% remaining"),
			);
			const brokenIndex = messages.findIndex((message) => message.includes("agy-broken") && /failed|model turn/i.test(message));
			const keyedIndex = messages.findIndex(
				(message) => message.includes("agy-keyed") && /no subscription quota/i.test(message),
			);
			assert.ok(defaultIndex >= 0, `default account report missing:\n${text}`);
			assert.ok(workIndex >= 0, `work account report missing:\n${text}`);
			assert.ok(brokenIndex >= 0, `broken account failure missing:\n${text}`);
			assert.ok(keyedIndex >= 0, `keyed account unavailability missing:\n${text}`);
			assert.ok(defaultIndex < workIndex && workIndex < brokenIndex && brokenIndex < keyedIndex, `report order:\n${text}`);

			assert.equal(messages[brokenIndex]!.split("\n").length, 1, "a failed account is one readable line");
			assert.equal(messages[keyedIndex]!.split("\n").length, 1, "an unavailable account is one readable line");
			assert.match(messages[keyedIndex]!, /API-key|api-key/);
			assert.equal(text.includes("paused"), false, "a disabled account is not listed");

			const invocations = await readJsonLines(invocationLog);
			const keys = [...new Set(invocations.map((entry) => entry.key))].sort();
			assert.deepEqual(keys, ["broken", "work"], "only enabled Google extra accounts started processes");
			const prompts = await readJsonLines(promptLog);
			assert.deepEqual(
				[...new Set(prompts.map((entry) => `${entry.key}:${entry.text}`))].sort(),
				["broken:/usage", "work:/usage"],
			);
		},
		{
			accounts: [
				{ id: "work", alias: "work", email: "work@example.com", weekly: 87 },
				{ id: "broken", alias: "broken", email: "broken@example.com", fake: { mode: "model_turn" } },
				{ id: "keyed", alias: "keyed", email: "keyed@example.com" },
				{ id: "paused", alias: "paused", email: "paused@example.com", enabled: false },
			],
			apiKeyAccounts: ["keyed"],
			defaultText: usageMarkdown(42),
		},
	);
});

test("an extra API-key account emits no usage source and reports no subscription quota, and a disabled account is skipped", async () => {
	await withHome(
		async ({ bridge, ctx, invocationLog, spawnLog }) => {
			const providers = [...new Set(bridge.sources.map((source) => source.provider))].sort();
			assert.deepEqual(providers, ["agy", "agy-idle"], "API-key and disabled accounts have no usage source");
			assert.ok(bridge.providers.some((provider) => provider === "agy-keyed"), "the API-key provider still exists");

			await bridge.command("quota keyed", ctx);
			const notice = ctx.notices.at(-1);
			assert.ok(notice);
			assert.equal(notice.level, "warning");
			assert.match(notice.message, /no subscription quota for agy-keyed/);
			assert.match(notice.message, /API-key/i);
			assert.deepEqual(await readJsonLines(invocationLog), []);
			assert.deepEqual(await readJsonLines(spawnLog), []);
		},
		{
			accounts: [
				{ id: "keyed", alias: "keyed", email: "keyed@example.com" },
				{ id: "idle", alias: "idle", email: "idle@example.com" },
				{ id: "paused", alias: "paused", email: "paused@example.com", enabled: false },
			],
			apiKeyAccounts: ["keyed"],
		},
	);
});

test("startup for an inactive model starts no agy process; only an explicit command, the active model or a host fetch does", async () => {
	await withHome(
		async ({ bridge, invocationLog, spawnLog, promptLog }) => {
			assert.deepEqual(await readJsonLines(invocationLog), [], "extension load started no account process");
			const inactive = makeContext({ model: { provider: "openai", id: "other-model" } });
			await bridge.fire("session_start", { type: "session_start" }, inactive);
			await sleep(150);
			assert.deepEqual(await readJsonLines(invocationLog), [], "session_start with an inactive model started no agy process");
			assert.deepEqual(await readJsonLines(spawnLog), [], "the default agy usage query was not run at startup");

			const cmdCtx = makeContext();
			await bridge.command("quota idle", cmdCtx);
			assert.equal(cmdCtx.notices.at(-1)?.level, "info");
			assert.match(cmdCtx.notices.at(-1)!.message, /agy-idle \(reported by \/usage in the account's own agy\)/);
			assert.match(cmdCtx.notices.at(-1)!.message, /55% remaining/);
			const invocations = await readJsonLines(invocationLog);
			assert.deepEqual([...new Set(invocations.map((entry) => entry.key))], ["idle"]);
			assert.deepEqual(await readJsonLines(spawnLog), [], "the explicit extra-account command did not run the default query");
			assert.ok((await readJsonLines(promptLog)).every((entry) => entry.key === "idle" && entry.text === "/usage"));

			const activeCtx = makeContext({ model: { provider: "agy-idle", id: "gemini-4-neon" } });
			await bridge.fire("model_select", { type: "model_select", model: { provider: "agy-idle", id: "gemini-4-neon" } }, activeCtx);
			const chip = await waitFor(
				() => activeCtx.statuses.find((text) => typeof text === "string" && text.includes("agy(idle)")),
				"active model quota chip",
			);
			assert.match(chip, /agy\(idle\) · gemini/);

			// The host's own fetch for the other enabled account starts only that account.
			const other = [...bridge.sources].reverse().find((source) => source.provider === "agy-other");
			assert.ok(other);
			const usage = await other.fetch(undefined, fetch, Date.now());
			assert.ok(usage);
			assert.ok(usage.limits.length > 0);
			const after = await readJsonLines(invocationLog);
			assert.ok(after.some((entry) => entry.key === "other"), "the host fetch started its own account");
		},
		{
			accounts: [
				{ id: "idle", alias: "idle", email: "idle@example.com", weekly: 55 },
				{ id: "other", alias: "other", email: "other@example.com", weekly: 35 },
			],
		},
	);
});
