import test from "node:test";
import assert from "node:assert/strict";
import { parseQuotaJson, selectQuotaGroup, buildQuotaHeaders, formatQuotaReport } from "../src/quota.ts";
import { detectHost, sanitizePath } from "../src/doctor.ts";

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

test("doctor helpers: detectHost and sanitizePath redact home paths", () => {
	assert.equal(detectHost("rpc", { PI_CODING_AGENT_DIR: "C:\\Users\\Alice\\.gentle-shell\\agent" }), "Gentle Shell Desktop (RPC)");
	assert.equal(detectHost("tui", { PI_CODING_AGENT_DIR: "C:\\Users\\Alice\\.gentle-shell\\agent" }), "Gentle Shell (tui)");
	assert.equal(detectHost("rpc", {}), "Pi (RPC)");
	assert.equal(sanitizePath("C:\\Users\\Alice\\.pi\\agent\\state", "C:\\Users\\Alice"), "~/.pi/agent/state");
});
