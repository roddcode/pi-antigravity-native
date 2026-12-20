import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Message, Model, RefreshModelsContext, TranscriptContext } from "@earendil-works/pi-ai";
import { AgyRuntime } from "../src/runtime.ts";
import { makeStreamAgy } from "../src/stream.ts";
import { createAgyProvider, STORED_CATALOG_FRESH_MS } from "../src/provider.ts";
import { writeApiKey } from "../src/accounts.ts";
import {
	createGentleUsageSource,
	fetchQuota,
	GENTLE_USAGE_SOURCE_SCHEMA,
	parseQuotaJson,
	setCachedQuota,
	type GentleProviderUsage,
	type GentleUsageSource,
	type QuotaSpawn,
} from "../src/quota.ts";

// Conformance for the contracts the *host* consumes, as opposite to the bridge's own unit rules (which live beside the
// code they test): the usage-source descriptor gentle-pi discovers on `pi.events`, the Pi stream event sequence its
// renderer draws, the provider identity Pi registers before any handshake, and how the usage chip degrades when agy's
// `usage --json` payload changes shape. Everything here is simulated: a fake ACP peer and a fake free `agy usage`
// subcommand. No live `agy`, no credentials, no network, and no token spend.
//
// The foreign-route refusal half of the identity contract is already pinned by tests/acp-integration.test.ts (foreign
// provider/api/account, stale alias, missing api, refusal before an aborted signal); it is not repeated here.

const FAKE_ACP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers", "fake-acp.mjs");
/** The model shape a host receives from ACP discovery; the bridge ships no static catalog. */
const MODEL: Model<string> = {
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
};
const ctx = (messages: Message[]): TranscriptContext => ({ messages } as unknown as TranscriptContext);

/** A valid `agy usage --json` answer with one Gemini window per entry, in the order given. */
function usagePayload(buckets: { window: string; fraction: number | string }[]): string {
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
						buckets: buckets.map((bucket, index) => ({
							id: `gemini-${bucket.window}-${index}`,
							name: bucket.window,
							window: bucket.window,
							remaining_fraction: bucket.fraction,
							reset_time: "2026-12-12T23:29:22Z",
						})),
					},
				],
			},
		},
	});
}

// ---------------------------------------------------------------------------
// gentle-pi's own usage-source contract, restated from the host
// ---------------------------------------------------------------------------

/** What gentle-pi 5.1.0 accepts on `gentle-pi:usage-source/v1` (its `lib/shell-usage.ts` `parseUsageSource` and
 *  `docs/gentle-shell.md`, "Extensions can register a usage source for their own provider"): the exact schema string, a
 *  provider id matching `^[A-Za-z0-9][A-Za-z0-9._-]*$`, a `fetch` function and an optional string `pendingNote`.
 *  Anything else is ignored by the host, which shows up as a usage chip that never appears. */
const HOST_PROVIDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function hostAcceptsSource(value: unknown): GentleUsageSource | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	if (raw.schema !== GENTLE_USAGE_SOURCE_SCHEMA) return undefined;
	if (typeof raw.provider !== "string" || !HOST_PROVIDER_PATTERN.test(raw.provider)) return undefined;
	if (typeof raw.fetch !== "function") return undefined;
	if (raw.pendingNote !== undefined && typeof raw.pendingNote !== "string") return undefined;
	return value as GentleUsageSource;
}

const windowKeys = ["label", "resetAt", "usedPercent", "windowSeconds"];

/** Assert the answer carries exactly the fields `ProviderUsage` types in gentle-pi, and every value its renderer reads
 *  is inside the domain it draws. A missing or extra field is a jarring chip, not a style choice. */
function assertHostUsageShape(usage: GentleProviderUsage | undefined): asserts usage is GentleProviderUsage {
	assert.ok(usage, "the source answers an object (not undefined) for a healthy payload");
	assert.deepEqual(Object.keys(usage).sort(), ["fetchedAt", "limits", "plan", "provider"]);
	assert.equal(typeof usage.provider, "string");
	assert.equal(typeof usage.plan, "string");
	assert.ok(Number.isFinite(usage.fetchedAt));
	for (const limit of usage.limits) {
		assert.deepEqual(Object.keys(limit).sort(), ["limitReached", "name", "windows"]);
		assert.equal(typeof limit.name, "string");
		assert.equal(typeof limit.limitReached, "boolean");
		for (const window of limit.windows) {
			assert.deepEqual(Object.keys(window).sort(), windowKeys);
			assert.equal(typeof window.label, "string");
			assert.ok(Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100);
			assert.ok(Number.isInteger(window.windowSeconds) && window.windowSeconds > 0);
			assert.ok(window.resetAt === null || Number.isFinite(window.resetAt));
		}
	}
}

