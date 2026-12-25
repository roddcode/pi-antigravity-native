import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import agyBridgeExtension from "../src/index.ts";
import { apiKeyPathsFor, DEFAULT_ACCOUNT } from "../src/accounts.ts";
import { GENTLE_USAGE_SOURCE_EVENT, setCachedQuota, type GentleUsageSource } from "../src/quota.ts";

// The extension's own quota source, exercised through its real entry points (extension load, session_start, the
// /agy-native command handler) with a fake pi host and a fake `agy usage --json`. `agy` is the Node binary itself and
// a --require preload answers `usage --json` from QUOTA_FAKE_* instead of starting a real CLI: no live agy, no
// credentials, no network. Temp state lives outside the worktree and is removed in teardown.
const FAKE_AGY_PRELOAD = `
const { writeSync } = require("node:fs");
const mode = process.env.QUOTA_FAKE_MODE ?? "ok";
const payload = process.env.QUOTA_FAKE_PAYLOAD ?? "";
if (mode === "late") {
	const wait = Number(process.env.QUOTA_FAKE_DELAY_MS ?? 400);
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
}
try {
	writeSync(1, payload);
} catch {
	// The parent may already be gone; the exit status is all it needs.
}
process.exit(0);
`;

/** A valid `agy usage --json` payload with one Gemini window. */
function usagePayload(fraction = 0.42, window = "5h"): string {
	return JSON.stringify({
		conversation_id: "",
		status: "SUCCESS",
		num_turns: 0,
		usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 },
		command: {
			name: "usage",
			data: {
				groups: [{ name: "Gemini Models", buckets: [{ id: `g-${window}`, name: window, window, remaining_fraction: fraction }] }],
			},
		},
	});
}

/** A synthetic, obviously fake key: valid shape, never used against Google. */
const SYNTHETIC_KEY = "AIzaSyntheticQuotaSourceKey0000001";

const ENV_KEYS = ["PI_AGY_HOME", "PI_AGY_COMMAND", "NODE_OPTIONS", "PI_AGY_ACCOUNTS", "GENTLE_SHELL", "GENTLE_SHELL_VERSION", "PI_CODING_AGENT_DIR"] as const;

interface FakeUi {
	notify(message: string, level?: string): void;
	input?(title: string, placeholder?: string): Promise<string | undefined>;
	confirm?(title: string, message?: string): Promise<boolean>;
	setStatus?(key: string, value: string | undefined): void;
}

interface FakeContext {
	hasUI: boolean;
	mode: "rpc";
	model?: { provider?: string; id?: string };
	ui: FakeUi;
	/** Every `ui.notify` message, in order. */
	notices: string[];
	/** Every `ui.setStatus` value for the quota key, in order (undefined = chip cleared). */
	statuses: (string | undefined)[];
}

function makeContext(options: { key?: string; model?: { provider: string; id: string } } = {}): FakeContext {
	const notices: string[] = [];
	const statuses: (string | undefined)[] = [];
	const ctx: FakeContext = {
		hasUI: true,
		mode: "rpc",
		...(options.model ? { model: options.model } : {}),
		notices,
		statuses,
		ui: {
			notify: (message: string) => {
				notices.push(message);
			},
			input: async () => options.key,
			confirm: async () => true,
			setStatus: (key: string, value: string | undefined) => {
				if (key === "agy-quota") statuses.push(value);
			},
		},
	};
	return ctx;
}

interface Bridge {
	pi: ExtensionAPI;
	/** Provider ids pi received, in registration order (`agy` for the default account). */
	providers: string[];
	/** Every gentle-pi:usage-source/v1 descriptor the extension emitted, in order. */
	sources: GentleUsageSource[];
	command(args: string, ctx: FakeContext): Promise<void>;
	fire(event: string, payload: unknown, ctx: FakeContext): Promise<void>;
}

