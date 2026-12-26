import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	parseQuotaJson,
	selectQuotaGroup,
	buildQuotaHeaders,
	fetchQuota,
	formatQuotaReport,
	formatQuotaStatus,
	getCachedQuota,
	setCachedQuota,
	toGentleUsage,
	createGentleUsageSource,
	GENTLE_USAGE_SOURCE_EVENT,
	GENTLE_USAGE_SOURCE_SCHEMA,
	QuotaAlertTracker,
	type QuotaSpawn,
	type QuotaSpawnOptions,
	type FetchQuotaOptions,
} from "../src/quota.ts";
import { parseUsageMarkdown } from "../src/account-usage.ts";
import { detectHost, isGentleShellHost, sanitizePath } from "../src/doctor.ts";

// Fake `agy usage --json` driven by the environment of the quota subprocess: a real child process, so exit status,
// timing, stdio and the Windows process tree are what the tests observe. `QUOTA_FAKE_MODE=hang` leaves a grandchild
// behind on purpose, which only a tree teardown removes.
const FAKE_AGY = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const mode = process.env.QUOTA_FAKE_MODE ?? "ok";
const payload = process.env.QUOTA_FAKE_PAYLOAD ?? "";
const answer = () => {
	process.stdout.write(payload);
	process.exitCode = mode === "exit7" ? 7 : 0;
};