// ---------------------------------------------------------------------------
// Fixtures: a fake free `agy usage --json`, and a fake ACP peer
// ---------------------------------------------------------------------------

/** The free subcommand's stand-in: prints the payload the query handed it and exits 0, like `agy usage --json`. */
const FAKE_USAGE = `
const payload = process.env.QUOTA_FAKE_PAYLOAD ?? "";
try {
	process.stdout.write(payload);
} catch {
	// The parent may already be gone; the exit status is all it needs.
}
`;

interface FakeUsage {
	command: string;
	spawn: QuotaSpawn;
	/** Every spawn this query made, in call order. */
	spawns: number;
}

/** Runs `run` against the fake subcommand. Temp state lives outside the worktree and is removed in teardown. */
async function withFakeUsage(run: (fake: FakeUsage) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(path.join(os.tmpdir(), "agy-gentle-conformance-"));
	const script = path.join(dir, "fake-agy-usage.mjs");
	await writeFile(script, FAKE_USAGE, "utf8");
	const fake: FakeUsage = {
		command: process.execPath,
		spawns: 0,
		spawn: (exe, args, options) => {
			fake.spawns += 1;
			return spawn(process.execPath, [script, ...args], options);
		},
	};
	try {
		await run(fake);
	} finally {
		// The quota cache is process-wide and keyed by command: leave nothing behind for the next test.
		setCachedQuota(undefined, { command: fake.command });
		await rm(dir, { recursive: true, force: true });
	}
}

