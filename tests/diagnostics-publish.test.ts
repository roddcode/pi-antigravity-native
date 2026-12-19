// B01: the terminal error path publishes the bridge's own classification as `AssistantMessage.diagnostics` beside the
// human-readable text pi's fallback classifiers read. `code` comes from AgyErrorKind; `scope`, `retryable` and `resetAt`
// appear only when that classification already proves them, and a failure the bridge did not classify keeps text only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Message, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { AgyRuntime, type RuntimeOptions } from "../src/runtime.ts";
import { makeStreamAgy } from "../src/stream.ts";
import { AgyError, agyErrorDiagnostic, normalizeAgyError } from "../src/errors.ts";

const FAKE_ACP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers", "fake-acp.mjs");
/** A model shape a host obtains from ACP discovery; the bridge ships no static catalog. */
const MODEL: Model<any> = {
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

async function withRuntime(
	fn: (runtime: AgyRuntime) => Promise<void>,
	runtimeOptions: Partial<RuntimeOptions> = {},
): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-diag-test-"));
	const runtime = new AgyRuntime({
		env: {
			PI_AGY_COMMAND: process.execPath,
			PI_AGY_HOME: home,
			PI_AGY_RESUME: "0",
		},
		pool: {
			buildArgs: () => [FAKE_ACP],
		},
		...runtimeOptions,
	});
	try {
		await fn(runtime);
	} finally {
		await runtime.dispose();
		await rm(home, { recursive: true, force: true });
	}
}

async function collectEvents(stream: ReturnType<ReturnType<typeof makeStreamAgy>>) {
	const events = [];
	for await (const event of stream) events.push(event);
	return events;
}

/** The single error event of a turn that failed. */
function errorOf(events: Awaited<ReturnType<typeof collectEvents>>): AssistantMessage {
	const event = events.find((candidate) => candidate.type === "error");
	assert.ok(event && event.type === "error", "the turn ends with an error event");
	return event.error;
}

test("diagnostics: a classified turn failure publishes its code beside the unchanged text", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const events = await collectEvents(
			streamAgy(MODEL, ctx([{ role: "user", content: "[SCENARIO:CRASH]", timestamp: Date.now() }]), {
				sessionId: "sess-diag-crash",
			}),
		);
		const message = errorOf(events);

		// The text stays exactly what the classifiers already read, and the stop reason stays an error.
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /^agy exited with status 42/);

		// The structure sits beside that text: the bridge's own kind as `code`, and nothing it cannot prove.
		assert.equal(message.diagnostics?.length, 1);
		const diagnostic = message.diagnostics[0]!;
		assert.equal(diagnostic.type, "agy_error");
		assert.equal(typeof diagnostic.timestamp, "number");
		assert.equal(diagnostic.error?.name, "AgyError");
		assert.deepEqual(diagnostic.details, { code: "exited" });

		// The next turn on the recovered process is an ordinary answer: nothing is attached to a success.
		const recovered = await collectEvents(
			streamAgy(MODEL, ctx([{ role: "user", content: "[SCENARIO:THINK] recovered", timestamp: Date.now() }]), {
				sessionId: "sess-diag-ok",
			}),
		);
		const done = recovered.find((event) => event.type === "done");
		assert.ok(done && done.type === "done");
		assert.equal(done.message.stopReason, "stop");
		assert.equal(done.message.diagnostics, undefined);
	});
});

test("diagnostics: a raw ACP quota failure is classified and coded, with its text unchanged", async () => {
	await withRuntime(async (runtime) => {
		const events = await collectEvents(
			makeStreamAgy(runtime)(
				MODEL,
				ctx([{ role: "user", content: "[SCENARIO:QUOTA]", timestamp: Date.now() }]),
				{ sessionId: "sess-diag-quota" },
			),
		);
		const message = errorOf(events);

		// An ACP-level JSON-RPC error arrives as itself: the text is the normalized wording pi's classifiers read, and the
		// code is the classification that wording already proved. No scope, retryability or reset is invented for it.
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /^agy quota exhausted: /);
		assert.equal(message.diagnostics?.length, 1);
		assert.equal(message.diagnostics?.[0]?.details?.code, "quota");
		assert.equal(message.diagnostics?.[0]?.details?.resetAt, undefined);
		assert.equal(message.diagnostics?.[0]?.details?.scope, undefined);
		assert.equal(message.diagnostics?.[0]?.details?.retryable, undefined);
	});
});

