import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	DISCOVERY_CACHE_FRESH_MS,
	acquireDiscoveryLock,
	clearCachedDiscovery,
	discoveryCacheFile,
	discoveryLockFile,
	readCachedDiscovery,
	readCachedDiscoverySync,
	withDiscoveryLock,
	writeCachedDiscovery,
	type DiscoveryCacheKey,
} from "../src/discovery-cache.ts";
import { AccountManager } from "../src/account-manager.ts";
import { createAgyProvider } from "../src/provider.ts";
import { AgyRuntime } from "../src/runtime.ts";
import { describeModels } from "../src/model-catalog.ts";
import type { Discovery, PoolOptions } from "../src/session-pool.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const FAKE_ACP = path.resolve(HERE, "helpers", "fake-acp.mjs");

interface Bench {
	home: string;
	eventLog: string;
	invocationLog: string;
}

async function withBench(run: (bench: Bench) => Promise<void>): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-discovery-cache-"));
	const bench: Bench = {
		home,
		eventLog: path.join(home, "events.jsonl"),
		invocationLog: path.join(home, "invocations.jsonl"),
	};
	try {
		await run(bench);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

function runtimeEnv(bench: Bench, overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
	return {
		PI_AGY_COMMAND: process.execPath,
		PI_AGY_HOME: bench.home,
		PI_AGY_RESUME: "0",
		PI_AGY_FOLLOW_DIR: "off",
		...overrides,
	};
}

function runtimeOptions(bench: Bench, overrides: Record<string, string | undefined> = {}) {
	const env = runtimeEnv(bench, overrides);
	const pool: Partial<Pick<PoolOptions, "buildArgs" | "env" | "validate">> = {
		buildArgs: () => [FAKE_ACP],
		env: {
			...process.env,
			...env,
			FAKE_ACP_EVENT_LOG: bench.eventLog,
			FAKE_ACP_INVOCATION_LOG: bench.invocationLog,
		},
	};
	return { env, pool };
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

async function countEvents(file: string, event: string): Promise<number> {
	return (await readJsonLines(file)).filter((entry) => entry.event === event).length;
}

async function countInvocations(file: string): Promise<number> {
	return (await readJsonLines(file)).length;
}

function fixtureDiscovery(modelId = "acme-discovery-model"): Discovery {
	return {
		init: { protocolVersion: 1, agentInfo: { name: "fake-acp", version: "1.0.0" } },
		configOptions: [
			{
				id: "model",
				name: "Model",
				type: "select",
				currentValue: modelId,
				options: [{ value: modelId, name: "Acme Discovery Model" }],
			},
			{
				id: "thought_level",
				name: "Thinking",
				type: "select",
				currentValue: "low",
				options: [{ value: "low", name: "Low" }],
			},
		],
		models: { currentModelId: `${modelId}-low`, availableModels: [{ modelId: `${modelId}-low`, name: "Acme Discovery Model (Low)" }] },
		meta: { antigravity: { tier: { name: "Test Tier" } } },
		at: 1_700_000_000_000,
	};
}

const defaultKey = (command: string): DiscoveryCacheKey => ({ accountId: "default", authMode: "google", command });

test("discovery cache: round-trips atomically, validates identity and TTL, tolerates corruption, and clears", async () => {
	await withBench(async ({ home }) => {
		const key = defaultKey(process.execPath);
		const discovery = fixtureDiscovery();
		await writeCachedDiscovery(home, key, discovery);

		const file = discoveryCacheFile(home, key.accountId);
		assert.equal(existsSync(file), true);
		const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
		assert.equal(raw.version, 1);
		assert.equal(raw.accountId, key.accountId);
		assert.equal(raw.authMode, key.authMode);
		assert.equal(raw.command, key.command);
		assert.equal(typeof raw.updatedAt, "number");
		assert.deepEqual(raw.discovery, discovery);
		assert.deepEqual(await readdir(path.dirname(file)).then((names) => names.filter((name) => name.endsWith(".tmp"))), []);
		assert.deepEqual(readCachedDiscoverySync(home, key), discovery);
		assert.deepEqual(await readCachedDiscovery(home, key), discovery);

		const replacement = { ...fixtureDiscovery("acme-replacement-model"), at: discovery.at + 1 };
		await writeCachedDiscovery(home, key, replacement);
		assert.deepEqual(readCachedDiscoverySync(home, key), replacement);

		assert.equal(readCachedDiscoverySync(home, { ...key, authMode: "api-key" }), undefined);
		assert.equal(await readCachedDiscovery(home, { ...key, authMode: "api-key" }), undefined);
		assert.equal(readCachedDiscoverySync(home, { ...key, command: `${key.command}-other` }), undefined);
		assert.equal(readCachedDiscoverySync(home, { ...key, accountId: "work" }), undefined);

		const freshRaw = JSON.parse(await readFile(file, "utf8")) as { updatedAt: number };
		assert.ok(readCachedDiscoverySync(home, key, { now: freshRaw.updatedAt + DISCOVERY_CACHE_FRESH_MS - 1 }));
		assert.equal(readCachedDiscoverySync(home, key, { now: freshRaw.updatedAt + DISCOVERY_CACHE_FRESH_MS }), undefined);

		await writeFile(file, JSON.stringify({ ...freshRaw, updatedAt: Date.now() - DISCOVERY_CACHE_FRESH_MS - 1_000 }), "utf8");
		assert.equal(readCachedDiscoverySync(home, key), undefined);
		assert.equal(await readCachedDiscovery(home, key), undefined);

		for (const corrupt of [
			"{not json",
			"[]",
			"null",
			JSON.stringify({ version: 1 }),
			JSON.stringify({ ...freshRaw, version: 2 }),
			JSON.stringify({ ...freshRaw, discovery: { configOptions: "not-an-array", at: 1 } }),
			JSON.stringify({ ...freshRaw, discovery: { configOptions: [], at: "not-a-number" } }),
		]) {
			await writeFile(file, corrupt, "utf8");
			assert.equal(readCachedDiscoverySync(home, key), undefined, corrupt);
			assert.equal(await readCachedDiscovery(home, key), undefined, corrupt);
		}

		await writeCachedDiscovery(home, key, discovery);
		await clearCachedDiscovery(home, key.accountId);
		assert.equal(existsSync(file), false);
		assert.equal(readCachedDiscoverySync(home, key), undefined);
		await clearCachedDiscovery(home, key.accountId);
	});
});

test("discovery cache: nested malformed discovery entries read as undefined instead of crashing provider registration", async () => {
	await withBench(async (bench) => {
		const { home } = bench;
		const key = defaultKey(process.execPath);
		const base = fixtureDiscovery();
		await writeCachedDiscovery(home, key, base);
		const file = discoveryCacheFile(home, key.accountId);
		const entry = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
		const malformed: unknown[] = [
			{ ...base, configOptions: [null] },
			{ ...base, configOptions: [{ id: "model", options: [null] }] },
			{ ...base, configOptions: [{ id: "model", options: "not-an-array" }] },
			{ ...base, configOptions: [{ id: "model", options: { value: "x" } }] },
			{ ...base, configOptions: "not-an-array" },
			{ ...base, configOptions: [{ id: 42 }] },
			{ ...base, configOptions: [{ id: "model", name: 42 }] },
			{ ...base, configOptions: [{ id: "model", options: [{ value: 42 }] }] },
			{ ...base, configOptions: [{ id: "model", options: [{ name: 42 }] }] },
			{ ...base, models: { availableModels: [null] } },
			{ ...base, models: { availableModels: "not-an-array" } },
			{ ...base, models: { availableModels: [{ modelId: 42 }] } },
			{ ...base, models: { availableModels: [{ modelId: "model-low", name: 42 }] } },
			{ ...base, models: "not-an-object" },
		];
		for (const discovery of malformed) {
			await writeFile(file, JSON.stringify({ ...entry, updatedAt: Date.now(), discovery }), "utf8");
			assert.equal(readCachedDiscoverySync(home, key), undefined, JSON.stringify(discovery));
			assert.equal(await readCachedDiscovery(home, key), undefined, JSON.stringify(discovery));
		}

		// A malformed nested cache entry must not make createAgyProvider() throw.
		await writeFile(
			file,
			JSON.stringify({ ...entry, updatedAt: Date.now(), discovery: { ...base, configOptions: [null] } }),
			"utf8",
		);
		const runtime = new AgyRuntime(runtimeOptions(bench));
		try {
			const provider = createAgyProvider(runtime);
			assert.deepEqual(provider.getModels(), [], "a malformed cache hydrates no models");
		} finally {
			await runtime.dispose();
		}
	});
});

test("discovery cache: force bypasses and overwrites a fresh cache, and an expired cache refreshes from agy", async () => {
	await withBench(async (bench) => {
		const key = defaultKey(process.execPath);
		const cached = fixtureDiscovery("acme-cached-only");
		await writeCachedDiscovery(bench.home, key, cached);

		const runtime = new AgyRuntime(runtimeOptions(bench));
		try {
			const fromCache = await runtime.pool.discover(false);
			assert.deepEqual(describeModels(fromCache).map((descriptor) => descriptor.id), ["acme-cached-only"]);
			assert.equal(await countInvocations(bench.invocationLog), 0, "fresh cached discovery starts no agy");

			const forced = await runtime.pool.discover(true);
			const forcedIds = describeModels(forced).map((descriptor) => descriptor.id).sort();
			assert.ok(forcedIds.length > 0);
			assert.equal(forcedIds.includes("acme-cached-only"), false, "force ignores the persisted cache");
			assert.equal(await countInvocations(bench.invocationLog), 1, "force runs one fresh handshake");
			const stored = readCachedDiscoverySync(bench.home, key);
			assert.ok(stored);
			assert.deepEqual(describeModels(stored).map((descriptor) => descriptor.id).sort(), forcedIds, "fresh handshake overwrote the cache");
		} finally {
			await runtime.dispose();
		}

		const staleFile = discoveryCacheFile(bench.home, key.accountId);
		const raw = JSON.parse(await readFile(staleFile, "utf8")) as Record<string, unknown>;
		await writeFile(staleFile, JSON.stringify({ ...raw, updatedAt: Date.now() - DISCOVERY_CACHE_FRESH_MS - 1_000 }), "utf8");
		const fresh = new AgyRuntime(runtimeOptions(bench));
		try {
			const refreshed = await fresh.pool.discover(false);
			assert.ok(describeModels(refreshed).length > 0, "expired cache refreshes from agy");
			assert.equal(await countInvocations(bench.invocationLog), 2, "expired cache runs a fresh handshake");
		} finally {
			await fresh.dispose();
		}
	});
});

test("discovery cache: a fresh provider sharing PI_AGY_HOME hydrates models synchronously without spawning agy", async () => {
	await withBench(async (bench) => {
		const first = new AgyRuntime(runtimeOptions(bench));
		let expectedIds: string[] = [];
		try {
			const discovered = await first.pool.discover(true);
			expectedIds = describeModels(discovered).map((descriptor) => descriptor.id);
			assert.ok(expectedIds.length > 0, "the fake reports models");
		} finally {
			await first.dispose();
		}
		const invocations = await countInvocations(bench.invocationLog);

		const second = new AgyRuntime(runtimeOptions(bench));
		try {
			const provider = createAgyProvider(second);
			assert.deepEqual(provider.getModels().map((model) => model.id), expectedIds, "models hydrate synchronously from disk");
			assert.equal(await countInvocations(bench.invocationLog), invocations, "provider registration spawned no agy process");
		} finally {
			await second.dispose();
		}

		await withBench(async (emptyBench) => {
			const cold = new AgyRuntime(runtimeOptions(emptyBench));
			try {
				const provider = createAgyProvider(cold);
				assert.deepEqual(provider.getModels().map((model) => model.id), [], "an empty home invents no models");
				assert.equal(await countInvocations(emptyBench.invocationLog), 0);
			} finally {
				await cold.dispose();
			}
		});
	});
});

test("discovery cache: eight concurrent pools on an empty cache spawn agy once, and a second wave spawns nothing", async () => {
	await withBench(async (bench) => {
		const runtimes: AgyRuntime[] = [];
		try {
			const wave1 = Array.from({ length: 8 }, () => {
				const runtime = new AgyRuntime(runtimeOptions(bench));
				runtimes.push(runtime);
				return runtime;
			});
			const results = await Promise.all(wave1.map((runtime) => runtime.pool.discover(false)));
			const expectedIds = describeModels(results[0]!).map((descriptor) => descriptor.id).sort();
			assert.ok(expectedIds.length > 0);
			for (const result of results) {
				assert.deepEqual(describeModels(result).map((descriptor) => descriptor.id).sort(), expectedIds);
			}
			assert.equal(await countEvents(bench.eventLog, "session/new"), 1, "one agy handshake for eight concurrent pools");
			assert.equal(await countInvocations(bench.invocationLog), 1, "one agy process for eight concurrent pools");

			await Promise.all(wave1.map((runtime) => runtime.dispose()));
			runtimes.length = 0;
			const spawnedAfterWave1 = await countInvocations(bench.invocationLog);

			const wave2 = Array.from({ length: 8 }, () => {
				const runtime = new AgyRuntime(runtimeOptions(bench));
				runtimes.push(runtime);
				return runtime;
			});
			const secondResults = await Promise.all(wave2.map((runtime) => runtime.pool.discover(false)));
			for (const result of secondResults) {
				assert.deepEqual(describeModels(result).map((descriptor) => descriptor.id).sort(), expectedIds);
			}
			assert.equal(await countEvents(bench.eventLog, "session/new"), 1, "the second wave runs no handshake");
			assert.equal(await countInvocations(bench.invocationLog), spawnedAfterWave1, "the second wave spawns no agy process");
		} finally {
			await Promise.allSettled(runtimes.map((runtime) => runtime.dispose()));
		}
	});
});

test("discovery cache: reset and sign-in mode changes clear that account's cache", async () => {
	await withBench(async (bench) => {
		const runtime = new AgyRuntime(runtimeOptions(bench));
		const manager = new AccountManager({
			host: { registerProvider: () => undefined, unregisterProvider: () => undefined },
			defaultRuntime: runtime,
		});
		manager.registerDefault();
		try {
			const googleKey = defaultKey(process.execPath);
			const discovered = await runtime.pool.discover(true);
			assert.ok(describeModels(discovered).length > 0);
			assert.ok(readCachedDiscoverySync(bench.home, googleKey));

			await manager.reset("default");
			assert.equal(readCachedDiscoverySync(bench.home, googleKey), undefined, "reset clears the persisted cache");

			await runtime.pool.discover(true);
			assert.ok(readCachedDiscoverySync(bench.home, googleKey));
			await manager.setApiKey("default", "AIzaSyntheticDiscoveryCacheKey01");
			assert.equal(runtime.authMode, "api-key");
			assert.equal(readCachedDiscoverySync(bench.home, googleKey), undefined, "google cache is cleared on the switch");
			const apiKeyKey: DiscoveryCacheKey = { ...googleKey, authMode: "api-key" };
			assert.equal(readCachedDiscoverySync(bench.home, apiKeyKey), undefined);

			await writeCachedDiscovery(bench.home, apiKeyKey, discovered);
			assert.ok(readCachedDiscoverySync(bench.home, apiKeyKey));
			await manager.setApiKey("default", undefined);
			assert.equal(runtime.authMode, "google");
			assert.equal(readCachedDiscoverySync(bench.home, apiKeyKey), undefined, "api-key cache is cleared on the switch back");
		} finally {
			await manager.dispose();
		}
	});
});

test("discovery lock: takes over a dead PID, respects a live owner, and release never deletes another owner's token", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "agy-discovery-lock-"));
	try {
		const lockFile = discoveryLockFile(dir);
		await writeFile(lockFile, "999999 dead-owner-token", "utf8");
		const taken = await acquireDiscoveryLock(dir, { isAlive: () => false });
		assert.ok(taken, "a lock held by a dead PID is taken over");
		assert.match(await readFile(lockFile, "utf8"), new RegExp(`^${process.pid} `));
		await taken.release();
		assert.equal(existsSync(lockFile), false);
		assert.deepEqual(await readdir(dir), [], "takeover guard and temporary files are cleaned up");

		await writeFile(lockFile, `${process.pid} live-other-token`, "utf8");
		assert.equal(await acquireDiscoveryLock(dir), undefined, "a live owner's lock is respected");
		let ran = false;
		assert.deepEqual(
			await withDiscoveryLock(dir, () => {
				ran = true;
				return 42;
			}),
			{ acquired: false },
		);
		assert.equal(ran, false);
		await rm(lockFile, { force: true });

		const owned = await acquireDiscoveryLock(dir);
		assert.ok(owned);
		await writeFile(lockFile, `${process.pid} someone-else-token`, "utf8");
		await owned.release();
		assert.equal(
			await readFile(lockFile, "utf8"),
			`${process.pid} someone-else-token`,
			"releasing with the wrong owner token leaves the new lock in place",
		);
		await rm(lockFile, { force: true });

		const value = await withDiscoveryLock(dir, async () => {
			assert.equal(existsSync(lockFile), true, "the lock exists while the critical section runs");
			return "done";
		});
		assert.deepEqual(value, { acquired: true, value: "done" });
		assert.equal(existsSync(lockFile), false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("discovery cache: AbortSignal cancels a caller waiting for another process's lock promptly", async () => {
	await withBench(async (bench) => {
		const runtime = new AgyRuntime(runtimeOptions(bench));
		try {
			const stateDir = path.dirname(discoveryCacheFile(bench.home, "default"));
			await mkdir(stateDir, { recursive: true });
			await writeFile(discoveryLockFile(stateDir), `${process.pid} live-holder-token`, "utf8");

			const controller = new AbortController();
			const started = Date.now();
			const work = runtime.pool.discover(false, controller.signal);
			const timer = setTimeout(() => controller.abort(new Error("test abort")), 80);
			try {
				await assert.rejects(work, (error: unknown) => error instanceof Error && /test abort/i.test(error.message));
			} finally {
				clearTimeout(timer);
			}
			assert.ok(Date.now() - started < 5_000, "the abort settled promptly");
			assert.equal(await countInvocations(bench.invocationLog), 0, "the waiting caller never spawned agy");
			assert.equal(existsSync(discoveryLockFile(stateDir)), true, "another owner's lock is left untouched");
		} finally {
			await runtime.dispose();
		}
	});
});

test("lazy loading: src/index.ts has no static imports of heavy runtime modules", async () => {
	const indexSource = await readFile(path.join(ROOT, "src", "index.ts"), "utf8");
	const forbidden = [
		"./stream.ts",
		"./ui/menu.ts",
		"./ui/panel.ts",
		"./image.ts",
		"./search.ts",
		"./setup.ts",
		"./doctor.ts",
		"@earendil-works/pi-tui",
		"@earendil-works/pi-coding-agent",
	];
	const staticSpecifiers = (source: string): Set<string> => {
		const found = new Set<string>();
		const statement = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:(?!;|\bfrom\b)[\s\S])*?\bfrom\s+["']([^"']+)["']/g;
		for (const match of source.matchAll(statement)) found.add(match[1]!);
		return found;
	};
	const indexStatic = staticSpecifiers(indexSource);
	for (const specifier of forbidden) {
		assert.equal(indexStatic.has(specifier), false, `src/index.ts must not statically import ${specifier}`);
	}
	const catalogSource = await readFile(path.join(ROOT, "src", "model-catalog.ts"), "utf8");
	assert.equal(
		staticSpecifiers(catalogSource).has("@earendil-works/pi-ai/providers/all"),
		false,
		"model-catalog.ts must defer @earendil-works/pi-ai/providers/all",
	);
});

test("lazy loading: importing src/index.ts in a fresh Node process loads none of the heavy modules", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "agy-lazy-load-"));
	try {
		const hook = path.join(dir, "record-loads.mjs");
		const log = path.join(dir, "loaded.txt");
		await writeFile(
			hook,
			`import { registerHooks } from "node:module";
import { appendFileSync } from "node:fs";
registerHooks({
	resolve(specifier, context, nextResolve) {
		const result = nextResolve(specifier, context);
		try { appendFileSync(process.env.LOAD_LOG, result.url + "\\n"); } catch {}
		return result;
	},
});
`,
			"utf8",
		);
		await writeFile(log, "", "utf8");
		const indexUrl = pathToFileURL(path.join(ROOT, "src", "index.ts")).href;
		const child = spawn(
			process.execPath,
			["--import", pathToFileURL(hook).href, "--input-type=module", "-e", `await import(${JSON.stringify(indexUrl)});`],
			{
				cwd: ROOT,
				env: { ...process.env, LOAD_LOG: log },
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => void (stdout += chunk));
		child.stderr.on("data", (chunk: string) => void (stderr += chunk));
		const code = await new Promise<number | null>((resolve, reject) => {
			const timer = setTimeout(() => {
				child.kill();
				reject(new Error(`import subprocess timed out\n${stdout}\n${stderr}`));
			}, 30_000);
			child.once("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.once("close", (exitCode) => {
				clearTimeout(timer);
				resolve(exitCode);
			});
		});
		assert.equal(code, 0, `importing src/index.ts failed:\n${stdout}\n${stderr}`);
		const loaded = (await readFile(log, "utf8")).split(/\r?\n/).filter(Boolean);
		assert.ok(
			loaded.some((url) => /\/src\/index\.ts$/.test(url)),
			"the hook recorded the src/index.ts import",
		);
		const forbidden = [
			"@earendil-works/pi-tui",
			"@earendil-works/pi-coding-agent",
			"@earendil-works/pi-ai/providers/all",
			"/src/stream.ts",
			"/src/ui/menu.ts",
			"/src/ui/panel.ts",
			"/src/image.ts",
			"/src/search.ts",
			"/src/setup.ts",
			"/src/doctor.ts",
		];
		for (const part of forbidden) {
			const hits = loaded.filter((url) => url.includes(part));
			assert.equal(hits.length, 0, `importing src/index.ts loaded ${part}:\n${hits.join("\n")}`);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("discovery cache: accepts boolean configOption currentValue without discarding cached models", async () => {
	await withBench(async ({ home }) => {
		const key = defaultKey(process.execPath);
		const discovery = {
			...fixtureDiscovery(),
			configOptions: [...fixtureDiscovery().configOptions, { id: "autoReview", type: "boolean", name: "Auto review", currentValue: true as unknown as string }],
		};
		await writeCachedDiscovery(home, key, discovery);
		assert.deepEqual(readCachedDiscoverySync(home, key), discovery);
		assert.deepEqual(await readCachedDiscovery(home, key), discovery);
	});
});
