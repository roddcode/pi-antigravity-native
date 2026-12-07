import test from "node:test";
import assert from "node:assert/strict";
import {
	parseQuotaJson,
	selectQuotaGroup,
	buildQuotaHeaders,
	formatQuotaReport,
	formatQuotaStatus,
	toGentleUsage,
	createGentleUsageSource,
	GENTLE_USAGE_SOURCE_EVENT,
	GENTLE_USAGE_SOURCE_SCHEMA,
	QuotaAlertTracker,
} from "../src/quota.ts";
import { detectHost, isGentleShellHost, sanitizePath } from "../src/doctor.ts";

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
	assert.throws(() => parseQuotaJson("not json"));
	assert.throws(() => parseQuotaJson(JSON.stringify({ status: "ERROR", command: { name: "usage", data: { groups: [] } } })));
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
	assert.equal(isGentleShellHost({}), false);
	assert.equal(sanitizePath("C:\\Users\\Alice\\.pi\\agent\\state", "C:\\Users\\Alice"), "~/.pi/agent/state");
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
