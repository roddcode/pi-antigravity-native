import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchAccountUsage, parseUsageMarkdown } from "../src/account-usage.ts";
import { AgyRuntime } from "../src/runtime.ts";

const FAKE_USAGE_ACP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers", "fake-usage-acp.mjs");

// The exact /usage Markdown recorded from agy 1.6.4 (see odd/tasks/0.6.0-images-and-quota.md, L2).
const EXACT_USAGE = `### Session
- Context: 0 / 1048576 tokens (0%)
- Total tokens: 0

### Quota
- **Gemini Models**
  - Weekly Limit Remaining: 16% (resets 2026-12-28 13:28 -05)
  - Five Hour Limit Remaining: 100% (resets 2026-12-26 17:01 -05)
- **Claude and GPT models**
  - Weekly Limit Remaining: 87% (resets 2027-01-01 22:03 -05)
  - Five Hour Limit Remaining: 100%`;

interface FakeConfig {
	default?: Record<string, unknown>;
	accounts?: Record<string, Record<string, unknown>>;
	promptLog?: string;
	eventLog?: string;
	invocationLog?: string;
}

interface UsageInfo {
	home: string;
	env: Record<string, string>;
	promptLog: string;
	eventLog: string;
	invocationLog: string;
}

/** Start a runtime whose `agy acp` is the small fake usage peer, with temp state outside the worktree. */
async function withRuntime(
	run: (runtime: AgyRuntime, info: UsageInfo) => Promise<void>,
	config: FakeConfig = {},
): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-account-usage-"));
	await mkdir(path.join(home, "work"), { recursive: true });
	const launcher = `const { pathToFileURL } = require("node:url");\nimport(pathToFileURL(process.env.FAKE_USAGE_ENTRY).href).catch((error) => { console.error(error); process.exit(1); });\n`;
	await writeFile(path.join(home, "work", "acp"), launcher, "utf8");
	const promptLog = path.join(home, "prompts.jsonl");
	const eventLog = path.join(home, "events.jsonl");
	const invocationLog = path.join(home, "invocations.jsonl");
	const configFile = path.join(home, "usage-config.json");
	await writeFile(configFile, JSON.stringify({ promptLog, eventLog, invocationLog, ...config }), "utf8");
	const env = {
		PI_AGY_COMMAND: process.execPath,
		PI_AGY_HOME: home,
		PI_AGY_RESUME: "0",
		PI_AGY_FOLLOW_DIR: "off",
		FAKE_USAGE_ENTRY: FAKE_USAGE_ACP,
		FAKE_USAGE_CONFIG: configFile,
	};
	const runtime = new AgyRuntime({ env, pool: { env: { ...process.env, ...env } } });
	try {
		await run(runtime, { home, env, promptLog, eventLog, invocationLog });
	} finally {
		await runtime.dispose();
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

async function waitForLine(
	file: string,
	predicate: (entry: Record<string, any>) => boolean,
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

test("parseUsageMarkdown: maps the exact agy /usage answer to a QuotaReport below the Quota heading", () => {
	const report = parseUsageMarkdown(EXACT_USAGE, 1234);
	assert.equal(report.source, "reported");
	assert.equal(report.fetchedAt, 1234);
	assert.deepEqual(report.groups.map((group) => group.name), ["Gemini Models", "Claude and GPT models"]);

	const gemini = report.groups[0]!;
	assert.deepEqual(gemini.buckets.map((bucket) => bucket.window), ["weekly", "5h"]);
	assert.equal(gemini.buckets[0]!.remainingFraction, 0.16);
	assert.equal(gemini.buckets[0]!.resetTime, "2026-12-28T18:28:00Z");
	assert.equal(gemini.buckets[1]!.remainingFraction, 1);
	assert.equal(gemini.buckets[1]!.resetTime, "2026-12-26T22:01:00Z");

	const thirdParty = report.groups[1]!;
	assert.deepEqual(thirdParty.buckets.map((bucket) => bucket.window), ["weekly", "5h"]);
	assert.equal(thirdParty.buckets[0]!.remainingFraction, 0.87);
	assert.equal(thirdParty.buckets[0]!.resetTime, "2027-01-02T03:03:00Z");
	assert.equal(thirdParty.buckets[1]!.remainingFraction, 1);
	assert.equal(thirdParty.buckets[1]!.resetTime, undefined);

	for (const bucket of report.groups.flatMap((group) => group.buckets)) {
		if (bucket.resetTime !== undefined) assert.match(bucket.resetTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
	}
});

test("parseUsageMarkdown: 0 and decimals parse, out-of-range and malformed percentages are rejected, never clamped", () => {
	const report = parseUsageMarkdown(`### Quota
- **Gemini Models**
  - Five Hour Limit Remaining: 0%
  - Weekly Limit Remaining: 12.5% (resets 2026-12-28 13:28 UTC)
  - Daily Limit Remaining: 50%
  - Extra Limit Remaining: 101%
- **Broken**
  - Weekly Limit Remaining: -1%
  - Five Hour Limit Remaining: 100.1%
  - Five Hour Limit Remaining: abc%
  - Weekly Limit Remaining: 1e2%
`);
	assert.deepEqual(report.groups.map((group) => group.name), ["Gemini Models", "Broken"]);
	assert.deepEqual(report.groups[0]!.buckets.map((bucket) => bucket.window), ["5h", "weekly"]);
	assert.equal(report.groups[0]!.buckets[0]!.remainingFraction, 0);
	assert.equal(report.groups[0]!.buckets[1]!.remainingFraction, 0.125);
	assert.equal(report.groups[0]!.buckets[1]!.resetTime, "2026-12-28T13:28:00Z");
	assert.deepEqual(report.groups[1]!.buckets, []);

	assert.throws(
		() =>
			parseUsageMarkdown(`### Quota
- **Gemini Models**
  - Five Hour Limit Remaining: 150%
`),
		/no valid quota window/,
	);
	assert.throws(() => parseUsageMarkdown("### Session\n- Total tokens: 0\n"), /Quota/);
	assert.throws(() => parseUsageMarkdown("### Quota\nno groups here\n"), /no quota groups/);

	// Only lines below `### Quota` count: a window above the heading is ignored.
	const scoped = parseUsageMarkdown(`### Session
- **Fake Group**
  - Five Hour Limit Remaining: 5%
### Quota
- **Gemini Models**
  - Weekly Limit Remaining: 40%
`);
	assert.deepEqual(scoped.groups.map((group) => group.name), ["Gemini Models"]);
	assert.deepEqual(scoped.groups[0]!.buckets.map((bucket) => bucket.window), ["weekly"]);
});

test("parseUsageMarkdown: honors numeric offsets and UTC/GMT, treats other abbreviations as local time, omits bad dates", () => {
	const offset = parseUsageMarkdown(`### Quota
- **Gemini Models**
  - Weekly Limit Remaining: 10% (resets 2026-12-28 13:28 +05:30)
  - Five Hour Limit Remaining: 20% (resets 2026-12-28 13:28 +0530)
`);
	assert.equal(offset.groups[0]!.buckets[0]!.resetTime, "2026-12-28T07:58:00Z");
	assert.equal(offset.groups[0]!.buckets[1]!.resetTime, "2026-12-28T07:58:00Z");

	const utc = parseUsageMarkdown(`### Quota
- **Gemini Models**
  - Weekly Limit Remaining: 10% (resets 2026-12-28 13:28 UTC)
  - Five Hour Limit Remaining: 20% (resets 2026-12-28 13:28 GMT)
`);
	assert.equal(utc.groups[0]!.buckets[0]!.resetTime, "2026-12-28T13:28:00Z");
	assert.equal(utc.groups[0]!.buckets[1]!.resetTime, "2026-12-28T13:28:00Z");

	const localIso = (y: number, month: number, day: number, hour: number, minute: number): string =>
		`${new Date(y, month - 1, day, hour, minute, 0, 0).toISOString().slice(0, 19)}Z`;
	const local = parseUsageMarkdown(`### Quota
- **Gemini Models**
  - Weekly Limit Remaining: 10% (resets 2026-12-28 13:28 PST)
  - Five Hour Limit Remaining: 20% (resets 2026-12-28 13:28 CEST)
`);
	assert.equal(local.groups[0]!.buckets[0]!.resetTime, localIso(2026, 12, 28, 13, 28));
	assert.equal(local.groups[0]!.buckets[1]!.resetTime, localIso(2026, 12, 28, 13, 28));

	const unparsable = parseUsageMarkdown(`### Quota
- **Gemini Models**
  - Weekly Limit Remaining: 10% (resets soon)
  - Five Hour Limit Remaining: 20% (resets 2026-13-40 25:61 -05)
`);
	assert.equal(unparsable.groups[0]!.buckets.length, 2);
	assert.equal(unparsable.groups[0]!.buckets[0]!.resetTime, undefined);
	assert.equal(unparsable.groups[0]!.buckets[1]!.resetTime, undefined);
});

test("fetchAccountUsage: announces usage before sending /usage and parses the zero-turn answer", async () => {
	await withRuntime(
		async (runtime, info) => {
			const report = await withDeadline(fetchAccountUsage(runtime), 30_000, "account usage");
			assert.equal(report.source, "reported");
			assert.equal(report.groups[0]!.buckets[0]!.remainingFraction, 0.16);
			assert.equal(report.groups[0]!.buckets[0]!.resetTime, "2026-12-28T18:28:00Z");

			const prompts = await readJsonLines(info.promptLog);
			assert.equal(prompts.length, 1);
			assert.equal(prompts[0]!.text, "/usage");
			assert.equal(prompts[0]!.mode, "ok");

			// The announcement for the leased session arrived before its prompt, even though it was delayed.
			const events = await readJsonLines(info.eventLog);
			const prompt = events.find((event) => event.event === "session/prompt");
			assert.ok(prompt);
			const announcedIndex = events.findIndex(
				(event) => event.event === "available_commands" && event.sessionId === prompt.sessionId,
			);
			const promptIndex = events.findIndex((event) => event.event === "session/prompt" && event.sessionId === prompt.sessionId);
			assert.ok(announcedIndex >= 0 && announcedIndex < promptIndex, "available_commands_update precedes the prompt");
		},
		{ default: { mode: "ok", announceDelayMs: 80 } },
	);
});

test("fetchAccountUsage: without an announced usage command it sends no prompt and fails readably", async () => {
	for (const mode of ["no_command", "other_command"]) {
		await withRuntime(
			async (runtime, info) => {
				await assert.rejects(withDeadline(fetchAccountUsage(runtime), 30_000, `account usage ${mode}`), /announce|\/usage/i);
				assert.deepEqual(await readJsonLines(info.promptLog), [], "no prompt reached agy");
				const events = await readJsonLines(info.eventLog);
				assert.equal(events.some((event) => event.event === "session/prompt"), false);
			},
			{ default: { mode } },
		);
	}
});

test("fetchAccountUsage: spent tokens are noticed in any usage field, and an all-zero usage is not a model turn", async () => {
	for (const usage of [{ inputTokens: 10, outputTokens: 5 }, { totalTokens: 0, cachedReadTokens: 900 }]) {
		await withRuntime(async (runtime) => assert.rejects(fetchAccountUsage(runtime), /model turn/), {
			default: { mode: "model_turn", text: EXACT_USAGE, usage },
		});
	}
	await withRuntime(async (runtime) => assert.equal((await fetchAccountUsage(runtime)).groups.length, 2), {
		default: { mode: "model_turn", text: EXACT_USAGE, usage: { inputTokens: 0, totalTokens: 0 } },
	});
});

test("fetchAccountUsage: a model-turn answer carrying usage tokens is refused instead of published", async () => {
	await withRuntime(
		async (runtime, info) => {
			await assert.rejects(
				withDeadline(fetchAccountUsage(runtime), 30_000, "account usage model turn"),
				/model turn|totalTokens/i,
			);
			const prompts = await readJsonLines(info.promptLog);
			assert.equal(prompts.length, 1);
			assert.equal(prompts[0]!.text, "/usage");
		},
		{ default: { mode: "model_turn", text: EXACT_USAGE, totalTokens: 17 } },
	);
});

test("fetchAccountUsage: any tool call cancels the turn and throws", async () => {
	await withRuntime(
		async (runtime, info) => {
			await assert.rejects(withDeadline(fetchAccountUsage(runtime), 30_000, "account usage tool call"), /tool|run_command/i);
			const prompt = await waitForLine(info.promptLog, (entry) => entry.event === "prompt", "usage prompt");
			assert.equal(prompt.text, "/usage");
			// The caller is told at once; agy writes its own record of the cancel a moment later.
			await waitForLine(info.eventLog, (event) => event.event === "session/cancel" && event.sessionId === prompt.sessionId, "tool-call cancel");
		},
		{ default: { mode: "tool_call" } },
	);
});

test("fetchAccountUsage: abort cancels the ACP turn promptly", async () => {
	await withRuntime(
		async (runtime, info) => {
			const controller = new AbortController();
			const work = fetchAccountUsage(runtime, controller.signal);
			const prompt = await waitForLine(info.promptLog, (entry) => entry.event === "prompt", "usage abort prompt");
			const started = Date.now();
			controller.abort();
			await assert.rejects(withDeadline(work, 15_000, "aborted account usage"), /abort/i);
			assert.ok(Date.now() - started < 10_000, "abort settles promptly");
			await waitForLine(info.eventLog, (event) => event.event === "session/cancel" && event.sessionId === prompt.sessionId, "cancel");
		},
		{ default: { mode: "hang" } },
	);
});

test("fetchAccountUsage: the total timeout cancels and rejects", async () => {
	await withRuntime(
		async (runtime, info) => {
			await runtime.pool.discover(false); // so the time limit measures the turn, not how fast this machine starts a process
			await assert.rejects(withDeadline(fetchAccountUsage(runtime, undefined, 3_000), 30_000, "timed out account usage"), /timed out/i);
			const prompt = await waitForLine(info.promptLog, (entry) => entry.event === "prompt", "usage timeout prompt");
			await waitForLine(info.eventLog, (event) => event.event === "session/cancel" && event.sessionId === prompt.sessionId, "cancel");
		},
		{ default: { mode: "hang" } },
	);
});

test("fetchAccountUsage: an already aborted signal starts nothing", async () => {
	await withRuntime(async (runtime, info) => {
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(fetchAccountUsage(runtime, controller.signal), /abort/i);
		assert.deepEqual(await readJsonLines(info.promptLog), []);
		assert.deepEqual(await readJsonLines(info.invocationLog), []);
	});
});
