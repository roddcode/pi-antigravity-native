import test from "node:test";
import assert from "node:assert/strict";
import {
	describeError,
	executorNoticeError,
	isBilledAgyNotice,
	isExecutorNotice,
	normalizeAgyError,
	parseApiRetryNotice,
	stalledError,
} from "../src/errors.ts";

test("errors: agy empty-output exhaustion is a retryable empty answer, not quota", () => {
	const invalid = normalizeAgyError(new Error("Model produced invalid output: model output must contain either output text or tool calls, these cannot both be empty"));
	assert.equal(invalid.kind, "empty");
	const exhausted = normalizeAgyError(new Error("agent executor error: Output retries exhausted after 5 attempts"));
	assert.equal(exhausted.kind, "empty");
	assert.match(exhausted.message, /no model output/);
	assert.equal(/quota/i.test(exhausted.message), false);
	const quota = normalizeAgyError(new Error("RESOURCE_EXHAUSTED (code 429): quota exceeded"));
	assert.equal(quota.kind, "quota");
});

test("errors: rolling usage-limit retry notices and backend failures classify as quota", () => {
	const notice = parseApiRetryNotice("\n⚠ API error (attempt 1): 5-hour usage limit reached for this model.\n");
	assert.ok(notice);
	assert.equal(notice.exhausted, true);
	const quota = normalizeAgyError(new Error("Your 5-hour usage limit reached for Gemini"));
	assert.equal(quota.kind, "quota");
});

test("errors: billed answers starting with a warning stay answers; short agy notices fail", () => {
	assert.equal(isBilledAgyNotice("⚠️ Back up your files first."), false);
	assert.equal(isBilledAgyNotice(`⚠ ${"x".repeat(500)} quota`), false);
	assert.equal(isBilledAgyNotice("⚠ Individual quota reached. Please upgrade your subscription. Resets in 3h."), true);
	assert.equal(isBilledAgyNotice("⚠ Sign in to the portal first."), false, "an answer telling the user to sign in is not agy's notice");
	assert.equal(isBilledAgyNotice("⚠ agy authentication required (not logged in)."), true);
});

test("errors: executor notices classify transient, quota and permanent failures", () => {
	const transient = "⚠ NOT_FOUND (code 404): Requested entity was not found.";
	assert.equal(isExecutorNotice(transient), true);
	const failure = executorNoticeError(transient);
	assert.equal(failure.kind, "other");
	assert.match(failure.message, /agy backend unavailable/);
	assert.equal(/quota/i.test(failure.message), false);

	const quota = executorNoticeError("⚠ RESOURCE_EXHAUSTED (code 429): quota exceeded");
	assert.equal(quota.kind, "quota");

	const permanent = executorNoticeError("⚠ INVALID_ARGUMENT (code 400): bad request");
	assert.equal(permanent.kind, "other");
	assert.match(permanent.message, /agy error: Antigravity rejected/);

	assert.equal(isExecutorNotice("⚠️ Back up your files first."), false);
	assert.equal(
		isExecutorNotice("⚠ HTTP (code 404): the requested page was not found. Check the URL and retry."),
		false,
		"a prose status is not a gRPC executor notice",
	);
	assert.equal(isExecutorNotice("⚠ NOT_FOUND (code 500): inconsistent status code"), false, "status and code must match");
	assert.equal(isExecutorNotice("The page said ⚠ NOT_FOUND (code 404): Requested entity was not found."), false);
	assert.equal(isExecutorNotice("⚠ agent executor error: Output retries exhausted after 5 attempts"), true);
});

test("errors: stalled error keeps its classifiable prefix when a cause is appended", () => {
	const plain = stalledError(120_000);
	assert.equal(plain.message, "agy stalled for 120s with no output");
	const diagnosed = stalledError(120_000, " (agy discarded 2 empty model replies)");
	assert.match(diagnosed.message, /^agy stalled for 120s with no output \(agy discarded 2 empty model replies\)$/);
});

test("errors: JSON-RPC data details are extracted and classified", () => {
	const error = new Error("Internal error") as Error & { data?: unknown };
	error.data = { details: { message: "RESOURCE_EXHAUSTED (code 429): quota exceeded" } };
	const described = describeError(error);
	assert.match(described, /RESOURCE_EXHAUSTED/);
	assert.equal(normalizeAgyError(error).kind, "quota");
});

test("errors: AggregateError nests details and errno codes are preserved", () => {
	const nested = new Error("502 UNAVAILABLE backend");
	const aggregate = new AggregateError([nested], "transport failed") as AggregateError & { data?: unknown };
	assert.match(describeError(aggregate), /502 UNAVAILABLE/);
	const enoent = new Error("spawn failed") as NodeJS.ErrnoException;
	enoent.code = "ENOENT";
	assert.match(describeError(enoent), /ENOENT/);
});