if (mode === "hang") {
	const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "ignore", windowsHide: true });
	if (process.env.QUOTA_FAKE_PIDS) writeFileSync(process.env.QUOTA_FAKE_PIDS, JSON.stringify({ root: process.pid, grand: grand.pid }));
	setTimeout(() => {}, 60_000);
} else if (mode === "late") {
	setTimeout(answer, 400);
} else {
	answer();
}
`;

/** A `usage --json` payload with one Gemini bucket per entry, in the order given. */
function usagePayload(buckets: { window: string; fraction: number; reset?: string }[], group = "Gemini Models"): string {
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
						name: group,
						buckets: buckets.map((b, i) => ({
							id: `${group}-${b.window}-${i}`,
							name: b.window,
							window: b.window,
							remaining_fraction: b.fraction,
							...(b.reset ? { reset_time: b.reset } : {}),
						})),
					},
				],
			},
		},
	});
}

interface FakeAgy {
	command: string;
	/** Every spawn the quota query made, in call order, with the options it was given. */
	spawns: { exe: string; args: string[]; options: QuotaSpawnOptions }[];
	spawn: QuotaSpawn;
	pids: string;
}

/** Runs `fn` against a real fake CLI. Temp state lives outside the worktree and is removed afterwards. */
async function withFakeAgy(fn: (fake: FakeAgy) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(path.join(os.tmpdir(), "agy-quota-test-"));
	const script = path.join(dir, "fake-agy.mjs");
	await writeFile(script, FAKE_AGY, "utf8");
	const spawns: { exe: string; args: string[]; options: QuotaSpawnOptions }[] = [];
	const spawnImpl: QuotaSpawn = (exe, args, options) => {
		spawns.push({ exe, args: [...args], options });
		return spawn(process.execPath, [script, ...args], options);
	};
	try {
		await fn({ command: process.execPath, spawns, spawn: spawnImpl, pids: path.join(dir, "pids.json") });
	} finally {
		setCachedQuota(undefined, { command: process.execPath });
		await rm(dir, { recursive: true, force: true });
	}
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function readPids(file: string, timeoutMs = 5_000): Promise<{ root: number; grand?: number }> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			return JSON.parse(await readFile(file, "utf8")) as { root: number; grand?: number };
		} catch {
			if (Date.now() > deadline) throw new Error(`fake agy never wrote ${file}`);
			await sleep(50);
		}
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitUntilGone(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isAlive(pid)) return true;
		await sleep(50);
	}
	return !isAlive(pid);
}

const SAMPLE_USAGE_PAYLOAD = JSON.stringify({
	conversation_id: "",
	status: "SUCCESS",
	usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 },
	command: {
		name: "usage",
		data: {
			groups: [
				{
					name: "Gemini Models",
					buckets: [
						{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.563, reset_time: "2026-12-12T23:29:22Z" },
						{ id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.897, reset_time: "2026-12-07T09:25:03Z" },
					],
				},
				{
					name: "Claude and GPT models",
					buckets: [
						{ id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
						{ id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
					],
				},
			],
		},
	},
});

test("parseQuotaJson: parses real agy 1.5.25 /usage payload and strips epoch reset times", () => {
	const report = parseQuotaJson(SAMPLE_USAGE_PAYLOAD, 1234);
	assert.equal(report.source, "reported");
	assert.equal(report.groups.length, 2);
	assert.equal(report.groups[0]!.buckets[0]!.resetTime, "2026-12-12T23:29:22Z");
	assert.equal(report.groups[1]!.buckets[0]!.resetTime, undefined);
});

test("parseQuotaJson: tolerates leading warning lines before JSON", () => {
	const report = parseQuotaJson(`warning: telemetry disabled\n${SAMPLE_USAGE_PAYLOAD}`);
	assert.equal(report.groups.length, 2);
});

test("parseQuotaJson: rejects invalid JSON and ERROR status", () => {
	assert.throws(() => parseQuotaJson("not json"), { message: "agy usage --json did not return valid JSON" });
	assert.throws(() => parseQuotaJson(JSON.stringify({ status: "ERROR", command: { name: "usage", data: { groups: [] } } })), {
		message: "agy usage --json reported status ERROR",
	});
});

test("selectQuotaGroup & buildQuotaHeaders: picks Gemini vs Claude bucket accurately", () => {
	const report = parseQuotaJson(SAMPLE_USAGE_PAYLOAD);
	assert.equal(selectQuotaGroup(report, "gemini-4-neon")?.name, "Gemini Models");
	assert.equal(selectQuotaGroup(report, "claude-opus-5-5")?.name, "Claude and GPT models");

	const geminiHeaders = buildQuotaHeaders(report, "gemini-4-neon");
	assert.equal(geminiHeaders["x-provider"], "antigravity-native");
	assert.equal(geminiHeaders["x-antigravity-transport"], "acp");
	assert.equal(geminiHeaders["x-antigravity-quota-5h"], "90");
	assert.equal(geminiHeaders["x-antigravity-quota-weekly"], "56");
	assert.equal(geminiHeaders["x-ratelimit-remaining"], "90");

	const claudeHeaders = buildQuotaHeaders(report, "claude-opus-5-5");
	assert.equal(claudeHeaders["x-antigravity-quota-5h"], "100");
	assert.equal(claudeHeaders["x-antigravity-quota-weekly"], "100");
});

test("formatQuotaReport: formats concise human-readable report", () => {
	const report = parseQuotaJson(SAMPLE_USAGE_PAYLOAD);
	const text = formatQuotaReport(report, "agy");
	assert.equal(text.split("\n")[0], "pi-antigravity-native quota · agy (reported by agy usage --json)");
	assert.ok(text.includes("Gemini Models"));
	assert.ok(text.includes("90% remaining"));
	assert.ok(text.includes("Claude and GPT models"));
});

test("doctor helpers: detectHost, isGentleShellHost and sanitizePath redact home paths", () => {
	assert.equal(detectHost("rpc", { PI_CODING_AGENT_DIR: "C:\\Users\\Alice\\.gentle-shell\\agent" }), "Gentle Shell Desktop (RPC)");
	assert.equal(detectHost("tui", { PI_CODING_AGENT_DIR: "C:\\Users\\Alice\\.gentle-shell\\agent" }), "Gentle Shell (tui)");
	assert.equal(detectHost("rpc", {}), "Pi (RPC)");
	assert.equal(isGentleShellHost({ PI_CODING_AGENT_DIR: "C:\\Users\\Alice\\.gentle-shell\\agent" }), true);
	assert.equal(isGentleShellHost({ GENTLE_SHELL: "1" }), true);
	// `gentle-shell --home <dir>` and `--link` use another agent dir; the launcher still sets this variable.
	assert.equal(isGentleShellHost({ GENTLE_SHELL_USER_PI_HOME: "C:\\Users\\Alice\\.pi\\agent", PI_CODING_AGENT_DIR: "D:\\custom" }), true);
	assert.equal(isGentleShellHost({ PI_CODING_AGENT: "true" }), false);
	assert.equal(isGentleShellHost({}), false);
	assert.equal(sanitizePath("C:\\Users\\Alice\\.pi\\agent\\state", "C:\\Users\\Alice"), "~/.pi/agent/state");
	// The home prefix must end at a path boundary: a sibling account named after a prefix of the home is not the home.
	assert.equal(sanitizePath("C:/Users/USERNAME/state", "C:/Users/USER"), "C:/Users/USERNAME/state");
	assert.equal(sanitizePath("C:/Users/USER", "C:/Users/USER"), "~");
});

test("formatQuotaStatus: renders plain-text status chip per model bucket without ANSI", () => {
	const report = parseQuotaJson(SAMPLE_USAGE_PAYLOAD);
	const gemini = formatQuotaStatus(report, "gemini-4-neon");
	assert.ok(gemini);
	assert.equal(gemini.text, "agy · gemini 90% · 56% week");
	assert.equal(gemini.severity, "ok");
	assert.equal(/\x1b\[/.test(gemini.text), false);

	const claude = formatQuotaStatus(report, "claude-opus-5-5", "agy(work)");
	assert.ok(claude);
	assert.equal(claude.text, "agy(work) · claude/gpt 100% · 100% week");
	assert.equal(claude.severity, "ok");
});

test("formatQuotaStatus: flags low and exhausted buckets with short reset time", () => {
	const lowReport = parseQuotaJson(JSON.stringify({
		status: "SUCCESS",
		command: {
			name: "usage",
			data: {
				groups: [{
					name: "Gemini Models",
					buckets: [
						{ id: "g-5h", name: "5h", window: "5h", remaining_fraction: 0.15, reset_time: "2026-12-07T09:25:03Z" },
						{ id: "g-wk", name: "weekly", window: "weekly", remaining_fraction: 0.56, reset_time: "2026-12-12T23:29:22Z" },
					],
				}],
			},
		},
	}));
	const low = formatQuotaStatus(lowReport, "gemini-4-neon");
	assert.ok(low);
	assert.equal(low.severity, "low");
	assert.equal(low.text, "agy · gemini low 15% · 56% week");

	const zeroReport = parseQuotaJson(JSON.stringify({
		status: "SUCCESS",
		command: {
			name: "usage",
			data: {
				groups: [{
					name: "Gemini Models",
					buckets: [
						{ id: "g-5h", name: "5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-07T09:25:03Z" },
						{ id: "g-wk", name: "weekly", window: "weekly", remaining_fraction: 0.56, reset_time: "2026-12-12T23:29:22Z" },
					],
				}],
			},
		},
	}));
	const zero = formatQuotaStatus(zeroReport, "gemini-4-neon");
	assert.ok(zero);
	assert.equal(zero.severity, "exhausted");
	assert.equal(zero.text, "agy · gemini 0% · 56% week · resets 09:25Z");

	const fiveHourOnly = parseQuotaJson(JSON.stringify({
		status: "SUCCESS",
		command: {
			name: "usage",
			data: {
				groups: [{
					name: "Gemini Models",
					buckets: [
						{ id: "g-5h", name: "5h", window: "5h", remaining_fraction: 0.84 },
					],
				}],
			},
		},
	}));
	const compact = formatQuotaStatus(fiveHourOnly, "gemini-4-neon");
	assert.ok(compact);
	assert.equal(compact.text, "agy · gemini 84%");
});

test("toGentleUsage: maps QuotaReport to gentle-pi.usage-source/v1 with 5h first and usedPercent", () => {
	const report = parseQuotaJson(SAMPLE_USAGE_PAYLOAD, 1700000000000);
	const usage = toGentleUsage(report, "agy");
	assert.equal(usage.provider, "agy");
	assert.equal(usage.plan, "antigravity");
	assert.equal(usage.fetchedAt, 1700000000000);
	assert.equal(usage.limits.length, 2);

	const [gemini, thirdParty] = usage.limits;
	assert.equal(gemini!.name, "gemini");
	assert.equal(gemini!.limitReached, false);
	assert.equal(gemini!.windows.length, 2);
	assert.equal(gemini!.windows[0]!.label, "5h");
	assert.equal(gemini!.windows[0]!.usedPercent, 10);
	assert.equal(gemini!.windows[0]!.windowSeconds, 18_000);
	assert.equal(gemini!.windows[0]!.resetAt, Date.parse("2026-12-07T09:25:03Z"));
	assert.equal(gemini!.windows[1]!.label, "week");
	assert.equal(gemini!.windows[1]!.usedPercent, 44);
	assert.equal(gemini!.windows[1]!.windowSeconds, 604_800);
	assert.equal(gemini!.windows[1]!.resetAt, Date.parse("2026-12-12T23:29:22Z"));

	assert.equal(thirdParty!.name, "claude/gpt");
	assert.equal(thirdParty!.windows[0]!.usedPercent, 0);
	assert.equal(thirdParty!.windows[0]!.resetAt, null);

	// When an active model is known, scope to its bucket so GPUI shows only the active model's limits.
	const claudeOnly = toGentleUsage(report, "agy-work", "claude-opus-5-5");
	assert.equal(claudeOnly.provider, "agy-work");
	assert.equal(claudeOnly.plan, "antigravity · claude/gpt");
	assert.equal(claudeOnly.limits.length, 1);
	assert.equal(claudeOnly.limits[0]!.name, "claude/gpt");
	const geminiOnly = toGentleUsage(report, "agy", "gemini-4-neon");
	assert.equal(geminiOnly.plan, "antigravity · gemini");
	assert.equal(geminiOnly.limits.length, 1);
	assert.equal(geminiOnly.limits[0]!.name, "gemini");
});

test("toGentleUsage: sets limitReached when any active bucket hits 0 remaining", () => {
	const report = parseQuotaJson(JSON.stringify({
		status: "SUCCESS",
		command: {
			name: "usage",
			data: {
				groups: [{
					name: "Gemini Models",
					buckets: [
						{ id: "g-5h", name: "5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-07T09:25:03Z" },
						{ id: "g-wk", name: "weekly", window: "weekly", remaining_fraction: 0.4, reset_time: "2026-12-12T23:29:22Z" },
					],
				}],
			},
		},
	}), 9999);
	const usage = toGentleUsage(report, "agy");
	assert.equal(usage.limits[0]!.limitReached, true);
	assert.equal(usage.limits[0]!.windows[0]!.usedPercent, 100);
});

test("createGentleUsageSource: builds a valid gentle-pi:usage-source/v1 descriptor", async () => {
	assert.equal(GENTLE_USAGE_SOURCE_EVENT, "gentle-pi:usage-source/v1");
	assert.equal(GENTLE_USAGE_SOURCE_SCHEMA, "gentle-pi.usage-source/v1");
	const report = parseQuotaJson(SAMPLE_USAGE_PAYLOAD, 5000);
	const source = createGentleUsageSource({
		provider: "agy",
		loadReport: async () => report,
		getActiveModelId: () => "gemini-4-neon",
	});
	assert.equal(source.schema, GENTLE_USAGE_SOURCE_SCHEMA);
	assert.equal(source.provider, "agy");
	const result = await source.fetch(undefined, fetch, 6000);
	assert.ok(result);
	assert.equal(result.provider, "agy");
	assert.equal(result.limits[0]!.name, "gemini");

	// Fetch errors return undefined rather than throwing into Gentle Shell's refresh loop.
	const failing = createGentleUsageSource({
		provider: "agy",
		loadReport: async () => { throw new Error("offline"); },
	});
	assert.equal(await failing.fetch(undefined, fetch, 6000), undefined);
});

test("fetchQuota: the default Google account queries the free `agy usage --json` and publishes that report", async () => {
	await withFakeAgy(async (fake) => {
		const opts = {
			command: fake.command,
			authMode: "google" as const,
			env: { QUOTA_FAKE_MODE: "ok", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.42 }]) },
			spawn: fake.spawn,
		};
		const report = await fetchQuota(opts);
		assert.equal(report.groups[0]!.buckets[0]!.remainingFraction, 0.42);
		// The free subcommand, never `--print /usage`: no turn is spent and no account dir is invented.
		assert.deepEqual(fake.spawns.map((call) => call.args), [["usage", "--json"]]);
		assert.equal(fake.spawns[0]!.exe, fake.command);

		const cached = getCachedQuota({ command: fake.command, authMode: "google" });
		assert.equal(cached?.groups[0]!.buckets[0]!.remainingFraction, 0.42);
	});
});

test("fetchQuota: an extra account or an API-key runtime is unavailable, spawns nothing and publishes nothing", async () => {
	await withFakeAgy(async (fake) => {
		const extraAccount = {
			command: fake.command,
			geminiDir: path.join(os.tmpdir(), "agy-extra-account-state"),
			authMode: "google" as const,
			env: { QUOTA_FAKE_MODE: "ok", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.42 }]) },
			spawn: fake.spawn,
		};
		const apiKeyRuntime = {
			command: fake.command,
			authMode: "api-key" as const,
			env: { QUOTA_FAKE_MODE: "ok", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.42 }]) },
			spawn: fake.spawn,
		};
		await assert.rejects(fetchQuota(extraAccount), /quota unavailable/);
		await assert.rejects(fetchQuota(apiKeyRuntime), /quota unavailable/);
		assert.deepEqual(fake.spawns, []);

		// Neither scope can be cached, so neither can produce headers or a chip.
		const report = parseQuotaJson(SAMPLE_USAGE_PAYLOAD);
		setCachedQuota(report, extraAccount);
		setCachedQuota(report, apiKeyRuntime);
		assert.equal(getCachedQuota(extraAccount), undefined);
		assert.equal(getCachedQuota(apiKeyRuntime), undefined);
		assert.equal(buildQuotaHeaders(getCachedQuota(apiKeyRuntime), "gemini-4-neon")["x-antigravity-quota-5h"], undefined);

		// The default Google report is visible, and it never answers another account's or sign-in mode's request.
		setCachedQuota(report, { command: fake.command });
		assert.ok(getCachedQuota({ command: fake.command }));
		assert.equal(getCachedQuota(extraAccount), undefined);
		assert.equal(getCachedQuota(apiKeyRuntime), undefined);
		assert.equal(getCachedQuota({ command: fake.command, geminiDir: path.join(os.tmpdir(), "agy-other-account-state") }), undefined);
	});
});

test("selectQuotaGroup: an unmatched model family is unavailable instead of borrowing another group", () => {
	const geminiOnly = parseQuotaJson(usagePayload([
		{ window: "5h", fraction: 0, reset: "2026-12-07T09:25:03Z" },
		{ window: "weekly", fraction: 0.12, reset: "2026-12-12T23:29:22Z" },
	]));
	// A Claude request has no Claude/GPT group here: the depleted Gemini group must not answer for it.
	assert.equal(selectQuotaGroup(geminiOnly, "claude-opus-5-5"), undefined);
	assert.equal(buildQuotaHeaders(geminiOnly, "claude-opus-5-5")["x-antigravity-quota-5h"], undefined);
	assert.equal(formatQuotaStatus(geminiOnly, "claude-opus-5-5"), undefined);
	assert.equal(toGentleUsage(geminiOnly, "agy", "claude-opus-5-5").limits.length, 0);

	// Correctly matched groups are preserved, with and without an active model.
	const both = parseQuotaJson(SAMPLE_USAGE_PAYLOAD);
	assert.equal(selectQuotaGroup(both, "claude-opus-5-5")?.name, "Claude and GPT models");
	assert.equal(selectQuotaGroup(both, "gemini-4-neon")?.name, "Gemini Models");
	assert.equal(toGentleUsage(both, "agy", "claude-opus-5-5").limits[0]!.name, "claude/gpt");
});

test("quota fidelity: 0.4% remaining is low, not exhausted and not 100% used; a true zero still is exhausted", () => {
	const almostGone = parseQuotaJson(usagePayload([
		{ window: "5h", fraction: 0.004, reset: "2026-12-07T09:25:03Z" },
		{ window: "weekly", fraction: 0.563, reset: "2026-12-12T23:29:22Z" },
	]));
	const status = formatQuotaStatus(almostGone, "gemini-4-neon");
	assert.ok(status);
	assert.equal(status.severity, "low");
	assert.equal(status.text, "agy · gemini low 1% · 56% week");

	const usage = toGentleUsage(almostGone, "agy");
	const fiveHour = usage.limits[0]!.windows.find((w) => w.label === "5h");
	assert.ok(fiveHour);
	assert.equal(fiveHour.usedPercent, 99);
	assert.equal(usage.limits[0]!.limitReached, false);
	// Both renderings describe the same bucket: what is not used is still remaining.
	assert.equal(status.fiveHourPct! + fiveHour.usedPercent, 100);
	assert.ok(formatQuotaReport(almostGone).includes("  1% remaining"));

	// A true zero is still exhausted and still sets limitReached.
	const gone = parseQuotaJson(usagePayload([
		{ window: "5h", fraction: 0, reset: "2026-12-07T09:25:03Z" },
		{ window: "weekly", fraction: 0.563, reset: "2026-12-12T23:29:22Z" },
	]));
	const goneStatus = formatQuotaStatus(gone, "gemini-4-neon");
	assert.equal(goneStatus?.severity, "exhausted");
	assert.equal(goneStatus?.fiveHourPct, 0);
	const goneUsage = toGentleUsage(gone, "agy");
	assert.equal(goneUsage.limits[0]!.limitReached, true);
	assert.equal(goneUsage.limits[0]!.windows.find((w) => w.label === "5h")?.usedPercent, 100);

	// Severity uses the exact fraction, not the rounded text: 20.04% remaining is above the 20% low threshold.
	const justAbove = parseQuotaJson(usagePayload([{ window: "5h", fraction: 0.2004 }]));
	assert.equal(formatQuotaStatus(justAbove, "gemini-4-neon")?.severity, "ok");
	const justBelow = parseQuotaJson(usagePayload([{ window: "5h", fraction: 0.1996 }]));
	assert.equal(formatQuotaStatus(justBelow, "gemini-4-neon")?.severity, "low");
});

test("fetchQuota: an already-aborted request rejects before spawning and caches nothing", async () => {
	await withFakeAgy(async (fake) => {
		const controller = new AbortController();
		controller.abort();
		const opts = {
			command: fake.command,
			env: { QUOTA_FAKE_MODE: "ok", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.42 }]) },
			signal: controller.signal,
			spawn: fake.spawn,
		};
		await assert.rejects(fetchQuota(opts), /quota query aborted/);
		assert.deepEqual(fake.spawns, []);
		assert.equal(getCachedQuota({ command: fake.command }), undefined);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	});
});

test("fetchQuota: aborting one consumer of a shared query never cancels the other", async () => {
	await withFakeAgy(async (fake) => {
		const env = { QUOTA_FAKE_MODE: "late", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.42 }]) };
		const controller = new AbortController();
		const aborting = fetchQuota({ command: fake.command, env, signal: controller.signal, spawn: fake.spawn });
		const patient = fetchQuota({ command: fake.command, env, spawn: fake.spawn });
		setTimeout(() => controller.abort(), 50);
		await assert.rejects(aborting, /quota query aborted/);
		const report = await patient;
		assert.equal(report.groups[0]!.buckets[0]!.remainingFraction, 0.42);
		assert.equal(fake.spawns.length, 1);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
		assert.equal(getCachedQuota({ command: fake.command })?.groups[0]!.buckets[0]!.remainingFraction, 0.42);
	});
});

test("fetchQuota: callers with a different env or timeout never share one in-flight query", async () => {
	await withFakeAgy(async (fake) => {
		const spawn = fake.spawn;
		const [first, second] = await Promise.all([
			fetchQuota({ command: fake.command, env: { QUOTA_FAKE_MODE: "ok", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.42 }]) }, spawn }),
			fetchQuota({ command: fake.command, env: { QUOTA_FAKE_MODE: "ok", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.55 }]) }, spawn }),
		]);
		assert.equal(first.groups[0]!.buckets[0]!.remainingFraction, 0.42);
		assert.equal(second.groups[0]!.buckets[0]!.remainingFraction, 0.55);
		assert.equal(fake.spawns.length, 2);

		// Same env, different timeout: the short budget must not adopt the long caller's query (nor the reverse).
		fake.spawns.length = 0;
		const env = { QUOTA_FAKE_MODE: "late", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.9 }]) };
		const patient = fetchQuota({ command: fake.command, env, timeoutMs: 60_000, spawn });
		const impatient = fetchQuota({ command: fake.command, env, timeoutMs: 100, spawn });
		await assert.rejects(impatient, /agy usage timed out/);
		assert.equal((await patient).groups[0]!.buckets[0]!.remainingFraction, 0.9);
		assert.equal(fake.spawns.length, 2);
	});
});

test("fetchQuota: process status wins over a valid-looking payload and a failed query is never cached", async () => {
	await withFakeAgy(async (fake) => {
		const payload = usagePayload([{ window: "5h", fraction: 0.42 }]);
		assert.equal(parseQuotaJson(payload).groups[0]!.buckets[0]!.remainingFraction, 0.42); // stdout alone would parse
		const opts = { command: fake.command, env: { QUOTA_FAKE_MODE: "exit7", QUOTA_FAKE_PAYLOAD: payload }, spawn: fake.spawn };
		await assert.rejects(fetchQuota(opts), /agy usage exited with code 7/);
		assert.equal(getCachedQuota({ command: fake.command }), undefined);
	});
});

test("fetchQuota: a timeout tears down the whole child tree and leaves no listener or cache entry", { timeout: 30_000 }, async () => {
	await withFakeAgy(async (fake) => {
		const controller = new AbortController();
		const opts = {
			command: fake.command,
			env: { QUOTA_FAKE_MODE: "hang", QUOTA_FAKE_PIDS: fake.pids },
			timeoutMs: 500,
			signal: controller.signal,
			spawn: fake.spawn,
		};
		await assert.rejects(fetchQuota(opts), /agy usage timed out/);
		assert.equal(getCachedQuota({ command: fake.command }), undefined);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
		// The root owns a POSIX process group only where one exists: Windows keeps the inherited console and
		// taskkill /T owns its tree.
		assert.equal(fake.spawns[0]!.options.detached, process.platform !== "win32");
		const pids = await readPids(fake.pids);
		assert.ok(await waitUntilGone(pids.root, 10_000), "the query process is gone");
		// A bare child.kill() leaves this real descendant behind; only a tree/group teardown removes it.
		assert.notEqual(pids.grand, undefined);
		assert.ok(await waitUntilGone(pids.grand!, 10_000), "the query process tree is gone");
	});
});

test("parseQuotaJson: a fraction outside 0..1 is rejected, never clamped into a quota", () => {
	// -0.2 used to clamp to 0, which reported an exhausted quota that agy never stated.
	const negative = parseQuotaJson(usagePayload([{ window: "5h", fraction: -0.2 }, { window: "weekly", fraction: 0.5 }]));
	assert.deepEqual(negative.groups[0]!.buckets.map((bucket) => bucket.window), ["weekly"]);
	const negativeStatus = formatQuotaStatus(negative, "gemini-4-neon");
	assert.ok(negativeStatus);
	assert.equal(negativeStatus.fiveHourPct, undefined);
	assert.equal(negativeStatus.severity, "ok");
	assert.equal(negativeStatus.text, "agy · gemini 50% week");
	assert.equal(toGentleUsage(negative, "agy").limits[0]!.limitReached, false);

	// 2.5 used to clamp to 1, which reported quota the source never promised.
	const high = parseQuotaJson(usagePayload([{ window: "5h", fraction: 2.5 }, { window: "weekly", fraction: 0.5 }]));
	assert.deepEqual(high.groups[0]!.buckets.map((bucket) => bucket.window), ["weekly"]);
	assert.equal(formatQuotaStatus(high, "gemini-4-neon")!.fiveHourPct, undefined);
	assert.equal(buildQuotaHeaders(high, "gemini-4-neon")["x-antigravity-quota-5h"], undefined);
	assert.equal(toGentleUsage(high, "agy").limits[0]!.limitReached, false);

	// The contract boundaries themselves stay exact: 0 is exhausted, 1 is untouched.
	const bounds = parseQuotaJson(usagePayload([{ window: "5h", fraction: 0 }, { window: "weekly", fraction: 1 }]));
	assert.equal(formatQuotaStatus(bounds, "gemini-4-neon")!.severity, "exhausted");
	assert.equal(toGentleUsage(bounds, "agy").limits[0]!.limitReached, true);
});

test("fetchQuota: an invalid-only payload is a failed query, not a cached snapshot", async () => {
	await withFakeAgy(async (fake) => {
		const valid = await fetchQuota({
			command: fake.command,
			env: { QUOTA_FAKE_MODE: "ok", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.42 }]) },
			spawn: fake.spawn,
		});
		const invalid = usagePayload([{ window: "5h", fraction: -1 }, { window: "weekly", fraction: 2.5 }]);
		await assert.rejects(
			fetchQuota({ command: fake.command, env: { QUOTA_FAKE_MODE: "ok", QUOTA_FAKE_PAYLOAD: invalid }, spawn: fake.spawn }),
			/no valid quota window/,
		);
		// The last valid snapshot is untouched: an invalid answer is a failed query, not an empty or exhausted one.
		const cached = getCachedQuota({ command: fake.command });
		assert.equal(cached?.fetchedAt, valid.fetchedAt);
		assert.equal(cached?.groups[0]!.buckets[0]!.remainingFraction, 0.42);
	});
});

test("fetchQuota: the query that started later owns the cache even when it finishes first", async () => {
	await withFakeAgy(async (fake) => {
		// Baseline race, reproduced: the earlier query answers 80% after the newer one answered 20%.
		const stale = fetchQuota({
			command: fake.command,
			env: { QUOTA_FAKE_MODE: "late", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.8 }]) },
			spawn: fake.spawn,
		});
		const fresh = fetchQuota({
			command: fake.command,
			env: { QUOTA_FAKE_MODE: "ok", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.2 }]) },
			spawn: fake.spawn,
		});
		assert.equal((await fresh).groups[0]!.buckets[0]!.remainingFraction, 0.2);
		// Its own caller still gets its own answer...
		assert.equal((await stale).groups[0]!.buckets[0]!.remainingFraction, 0.8);
		// ...but the cache keeps the snapshot of the query that started later.
		assert.equal(getCachedQuota({ command: fake.command })?.groups[0]!.buckets[0]!.remainingFraction, 0.2);
	});
});

test("fetchQuota: a later query that finishes last still replaces the snapshot (order is initiation, not timing)", async () => {
	await withFakeAgy(async (fake) => {
		await fetchQuota({
			command: fake.command,
			env: { QUOTA_FAKE_MODE: "ok", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.8 }]) },
			spawn: fake.spawn,
		});
		const newer = await fetchQuota({
			command: fake.command,
			env: { QUOTA_FAKE_MODE: "late", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.2 }]) },
			spawn: fake.spawn,
		});
		assert.equal(newer.groups[0]!.buckets[0]!.remainingFraction, 0.2);
		assert.equal(getCachedQuota({ command: fake.command })?.groups[0]!.buckets[0]!.remainingFraction, 0.2);
	});
});

test("fetchQuota: a newer failed query reports to its own caller and leaves the last valid snapshot (failed-newer)", async () => {
	await withFakeAgy(async (fake) => {
		const older = fetchQuota({
			command: fake.command,
			env: { QUOTA_FAKE_MODE: "late", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.8 }]) },
			spawn: fake.spawn,
		});
		const newer = fetchQuota({
			command: fake.command,
			env: { QUOTA_FAKE_MODE: "exit7", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.2 }]) },
			spawn: fake.spawn,
		});
		await assert.rejects(newer, /agy usage exited with code 7/);
		assert.equal((await older).groups[0]!.buckets[0]!.remainingFraction, 0.8);
		// Only a newer successful write supersedes a snapshot: the failure is not cached and does not erase it.
		assert.equal(getCachedQuota({ command: fake.command })?.groups[0]!.buckets[0]!.remainingFraction, 0.8);
	});
});

test("fetchQuota: a snapshot deleted while its query runs is not resurrected by that query", async () => {
	await withFakeAgy(async (fake) => {
		const pending = fetchQuota({
			command: fake.command,
			env: { QUOTA_FAKE_MODE: "late", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.8 }]) },
			spawn: fake.spawn,
		});
		// The delete is newer than the query that is already running.
		setCachedQuota(undefined, { command: fake.command });
		assert.equal((await pending).groups[0]!.buckets[0]!.remainingFraction, 0.8);
		assert.equal(getCachedQuota({ command: fake.command }), undefined);
	});
});

test("QuotaAlertTracker: warns once per downward threshold transition and resets on recovery or explicit reset", () => {
	const tracker = new QuotaAlertTracker();
	const okSnap = { text: "AGY 80% (wk 60%)", severity: "ok" as const, groupName: "Gemini Models", fiveHourPct: 80, weeklyPct: 60 };
	const lowSnap = { text: "AGY low 15% (wk 60%)", severity: "low" as const, groupName: "Gemini Models", fiveHourPct: 15, weeklyPct: 60 };
	const zeroSnap = { text: "AGY 0% (wk 60%)", severity: "exhausted" as const, groupName: "Gemini Models", fiveHourPct: 0, weeklyPct: 60 };

	assert.equal(tracker.evaluate("default", okSnap), undefined);
	assert.match(tracker.evaluate("default", lowSnap) ?? "", /quota low/i);
	assert.equal(tracker.evaluate("default", lowSnap), undefined);
	assert.match(tracker.evaluate("default", zeroSnap) ?? "", /quota exhausted/i);
	assert.equal(tracker.evaluate("default", zeroSnap), undefined);
	assert.equal(tracker.evaluate("default", lowSnap), undefined);

	// Recovery clears alert state so a future drop warns again.
	assert.equal(tracker.evaluate("default", okSnap), undefined);
	assert.match(tracker.evaluate("default", lowSnap) ?? "", /quota low/i);

	// Explicit reset clears only the targeted account.
	assert.match(tracker.evaluate("work", lowSnap) ?? "", /quota low/i);
	tracker.reset("default");
	assert.match(tracker.evaluate("default", lowSnap) ?? "", /quota low/i);
	assert.equal(tracker.evaluate("work", lowSnap), undefined);
});

const ACCOUNT_USAGE_TEXT = `### Session
- Context: 0 / 1048576 tokens (0%)
- Total tokens: 0