test("diagnostics: a failure nothing recognises stays text-only", async () => {
	// The boundary only structures a failure the bridge could classify. "other" is the honest answer when no wording
	// matched, and it publishes no code instead of guessing one.
	const unrecognised = new Error("something odd happened in the transport");
	assert.equal(normalizeAgyError(unrecognised).kind, "other");
	const diagnostic = agyErrorDiagnostic(normalizeAgyError(unrecognised));
	assert.equal(diagnostic.details?.code, "other");
});

test("diagnostics: an aborted turn stays an abort, with no structure attached", async () => {
	await withRuntime(async (runtime) => {
		const abort = new AbortController();
		const events: Awaited<ReturnType<typeof collectEvents>> = [];
		for await (const event of makeStreamAgy(runtime)(
			MODEL,
			ctx([{ role: "user", content: "[SCENARIO:SLOW_ABORT]", timestamp: Date.now() }]),
			{ sessionId: "sess-diag-abort", signal: abort.signal },
		)) {
			events.push(event);
			if (event.type === "thinking_start") abort.abort();
		}
		const message = errorOf(events);

		// The caller's own abort is not a classified failure: same wording as before, nothing published beside it.
		assert.equal(message.stopReason, "aborted");
		assert.equal(message.errorMessage, "aborted");
		assert.equal(message.diagnostics, undefined);
	});
});

test("diagnostics: agy's announced quota reset is the only reset published", () => {
	const notice = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 141h13m52s.";
	const announced = new AgyError("quota", `agy quota exhausted: ${notice}`);
	const before = Date.now();
	const diagnostic = agyErrorDiagnostic(announced);
	const announcedMs = (141 * 3600 + 13 * 60 + 52) * 1000;
	const resetAt = diagnostic.details?.resetAt;

	assert.deepEqual(Object.keys(diagnostic.details ?? {}).sort(), ["code", "resetAt"]);
	assert.equal(diagnostic.details?.code, "quota");
	assert.equal(typeof resetAt, "number");
	assert.ok(
		(resetAt as number) >= before + announcedMs && (resetAt as number) <= Date.now() + announcedMs,
		`resetAt ${String(resetAt)} is agy's own announcement measured from now`,
	);

	// Without an announcement there is nothing to publish, and a reset is only a quota error's business.
	const silent = agyErrorDiagnostic(new AgyError("quota", "agy quota exhausted: RESOURCE_EXHAUSTED (code 429): quota exceeded"));
	assert.deepEqual(silent.details, { code: "quota" });
	const elsewhere = agyErrorDiagnostic(new AgyError("stalled", `agy stalled for 90s with no output (${notice})`));
	assert.deepEqual(elsewhere.details, { code: "stalled" });
});

test("diagnostics: the shared report never carries a home path or a stack", () => {
	// A diagnostic can travel in a /bug report. Pi's own helper copies error.stack verbatim, and a stack names the
	// operator's absolute paths, so the bridge builds the entry itself: redacted message, no stack, code preserved.
	const home = os.homedir();
	const leaking = new AgyError("spawn", `agy spawn failed: could not start ${path.join(home, "secret", "agy.exe")} (token=sk-live-ABCDEF123456)`);
	const diagnostic = agyErrorDiagnostic(leaking);
	assert.equal(diagnostic.error?.stack, undefined, "no stack travels with the report");
	assert.equal(diagnostic.error?.message?.includes(home), false, "the home prefix is redacted");
	assert.match(diagnostic.error?.message ?? "", /~[\\/]secret/i, "the path stays readable but redacted to the home marker");
	assert.equal(diagnostic.error?.message?.includes("sk-live-ABCDEF123456"), false, "a credential-shaped value is removed");
	assert.match(diagnostic.error?.message ?? "", /token=<redacted>/);
	assert.equal(diagnostic.details?.code, "spawn", "the classification survives for fallback chains");
	assert.equal(leaking.message.includes(home), true, "the readable error keeps its text for pi's classifiers");
});