/** A bridge home outside the worktree, created for one test and removed afterwards. */
async function withTempHome<T>(run: (home: string) => Promise<T>): Promise<T> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-gentle-conformance-"));
	try {
		return await run(home);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

async function withFakeAcp(run: (runtime: AgyRuntime) => Promise<void>): Promise<void> {
	await withTempHome(async (home) => {
		const runtime = new AgyRuntime({
			env: { PI_AGY_COMMAND: process.execPath, PI_AGY_HOME: home, PI_AGY_RESUME: "0" },
			pool: { buildArgs: () => [FAKE_ACP] },
		});
		try {
			await run(runtime);
		} finally {
			await runtime.dispose();
		}
	});
}

// ---------------------------------------------------------------------------
// gentle-pi:usage-source/v1
// ---------------------------------------------------------------------------

test("usage source: the descriptor is one gentle-pi accepts and its answer carries exactly the fields the host types", async () => {
	const report = parseQuotaJson(usagePayload([{ window: "5h", fraction: 0.42 }, { window: "weekly", fraction: 0.12 }]), 1_700_000_000_000);
	// Built the way the extension builds it for an extra account: a provider id with a dash is still a legal host id.
	const source = createGentleUsageSource({
		provider: "agy-work",
		loadReport: async () => report,
		getActiveModelId: () => "gemini-4-neon",
	});
	const accepted = hostAcceptsSource(source);
	assert.ok(accepted, "gentle-pi accepts this payload and would register the source");
	assert.equal(accepted.provider, "agy-work");
	assert.equal(typeof accepted.pendingNote, "string", "the host draws pendingNote until the first answer");

	const usage = await accepted.fetch(undefined, fetch, 1_700_000_000_500);
	assertHostUsageShape(usage);
	assert.equal(usage.provider, "agy-work");
	assert.equal(usage.limits.length, 1, "one limit per quota group the active model belongs to");
	assert.deepEqual(usage.limits[0]!.windows.map((window) => window.label), ["5h", "week"], "5h first, then the weekly window");
	assert.equal(usage.limits[0]!.windows[0]!.usedPercent, 58);
	assert.equal(usage.limits[0]!.windows[0]!.windowSeconds, 18_000);
	assert.equal(usage.limits[0]!.windows[1]!.windowSeconds, 604_800);
	assert.equal(usage.fetchedAt, 1_700_000_000_000, "the answer keeps the report's own timestamp");
});

test("usage source: every fetch re-reads agy, so a refresh shows the new snapshot instead of replaying the first one", async () => {
	await withFakeUsage(async (fake) => {
		let payload = usagePayload([{ window: "5h", fraction: 0.42 }]);
		const source = createGentleUsageSource({
			provider: "agy",
			loadReport: () => fetchQuota({ command: fake.command, env: { QUOTA_FAKE_PAYLOAD: payload }, spawn: fake.spawn }),
			getActiveModelId: () => "gemini-4-neon",
		});

		const first = await source.fetch(undefined, fetch, 1);
		assertHostUsageShape(first);
		assert.equal(first.limits[0]!.windows[0]!.usedPercent, 58);

		// agy now reports 0.9 remaining. The chip must follow agy, not the bridge's 120 s display cache.
		payload = usagePayload([{ window: "5h", fraction: 0.9 }]);
		const second = await source.fetch(undefined, fetch, 2);
		assertHostUsageShape(second);
		assert.equal(second.limits[0]!.windows[0]!.usedPercent, 10);
		assert.equal(fake.spawns, 2, "the refresh asked agy again instead of answering from the previous result");
	});
});

test("usage source: malformed or out-of-domain quota JSON answers no numbers instead of fabricated ones", async () => {
	await withFakeUsage(async (fake) => {
		let payload = usagePayload([{ window: "5h", fraction: 0.42 }]);
		const source = createGentleUsageSource({
			provider: "agy",
			loadReport: () => fetchQuota({ command: fake.command, env: { QUOTA_FAKE_PAYLOAD: payload }, spawn: fake.spawn }),
			getActiveModelId: () => "gemini-4-neon",
		});
		assert.equal((await source.fetch(undefined, fetch, 1))?.limits[0]!.windows[0]!.usedPercent, 58);

		// agy changed its output shape: not JSON at all. The host must get "nothing to show", never a throw and never a
		// number the bridge made up from the previous answer.
		payload = "Antigravity CLI 1.5.28\nupdating usage payload...\n";
		assert.equal(await source.fetch(undefined, fetch, 2), undefined);

		// Same payload contract, values outside [0, 1]: 1.5 must not become 100% used and -0.2 must not become 0%.
		payload = usagePayload([{ window: "5h", fraction: 1.5 }, { window: "weekly", fraction: -0.2 }]);
		assert.equal(await source.fetch(undefined, fetch, 3), undefined);

		// A payload that is still valid recovers: the degradation is per answer, not a latch.
		payload = usagePayload([{ window: "5h", fraction: 0.7 }]);
		const recovered = await source.fetch(undefined, fetch, 4);
		assertHostUsageShape(recovered);
		assert.equal(recovered.limits[0]!.windows[0]!.usedPercent, 30);
	});
});

// ---------------------------------------------------------------------------
// The Pi stream event sequence
// ---------------------------------------------------------------------------

test("streaming: the event sequence Pi and Gentle render is ordered, paired, and carries this provider's identity", async () => {
	await withFakeAcp(async (runtime) => {
		const stream = makeStreamAgy(runtime)(
			MODEL,
			ctx([{ role: "user", content: "[SCENARIO:THINK] conformance", timestamp: Date.now() }]),
			{ sessionId: "sess-conformance-stream" },
		);
		const events = [];
		for await (const event of stream) events.push(event);

		assert.deepEqual(events.map((event) => event.type), [
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_end",
			"done",
		]);
		const [start, thinkingStart, thinkingDelta, thinkingEnd, textStart, textDelta, textEnd, done] = events;
		assert.equal(start!.type, "start");
		assert.equal(done!.type, "done");
		assert.equal(events.some((event) => event.type === "error"), false);

		// Block indices are what the renderer appends into: thinking first, the visible answer second, never shared.
		assert.equal(thinkingStart.type === "thinking_start" && thinkingStart.contentIndex, 0);
		assert.equal(thinkingEnd.type === "thinking_end" && thinkingEnd.contentIndex, 0);
		assert.equal(textStart.type === "text_start" && textStart.contentIndex, 1);
		assert.equal(textEnd.type === "text_end" && textEnd.contentIndex, 1);
		// Each delta stream concatenates to exactly the block its `*_end` closes.
		assert.equal(thinkingDelta.type === "thinking_delta" && thinkingDelta.delta, "Analyzing request.");
		assert.equal(thinkingEnd.type === "thinking_end" && thinkingEnd.content, "Analyzing request.");
		// The visible text names the ACP session agy served; the delta and the closed block are the same text, not a
		// re-render, so a host that streams deltas and a host that reads the final block agree.
		assert.match(textDelta.type === "text_delta" ? textDelta.delta : "", /^Session \S+ ok\.$/);
		assert.equal(textEnd.type === "text_end" && textEnd.content, textDelta.type === "text_delta" ? textDelta.delta : "");

		// Every partial carries the identity Pi routed, so a renderer never sees another provider mid-stream.
		for (const event of events) {
			const partial = "partial" in event ? event.partial : undefined;
			if (!partial) continue;
			assert.equal(partial.provider, "agy");
			assert.equal(partial.api, "agy-acp");
			assert.equal(partial.model, MODEL.id);
		}

		assert.equal(done.type === "done" && done.reason, "stop");
		if (done.type !== "done") return;
		assert.equal(done.message.stopReason, "stop");
		assert.equal(done.message.errorMessage, undefined);
		assert.equal(done.message.provider, "agy");
		assert.equal(done.message.api, "agy-acp");
		assert.deepEqual(
			done.message.content.map((block) => block.type),
			["thinking", "text"],
			"the assistant message keeps the reasoning block and the visible answer",
		);
		// agy's own usage for the turn reaches Pi instead of a guess.
		assert.equal(done.message.usage.input, 120);
		assert.equal(done.message.usage.output, 15);
		assert.equal(done.message.usage.reasoning, 10);
		assert.equal(done.message.usage.cacheRead, 80);
	});
});

// ---------------------------------------------------------------------------
// Provider identity before and after discovery
// ---------------------------------------------------------------------------

/** The two base models the fake ACP peer reports in `session/new`. */
const DISCOVERED_IDS = ["gemini-4-neon", "claude-opus-5-5"];

async function refreshProvider(
	provider: ReturnType<typeof createAgyProvider>,
	overrides: Partial<RefreshModelsContext> = {},
): Promise<void> {
	assert.ok(provider.refreshModels, "the provider refreshes its catalog from discovery");
	const context: RefreshModelsContext = {
		allowNetwork: true,
		signal: new AbortController().signal,
		publish: async (publication) => {
			publication.update?.();
			return true;
		},
		...overrides,
	};
	await provider.refreshModels(context);
}

test("provider: no models before discovery, then exactly the models the ACP handshake reports", async () => {
	await withTempHome(async (home) => {
		const env = { PI_AGY_COMMAND: process.execPath, PI_AGY_HOME: home, PI_AGY_RESUME: "0" };
		const runtime = new AgyRuntime({ env, pool: { buildArgs: () => [FAKE_ACP] } });
		const provider = createAgyProvider(runtime);
		try {
			// Before `agy` reports anything, no model is invented for this provider.
			assert.deepEqual((await provider.getModels()).map((model) => model.id), []);
			assert.equal(provider.id, "agy");
			// The sign-in surface is this provider's own: a subscription login, not a billed key.
			const oauth = provider.auth.oauth;
			assert.ok(oauth, "the provider advertises its sign-in surface");
			assert.equal(oauth.isSubscription, true);
			assert.match(oauth.name ?? "", /Antigravity subscription/);

			await refreshProvider(provider);
			const models = (await provider.getModels()) as Model<string>[];
			assert.deepEqual(models.map((model) => model.id), DISCOVERED_IDS);
			for (const model of models) {
				assert.equal(model.provider, "agy");
				assert.equal(model.api, "agy-acp");
			}
		} finally {
			await runtime.dispose();
		}

		// An extra account gets its own provider and api ids, and no model of it may claim the default account's.
		// It signs in with its own stored key so the fake ACP peer needs no account log identity line.
		await writeApiKey(path.join(home, "accounts", "work", "api-key"), "test-key-0123456789abcdef");
		const work = new AgyRuntime({
			env,
			pool: { buildArgs: () => [FAKE_ACP] },
			account: { id: "work", alias: "work", enabled: true, createdAt: 0, auth: "api-key" },
		});
		const workProvider = createAgyProvider(work);
		try {
			assert.equal(workProvider.id, "agy-work");
			assert.deepEqual((await workProvider.getModels()).map((model) => model.id), []);
			await refreshProvider(workProvider);
			const models = (await workProvider.getModels()) as Model<string>[];
			assert.deepEqual(models.map((model) => model.id), DISCOVERED_IDS);
			for (const model of models) {
				assert.equal(model.provider, "agy-work");
				assert.equal(model.api, "agy-acp-work");
				assert.match(model.name, / · work$/, "the model name names its account");
			}
		} finally {
			await work.dispose();
		}

		// API-key mode says so on the sign-in surface instead of advertising a subscription it does not have.
		const apiKey = new AgyRuntime({ env, pool: { buildArgs: () => [FAKE_ACP] }, defaultAuth: "api-key" });
		const apiKeyProvider = createAgyProvider(apiKey);
		try {
			assert.deepEqual((await apiKeyProvider.getModels()).map((model) => model.id), []);
			const oauth = apiKeyProvider.auth.oauth;
			assert.ok(oauth, "the provider advertises its sign-in surface");
			assert.equal(oauth.isSubscription, false);
			assert.match(oauth.name ?? "", /Gemini API key \(billed per token\)/);
		} finally {
			await apiKey.dispose();
		}
	});
});

test("provider: stored catalog restores while fresh, refreshes when stale, and empty discovery stays empty", async () => {
	let discovers = 0;
	const runtime = {
		account: undefined,
		providerIds: { provider: "agy", api: "agy-acp" },
		authMode: "google",
		trace: () => undefined,
		observedWindows: new Map<string, number>(),
		pool: {
			cachedDiscovery: undefined,
			discover: async () => {
				discovers += 1;
				return { configOptions: [], models: { availableModels: [] } };
			},
		},
	} as unknown as AgyRuntime;
	const provider = createAgyProvider(runtime);
	assert.deepEqual(provider.getModels(), []);

	const storedModel: Model<string> = { ...MODEL, name: "Stored Neon" };
	await refreshProvider(provider, { stored: { models: [storedModel], checkedAt: Date.now() } });
	assert.equal(discovers, 0, "a fresh stored catalog is restored without a network phase");
	assert.deepEqual(provider.getModels().map((model) => model.id), [MODEL.id]);
	assert.equal(provider.getModels()[0]!.name, "Stored Neon");
	assert.deepEqual(provider.filterModels?.([MODEL], undefined)?.map((model) => model.id), [MODEL.id]);

	await refreshProvider(provider, {
		stored: { models: [storedModel], checkedAt: Date.now() - STORED_CATALOG_FRESH_MS - 1 },
	});
	assert.equal(discovers, 1, "a stale stored catalog triggers the network phase");
	assert.deepEqual(provider.getModels(), []);
	assert.deepEqual(provider.filterModels?.([MODEL], undefined), []);
});

test("provider: a catalog change replaces models without resurrecting removed ones", async () => {
	let catalog = "future-a";
	const discoveryFor = (id: string) => ({
		configOptions: [
			{ id: "model", name: "Model", type: "select", currentValue: id, options: [{ value: id, name: id }] },
		],
		models: { currentModelId: id, availableModels: [{ modelId: id, name: id }] },
	});
	const runtime = {
		account: undefined,
		providerIds: { provider: "agy", api: "agy-acp" },
		authMode: "google",
		trace: () => undefined,
		observedWindows: new Map<string, number>(),
		pool: {
			cachedDiscovery: undefined,
			discover: async () => discoveryFor(catalog),
		},
	} as unknown as AgyRuntime;
	const provider = createAgyProvider(runtime);
	await refreshProvider(provider);
	assert.deepEqual(provider.getModels().map((model) => model.id), ["future-a"]);
	assert.deepEqual(
		provider.filterModels?.([{ ...MODEL, id: "future-a" }, { ...MODEL, id: "future-b" }], undefined)?.map((model) => model.id),
		["future-a"],
	);

	catalog = "future-b";
	await refreshProvider(provider, { force: true });
	assert.deepEqual(provider.getModels().map((model) => model.id), ["future-b"]);
	assert.deepEqual(provider.filterModels?.([{ ...MODEL, id: "future-a" }], undefined), []);
	assert.deepEqual(
		provider.filterModels?.([{ ...MODEL, id: "future-a" }, { ...MODEL, id: "future-b" }], undefined)?.map((model) => model.id),
		["future-b"],
	);

	// A stale stored snapshot from before the refresh must not win over forced discovery.
	await refreshProvider(provider, {
		force: true,
		stored: { models: [{ ...MODEL, id: "future-a" }], checkedAt: Date.now() - STORED_CATALOG_FRESH_MS - 1 },
	});
	assert.deepEqual(provider.getModels().map((model) => model.id), ["future-b"]);
});