### Quota
- **Gemini Models**
  - Weekly Limit Remaining: 16% (resets 2026-12-28 13:28 -05)
  - Five Hour Limit Remaining: 100% (resets 2026-12-26 17:01 -05)
- **Claude and GPT models**
  - Weekly Limit Remaining: 87% (resets 2027-01-01 22:03 -05)
  - Five Hour Limit Remaining: 100%`;

function extraOptions(fake: FakeAgy, name: string, extra: Partial<FetchQuotaOptions> = {}): FetchQuotaOptions {
	return {
		command: fake.command,
		geminiDir: path.join(os.tmpdir(), `agy-extra-${name}`),
		authMode: "google",
		spawn: fake.spawn,
		...extra,
	};
}

test("fetchQuota: an extra Google account reads /usage through its reader instead of spawning agy usage", async () => {
	await withFakeAgy(async (fake) => {
		const report = parseUsageMarkdown(ACCOUNT_USAGE_TEXT);
		let calls = 0;
		const opts = extraOptions(fake, "work-reader", {
			env: { QUOTA_FAKE_MODE: "ok", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.9 }]) },
			readAccountUsage: async () => {
				calls += 1;
				return report;
			},
		});
		try {
			const got = await fetchQuota(opts);
			assert.equal(got, report);
			assert.equal(calls, 1);
			assert.deepEqual(fake.spawns, [], "no agy usage subprocess is spawned for the extra account");
			assert.equal(
				formatQuotaReport(got, "agy-work").split("\n")[0],
				"pi-antigravity-native quota · agy-work (reported by /usage in the account's own agy)",
			);
			assert.equal(getCachedQuota(opts), report);
			const defaultReport = parseQuotaJson(usagePayload([{ window: "5h", fraction: 0.42 }]));
			assert.equal(formatQuotaReport(defaultReport).split("\n")[0], "pi-antigravity-native quota · agy (reported by agy usage --json)");
		} finally {
			setCachedQuota(undefined, opts);
		}
	});
});

test("fetchQuota: extra accounts keep separate cached numbers and an API-key extra account stays unavailable", async () => {
	await withFakeAgy(async (fake) => {
		const first = extraOptions(fake, "account-a", { readAccountUsage: async () => parseQuotaJson(usagePayload([{ window: "5h", fraction: 0.11 }])) });
		const second = extraOptions(fake, "account-b", { readAccountUsage: async () => parseQuotaJson(usagePayload([{ window: "5h", fraction: 0.22 }])) });
		const defaultOpts = {
			command: fake.command,
			env: { QUOTA_FAKE_MODE: "ok", QUOTA_FAKE_PAYLOAD: usagePayload([{ window: "5h", fraction: 0.33 }]) },
			spawn: fake.spawn,
		};
		let apiCalls = 0;
		const apiKey = extraOptions(fake, "api-account", {
			authMode: "api-key",
			readAccountUsage: async () => {
				apiCalls += 1;
				return parseQuotaJson(usagePayload([{ window: "5h", fraction: 0.44 }]));
			},
		});
		try {
			const [a, b, d] = await Promise.all([fetchQuota(first), fetchQuota(second), fetchQuota(defaultOpts)]);
			assert.equal(a.groups[0]!.buckets[0]!.remainingFraction, 0.11);
			assert.equal(b.groups[0]!.buckets[0]!.remainingFraction, 0.22);
			assert.equal(d.groups[0]!.buckets[0]!.remainingFraction, 0.33);
			assert.equal(getCachedQuota(first)?.groups[0]!.buckets[0]!.remainingFraction, 0.11);
			assert.equal(getCachedQuota(second)?.groups[0]!.buckets[0]!.remainingFraction, 0.22);
			assert.equal(getCachedQuota(extraOptions(fake, "account-a", { readAccountUsage: first.readAccountUsage })), a);
			assert.equal(getCachedQuota(extraOptions(fake, "account-c", { readAccountUsage: first.readAccountUsage })), undefined);
			assert.equal(fake.spawns.length, 1, "only the default account spawned agy usage");

			await assert.rejects(fetchQuota(apiKey), /quota unavailable/);
			assert.equal(apiCalls, 0, "the reader is never invoked for an API-key account");
			const sample = parseQuotaJson(usagePayload([{ window: "5h", fraction: 0.5 }]));
			setCachedQuota(sample, apiKey);
			assert.equal(getCachedQuota(apiKey), undefined);
		} finally {
			setCachedQuota(undefined, first);
			setCachedQuota(undefined, second);
			setCachedQuota(undefined, apiKey);
			setCachedQuota(undefined, defaultOpts);
		}
	});
});

test("fetchQuota: one extra-account consumer's abort never reaches the shared reader or cancels the other consumer", async () => {
	await withFakeAgy(async (fake) => {
		let calls = 0;
		let seenSignal: AbortSignal | undefined;
		let release: (report: ReturnType<typeof parseQuotaJson>) => void = () => undefined;
		const readAccountUsage = (signal?: AbortSignal) => {
			calls += 1;
			seenSignal = signal;
			return new Promise<ReturnType<typeof parseQuotaJson>>((resolve) => {
				release = resolve;
			});
		};
		const base = extraOptions(fake, "shared-abort", { readAccountUsage });
		try {
			const controller = new AbortController();
			const aborting = fetchQuota({ ...base, signal: controller.signal });
			const patient = fetchQuota({ ...base });
			await sleep(40);
			assert.equal(calls, 1);
			assert.ok(seenSignal);
			const sharedSignal = seenSignal;
			assert.notEqual(sharedSignal, controller.signal, "the shared query receives no consumer signal");
			assert.equal(sharedSignal.aborted, false);

			controller.abort();
			await assert.rejects(aborting, /quota query aborted/);
			assert.equal(sharedSignal.aborted, false, "one consumer's abort leaves the query alive");
			assert.equal(getEventListeners(controller.signal, "abort").length, 0);

			release(parseUsageMarkdown(ACCOUNT_USAGE_TEXT));
			const report = await patient;
			assert.equal(report.groups[0]!.buckets[0]!.remainingFraction, 0.16);
			assert.equal(calls, 1, "both consumers shared one reader call");
			assert.deepEqual(fake.spawns, []);
			assert.equal(getCachedQuota(base), report);
		} finally {
			setCachedQuota(undefined, base);
		}
	});
});

test("fetchQuota: a failed or timed-out extra-account reader is never cached and a retry can succeed", async () => {
	await withFakeAgy(async (fake) => {
		const signals: Array<AbortSignal | undefined> = [];
		const report = parseUsageMarkdown(ACCOUNT_USAGE_TEXT);
		let step = 0;
		// The query timer does not keep a process alive on its own; inside Pi the host does. Node 22 ends the test without it.
		const host = setInterval(() => undefined, 1_000);
		const opts = extraOptions(fake, "reader-failure", {
			readAccountUsage: async (signal?: AbortSignal) => {
				step += 1;
				signals.push(signal);
				if (step === 1) throw new Error("usage peer failed");
				if (step === 2) return await new Promise<never>(() => undefined);
				return report;
			},
		});
		try {
			await assert.rejects(fetchQuota(opts), /usage peer failed/);
			assert.equal(getCachedQuota(opts), undefined);

			await assert.rejects(fetchQuota({ ...opts, timeoutMs: 80 }), /timed out/);
			assert.equal(getCachedQuota(opts), undefined, "a timed-out account usage is not cached");
			assert.equal(signals[1]?.aborted, true, "the reader's own timeout signal is aborted");

			const recovered = await fetchQuota(opts);
			assert.equal(recovered, report);
			assert.equal(step, 3, "the failure was not cached so the next call asked again");
			assert.equal(getCachedQuota(opts), report);
		} finally {
			clearInterval(host);
			setCachedQuota(undefined, opts);
		}
	});
});
