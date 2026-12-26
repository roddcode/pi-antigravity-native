import test from "node:test";
import assert from "node:assert/strict";
import { preferredStartupModel, recoverStartupModel, type RecoveryHost } from "../src/model-recovery.ts";

// Pi can pick the startup model before its first availability pass for an extension provider has landed (two overlapping
// refreshes, the awaited one is discarded). The session then starts as unknown/unknown although the saved default works.
const wanted = { provider: "agy", id: "gemini-4-neon", thinkingLevel: "low" as const };

function host(overrides: Partial<RecoveryHost> = {}) {
	const calls: string[] = [];
	const base: RecoveryHost = {
		current: () => ({ provider: "unknown", id: "unknown" }),
		find: (provider, id) => ({ provider, id }) as never,
		setModel: async (model) => {
			calls.push(`${model.provider}/${model.id}`);
			return true;
		},
		setThinkingLevel: (level) => void calls.push(level),
	};
	return { calls, host: { ...base, ...overrides } };
}
const fast = { timeoutMs: 200, pollMs: 5 };

test("model recovery: a session that started without a model gets the preferred one and its thinking level", async () => {
	const { calls, host: h } = host();
	assert.equal(await recoverStartupModel(h, wanted, fast), true);
	assert.deepEqual(calls, ["agy/gemini-4-neon", "low"]);
	const missing = host({ current: () => undefined });
	assert.equal(await recoverStartupModel(missing.host, wanted, fast), true);
});

test("model recovery: it waits until Pi accepts the provider", async () => {
	let attempts = 0;
	const { host: h } = host({ setModel: async () => ++attempts >= 3 });
	assert.equal(await recoverStartupModel(h, wanted, fast), true);
	assert.equal(attempts, 3);
});

test("model recovery: a session that has a model, now or while waiting, is never changed", async () => {
	const chosen = host({ current: () => ({ provider: "anthropic", id: "claude" }) });
	assert.equal(await recoverStartupModel(chosen.host, wanted, fast), false);
	assert.deepEqual(chosen.calls, []);
	let reads = 0;
	const later = host({ find: () => undefined, current: () => (++reads < 3 ? undefined : { provider: "openai", id: "gpt" }) });
	assert.equal(await recoverStartupModel(later.host, wanted, fast), false);
	assert.deepEqual(later.calls, []);
});

test("model recovery: it gives up at the deadline and stops when the session is replaced", async () => {
	const never = host({ find: () => undefined });
	assert.equal(await recoverStartupModel(never.host, wanted, fast), false);
	const controller = new AbortController();
	controller.abort();
	const replaced = host();
	assert.equal(await recoverStartupModel(replaced.host, wanted, { ...fast, signal: controller.signal }), false);
	assert.deepEqual(replaced.calls, []);
});

test("model recovery: a resumed session's own model wins over the default, and other providers are left alone", () => {
	const change = (provider: string, modelId: string) => ({ type: "model_change", provider, modelId });
	const saved = { provider: "agy", id: "gemini-4-neon", thinkingLevel: "low" as const };
	assert.deepEqual(preferredStartupModel([], saved), saved);
	assert.deepEqual(preferredStartupModel([change("agy", "gemini-helium"), change("unknown", "unknown")], saved), { provider: "agy", id: "gemini-helium" });
	assert.equal(preferredStartupModel([change("anthropic", "claude")], saved), undefined);
	assert.equal(preferredStartupModel([], { provider: "anthropic", id: "claude" }), undefined);
	assert.equal(preferredStartupModel([], undefined), undefined);
	assert.deepEqual(preferredStartupModel([], { provider: "agy-work", id: "x" }), { provider: "agy-work", id: "x" });
});