function makeBridge(): Bridge {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const providers: string[] = [];
	const sources: GentleUsageSource[] = [];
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
		registerCommand: (_name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(_name, options.handler);
		},
		registerProvider: (provider: { id?: string }) => {
			providers.push(String(provider.id));
		},
		unregisterProvider: () => undefined,
	} as unknown as ExtensionAPI;
	return {
		pi,
		providers,
		sources,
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

/** Runs the real extension against a temp bridge home and a fake free quota subcommand. */
async function withBridge(
	run: (bridge: Bridge) => Promise<void>,
	options: { apiKey?: boolean } = {},
): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-quota-source-"));
	const preload = path.join(home, "fake-agy.cjs");
	await writeFile(preload, FAKE_AGY_PRELOAD, "utf8");
	const saved = new Map<string, string | undefined>(ENV_KEYS.map((name) => [name, process.env[name]]));
	process.env.PI_AGY_HOME = home;
	process.env.PI_AGY_COMMAND = process.execPath;
	process.env.NODE_OPTIONS = `--require ${preload}`;
	process.env.QUOTA_FAKE_MODE = "ok";
	process.env.QUOTA_FAKE_PAYLOAD = usagePayload();
	for (const name of ["PI_AGY_ACCOUNTS", "GENTLE_SHELL", "GENTLE_SHELL_VERSION", "PI_CODING_AGENT_DIR"] as const) delete process.env[name];
	setCachedQuota(undefined, { command: process.execPath });
	setCachedQuota(undefined, { command: process.execPath, authMode: "api-key" });
	const bridge = makeBridge();
	try {
		if (options.apiKey) await writeFile(apiKeyPathsFor(home, DEFAULT_ACCOUNT).apiKeyFile, `${SYNTHETIC_KEY}\n`, "utf8");
		await agyBridgeExtension(bridge.pi);
		await run(bridge);
	} finally {
		// Mirror pi's lifecycle: the extension runtime is replaced after session_shutdown.
		await bridge.fire("session_shutdown", { type: "session_shutdown" }, makeContext()).catch(() => undefined);
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		for (const name of ["QUOTA_FAKE_MODE", "QUOTA_FAKE_PAYLOAD", "QUOTA_FAKE_DELAY_MS"] as const) delete process.env[name];
		setCachedQuota(undefined, { command: process.execPath });
		setCachedQuota(undefined, { command: process.execPath, authMode: "api-key" });
		await rm(home, { recursive: true, force: true });
	}
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("startup: a persisted API-key default emits no subscription-quota source (hydrate before registering)", async () => {
	await withBridge(
		async (bridge) => {
			// The default provider is still registered for pi; only the quota source needs the hydrated sign-in mode.
			assert.ok(bridge.providers.length >= 1);
			assert.deepEqual([...new Set(bridge.providers)], ["agy"]);
			assert.deepEqual(
				bridge.sources.map((source) => source.provider),
				[],
			);
		},
		{ apiKey: true },
	);
});

test("startup: a Google default emits one usage source after hydration and it answers with that account's report", async () => {
	await withBridge(async (bridge) => {
		const source = bridge.sources.at(-1);
		assert.ok(source, "a usage source was emitted");
		const usage = await source.fetch(undefined, fetch, Date.now());
		assert.ok(usage, "the source answers through the free usage subcommand");
		assert.equal(usage.provider, "agy");
		assert.equal(usage.limits[0]!.name, "gemini");
		assert.equal(usage.limits[0]!.windows[0]!.usedPercent, 58);
		// One registration per provider, from hydrated state: no pre-hydration descriptor is left behind.
		assert.equal(bridge.sources.length, 1);
	});
});

test("session_start: a sign-in mode persisted since load retires the source emitted at load", async () => {
	await withBridge(async (bridge) => {
		const before = bridge.sources.at(-1);
		assert.ok(before);
		assert.ok(await before.fetch(undefined, fetch, Date.now()), "the Google source answers before the change");
		// Persisted configuration changes under the running extension, exactly like a previous API-key session.
		const keyFile = apiKeyPathsFor(process.env.PI_AGY_HOME!, DEFAULT_ACCOUNT).apiKeyFile;
		await writeFile(keyFile, `${SYNTHETIC_KEY}\n`, "utf8");
		const ctx = makeContext({ model: { provider: "agy", id: "gemini-4-neon" } });
		await bridge.fire("session_start", { type: "session_start" }, ctx);
		assert.equal(await before.fetch(undefined, fetch, Date.now()), undefined);
		assert.equal(ctx.statuses.some((text) => text?.includes("gemini")), false);
	});
});

test("Google → API key: the command retires the source and publishes nothing for the new identity", async () => {
	await withBridge(async (bridge) => {
		const google = bridge.sources.at(-1);
		assert.ok(google);
		assert.ok(await google.fetch(undefined, fetch, Date.now()));
		const emitted = bridge.sources.length;
		await bridge.command("apikey agy", makeContext({ key: SYNTHETIC_KEY }));
		// No descriptor may describe the API-key identity, and the Google one must not answer for it.
		assert.equal(bridge.sources.length, emitted, "no source is emitted for an API-key identity");
		assert.equal(await google.fetch(undefined, fetch, Date.now()), undefined);
	});
});

test("Google → API key → Google: a superseded descriptor stays dead, the fresh one answers", async () => {
	await withBridge(async (bridge) => {
		const first = bridge.sources.at(-1);
		assert.ok(first);
		assert.ok(await first.fetch(undefined, fetch, Date.now()));
		await bridge.command("apikey agy", makeContext({ key: SYNTHETIC_KEY }));
		assert.equal(await first.fetch(undefined, fetch, Date.now()), undefined);
		// The documented reverse path (same action as the menu's “Use agy login”): back to the Google login.
		await bridge.command("use-agy-login agy", makeContext());
		const fresh = bridge.sources.at(-1);
		assert.ok(fresh);
		assert.notEqual(fresh, first, "the transition emits its own descriptor");
		assert.equal((await fresh.fetch(undefined, fetch, Date.now()))?.limits[0]!.windows[0]!.usedPercent, 58);
		// ABA: the first Google descriptor is not current again just because the mode returned to Google.
		assert.equal(await first.fetch(undefined, fetch, Date.now()), undefined);
	});
});

test("doctor: reports live usage-source registration health and retires it across sign-in switches", async () => {
	await withBridge(async (bridge) => {
		const usageLines = async (): Promise<string[]> => {
			const ctx = makeContext({ model: { provider: "agy", id: "gemini-4-neon" } });
			await bridge.command("doctor agy", ctx);
			const report = ctx.notices.at(-1) ?? "";
			return report.split(/\r?\n/).filter((line) => line.startsWith("usage-source:"));
		};
		assert.deepEqual(await usageLines(), ["usage-source: registered for agy (hydrated)"]);
		await bridge.command("apikey agy", makeContext({ key: SYNTHETIC_KEY }));
		assert.deepEqual(await usageLines(), ["usage-source: none registered (hydrated; quota unaddressable)"]);
		await bridge.command("use-agy-login agy", makeContext());
		assert.deepEqual(await usageLines(), ["usage-source: registered for agy (hydrated)"]);
	});
});

test("a source query in flight during a sign-in change is dropped instead of published", async () => {
	await withBridge(async (bridge) => {
		const source = bridge.sources.at(-1);
		assert.ok(source);
		process.env.QUOTA_FAKE_MODE = "late";
		process.env.QUOTA_FAKE_PAYLOAD = usagePayload(0.42);
		const pending = source.fetch(undefined, fetch, Date.now());
		await sleep(100); // the Google query is spawned and answers ~300 ms from now
		await bridge.command("apikey agy", makeContext({ key: SYNTHETIC_KEY }));
		assert.equal(await pending, undefined, "the Google answer belongs to the identity that asked for it");
	});
});

test("a quota query in flight during a sign-in change never paints the new identity with the old answer", async () => {
	await withBridge(async (bridge) => {
		process.env.QUOTA_FAKE_MODE = "late";
		process.env.QUOTA_FAKE_PAYLOAD = usagePayload(0.42);
		const ctx = makeContext({ model: { provider: "agy", id: "gemini-4-neon" } });
		const started = bridge.fire("session_start", { type: "session_start" }, ctx);
		await sleep(100); // the Google query is spawned and answers ~300 ms from now
		await bridge.command("apikey agy", makeContext({ key: SYNTHETIC_KEY }));
		await started;
		await sleep(500); // let the late Google answer arrive
		assert.equal(ctx.statuses.some((text) => text?.includes("gemini")), false);
		assert.equal(ctx.statuses.at(-1), undefined, "the chip is cleared for the API-key identity, not overwritten");
	});
});
