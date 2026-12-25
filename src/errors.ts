// Error vocabulary.
//
// Message text is deliberate: pi-fallback-chains (src/classify.ts) and pi-subagents decide between "rotate to the
// next model", "retry" and "stop" by matching phrases in the final error message. The phrasings below are the ones
// those classifiers already know (see evidence/pi-context-coordination.md), and they never contain a bare three-digit
// number that could be misread as an HTTP status.

import type { AssistantMessageDiagnostic } from "@earendil-works/pi-ai";
import { redactForReport } from "./redact.ts";

export type AgyErrorKind =
	| "spawn"
	| "exited"
	| "stalled"
	| "empty"
	| "auth"
	| "quota"
	| "context"
	| "compat"
	| "protocol"
	| "other";

export class AgyError extends Error {
	readonly kind: AgyErrorKind;

	constructor(kind: AgyErrorKind, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "AgyError";
		this.kind = kind;
	}
}

export function describeError(error: unknown): string {
	if (error instanceof Error) {
		let text = error.message || error.name;
		const code = (error as NodeJS.ErrnoException).code;
		if (typeof code === "string" && code.length > 0 && !text.includes(code)) text = `${text} (${code})`;
		const details = extractDataDetails((error as { data?: unknown }).data);
		if (details && !text.includes(details)) text = /^internal error$/i.test(text.trim()) ? details : `${text}: ${details}`;
		if (error instanceof AggregateError && Array.isArray(error.errors) && error.errors.length > 0) {
			const nested = error.errors.map((entry) => describeError(entry)).filter(Boolean).join("; ");
			if (nested && !text.includes(nested)) text = text ? `${text} [${nested}]` : nested;
		}
		return text;
	}
	return typeof error === "string" ? error : JSON.stringify(error);
}

/** Pull human details out of a JSON-RPC error's `data` object (agy hides auth/quota reasons there behind
 *  "Internal error"). Idea from ackneal/pi-agy-bridge's failure extraction (MIT). */
function extractDataDetails(data: unknown, depth = 0): string | undefined {
	if (depth > 4) return undefined;
	if (typeof data === "string") return data.trim() ? data.trim().slice(0, 800) : undefined;
	if (!data || typeof data !== "object") return undefined;
	const record = data as Record<string, unknown>;
	for (const key of ["details", "message", "reason", "error"]) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value.trim().slice(0, 800);
		if (value && typeof value === "object") {
			const nested = extractDataDetails(value, depth + 1);
			if (nested) return nested;
		}
	}
	return undefined;
}

const HARD_QUOTA = /resource_exhausted|\b429\b|quota|usage.?limit/i;
const QUOTA = /resource_exhausted|quota|rate.?limit|usage.?limit|too many requests|\b429\b|exhausted|at capacity/i;
const AUTH = /unauthenticated|not logged in|log ?in\b|sign ?in\b|authentication|auth(?:orization)? required|oauth|credential|permission denied|\b401\b|\b403\b/i;
const CONTEXT = /context.?(?:length|window)|too many tokens|prompt is too long|token limit|exceeds the maximum/i;
/** agy's empty-output hook (recorded on agy 1.5.32, 2026-12-17): "Model produced invalid output. … model output must
 *  contain either output text or tool calls, these cannot both be empty" for each reasoning-only reply it discards, and
 *  "agent executor error: … Output retries exhausted after N attempts" when it gives up. Checked before QUOTA, whose
 *  bare "exhausted" would otherwise park the model as over quota. */
const EMPTY_OUTPUT = /Model produced invalid output|output text or tool calls, these cannot both be empty|Output retries exhausted/i;
/** agy 1.5.21 answers `session/set_config_option` for a retired model with -32602 "Unknown model ID: <id>". */
const UNKNOWN_MODEL = /unknown model id/i;

/** Turn a raw failure (JSON-RPC error, thrown Error) into an AgyError whose message the classifiers understand. */
export function normalizeAgyError(error: unknown): AgyError {
	if (error instanceof AgyError) return error;
	const text = describeError(error).trim() || "unknown error";
	// We stopped the process ourselves (wedge kill, reset, idle stop, reload) while this request was in flight.
	// AcpProcess words that "pi-agy-bridge disposed the agy process (request: ...)", which no classifier knows;
	// report it as the process exit it is so fallback chains and subagents treat it as transient.
	if (/pi-agy-bridge disposed the agy process/.test(text)) {
		return new AgyError("exited", "agy exited with status -1 (agy was stopped by pi-antigravity-native)", { cause: error });
	}
	if (EMPTY_OUTPUT.test(text)) return emptyOutputError();
	if (QUOTA.test(text)) return new AgyError("quota", `agy quota exhausted: ${text}`, { cause: error });
	if (AUTH.test(text)) {
		return new AgyError("auth", `agy authentication required (not logged in); run \`agy\` once to sign in. ${text}`, { cause: error });
	}
	if (CONTEXT.test(text)) return new AgyError("context", `context_length_exceeded: ${text}`, { cause: error });
	// "model not found" is the phrase pi-fallback-chains rotates on; agy's own wording is not in its list.
	if (UNKNOWN_MODEL.test(text)) {
		return new AgyError("other", `agy model not found (retired or not offered on this plan; run \`agy models\`): ${text}`, { cause: error });
	}
	return new AgyError("other", `agy error: ${text}`, { cause: error });
}

/** agy's own retry notice, sent as an ordinary `agent_message_chunk` while it backs off and retries a failed backend
 *  call (recorded on agy 1.5.8 and 1.5.9):
 *  "\n⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n" */
const API_RETRY_NOTICE = /^\r?\n?\u26A0\uFE0F? API error \(attempt (\d+)\): ([^\n]*)\r?\n?$/u;

export interface ApiRetryNotice {
	attempt: number;
	/** The backend error after the colon, e.g. `RESOURCE_EXHAUSTED (code 429): ...`. */
	detail: string;
	/** RESOURCE_EXHAUSTED / 429 / quota / usage limit: reported as a quota exhaustion error if agy gives up. */
	exhausted: boolean;
}

/** Parse one message chunk as agy's retry notice; undefined for anything else (model text). */
export function parseApiRetryNotice(text: string): ApiRetryNotice | undefined {
	const match = API_RETRY_NOTICE.exec(text);
	if (!match) return undefined;
	const detail = match[2].trim();
	return { attempt: Number(match[1]), detail, exhausted: HARD_QUOTA.test(detail) };
}

/** agy reported RESOURCE_EXHAUSTED and the turn was stopped instead of waiting through agy's own retries (~75 s, each
 *  one counting against the same limit). Worded on purpose for both classifiers:
 *  - "quota exceeded" is in pi-ai's non-retryable list, so pi does not pile its own retries on top;
 *  - "quota" / "resource_exhausted" are retryable provider caps for pi-fallback-chains, so it rotates to another model. */
export function exhaustedError(notice: ApiRetryNotice, context: string): AgyError {
	return new AgyError("quota", `agy quota exceeded: Antigravity answered ${notice.detail} (${context})`);
}

/** agy's backend kept failing while the turn had produced nothing (agy 1.5.18 retries silently; the failures are read
 *  from its conversation store). Worded for the classifiers: a 429/RESOURCE_EXHAUSTED/quota/usage-limit one is a quota
 *  (provider cap, rotate); anything else (503 "high demand", "No capacity available for model X") is "unavailable", which
 *  pi-fallback-chains retries on another model, without the words "quota" or "capacity" so siblings stay eligible. */
export function backendFailedError(attempts: number, detail: string, context: string): AgyError {
	const text = detail.replace(/\s+/g, " ").replace(/,?\s*Details: \[\]\s*$/, "").trim().slice(0, 300);
	if (HARD_QUOTA.test(text)) {
		return new AgyError("quota", `agy quota exceeded: Antigravity refused ${attempts} attempts in a row: ${text} (${context})`);
	}
	// "No capacity available for model X" is that one model's problem, but the classifier reads a bare "capacity" as a
	// provider-wide cap and would skip the account's other models. Say it without that word.
	const safe = text.replace(/no capacity available for model (\S+)/gi, "model $1 has no free servers").replace(/\bcapacity\b/gi, "load");
	return new AgyError("other", `agy backend unavailable: Antigravity failed ${attempts} attempts in a row: ${safe} (${context})`);
}

/** The silence guard fired: no ACP traffic for `ms`. `cause` is what agy's own records say it was doing (see
 *  stall-diagnosis.ts), e.g. ` (agy discarded 9 empty model replies)`; the leading words stay the classified ones. */
export function stalledError(ms: number, cause?: string): AgyError {
	const seconds = ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
	return new AgyError("stalled", `agy stalled for ${seconds} with no output${cause ?? ""}`);
}

/** The classifier reads any bare three-digit number from 100 to 599 as an HTTP status, so an exit code of 403 would
 *  look like "Forbidden" and be judged before the `agy exited with status` pattern. Such codes are written as 4.03; the
 *  leading digit still satisfies the pattern. */
function statusText(code: number): string {
	return code >= 100 && code <= 599 ? `${Math.floor(code / 100)}.${String(code % 100).padStart(2, "0")}` : String(code);
}

/** The agy process ended while a turn was running. */
export function exitedError(code: number | null, signal: NodeJS.Signals | null, stderrTail: string): AgyError {
	const status = code === null ? "-1" : statusText(code);
	const via = signal ? ` (signal ${signal})` : "";
	const tail = stderrTail.trim().split(/\r?\n/).slice(-2).join(" | ");
	return new AgyError("exited", `agy exited with status ${status}${via}${tail ? `: ${tail}` : ""}`);
}

/** Does a reply read like agy's own notice rather than model output: a leading warning sign, or quota/login/context wording. */
/** Text that names a quota, sign-in or context failure (agy's notices do; an ordinary answer with a warning sign need not). */
export function namesAgyFailure(text: string): boolean {
	return QUOTA.test(text) || AUTH.test(text) || CONTEXT.test(text);
}

/** agy notices are one short line; a billed reply longer than this is an answer, whatever its first character. */
const NOTICE_MAX_CHARS = 400;
/** A sign-in notice of agy itself names agy or Antigravity; an answer telling the user to sign in somewhere does not. */
const AGY_NAMED = /\b(?:agy|antigravity)\b/i;

/** A billed `end_turn` reply that is agy's failure notice rather than an answer: starts with a warning sign, is short,
 *  and names a quota or context failure, or a sign-in failure that mentions agy/Antigravity. agy 1.5.17 can do billable
 *  thinking first and then send its quota notice, so usage alone cannot tell them apart. Idea from
 *  EstebanForge/pi-antigravity-bridge (quota-notice.ts / auth-state.ts, MIT). */
export function isBilledAgyNotice(text: string): boolean {
	const notice = text.trim();
	if (!notice || notice.length > NOTICE_MAX_CHARS || !/^[\u26A0\u2757\u26D4\uD83D\uDEAB]/u.test(notice)) return false;
	if (QUOTA.test(notice) || CONTEXT.test(notice)) return true;
	return AUTH.test(notice) && AGY_NAMED.test(notice);
}

/** agy can end a turn normally with a backend or executor failure as its whole reply (EstebanForge/pi-extensions#50):
 *  "⚠ NOT_FOUND (code 404): Requested entity was not found." or "⚠ agent executor error: ... Service Unavailable".
 *  Start-anchored, warning sign required, length-capped: these shapes do not occur in real answers. */
const EXECUTOR_NOTICE = /^\s*\u26A0\uFE0F?\s*(?:agent executor error:|([A-Z][A-Z_]+) \(code (\d{3})\):)/u;
const EXECUTOR_NOTICE_MAX_CHARS = 500;
/** Standard gRPC status names and their HTTP mapping as agy prints them. A prose status like HTTP is not one. */
const GRPC_STATUS_CODE: Record<string, string> = {
	CANCELLED: "499",
	UNKNOWN: "500",
	INVALID_ARGUMENT: "400",
	DEADLINE_EXCEEDED: "504",
	NOT_FOUND: "404",
	ALREADY_EXISTS: "409",
	PERMISSION_DENIED: "403",
	RESOURCE_EXHAUSTED: "429",
	FAILED_PRECONDITION: "400",
	ABORTED: "409",
	OUT_OF_RANGE: "400",
	UNIMPLEMENTED: "501",
	INTERNAL: "500",
	UNAVAILABLE: "503",
	DATA_LOSS: "500",
	UNAUTHENTICATED: "401",
};

/** The reply is agy's executor/backend failure notice (see EXECUTOR_NOTICE). */
export function isExecutorNotice(text: string): boolean {
	const notice = text.trim();
	if (notice.length === 0 || notice.length > EXECUTOR_NOTICE_MAX_CHARS) return false;
	const match = EXECUTOR_NOTICE.exec(notice);
	if (!match) return false;
	if (match[1] === undefined) return true;
	return GRPC_STATUS_CODE[match[1]] === match[2];
}

/** gRPC status of a notice, from either shape: "NOT_FOUND (code 404):" or "rpc error: code = NotFound desc = ...",
 *  normalised to SCREAMING_SNAKE ("ResourceExhausted" -> "RESOURCE_EXHAUSTED"). */
function grpcStatus(notice: string): string | undefined {
	const named = EXECUTOR_NOTICE.exec(notice)?.[1];
	if (named) return named;
	const camel = /\bcode\s*=\s*([A-Z][A-Za-z]+)\b/.exec(notice)?.[1];
	return camel?.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();
}

/** gRPC statuses that a retry cannot fix: the request itself is wrong or refers to something gone. */
const PERMANENT_STATUS = new Set(["INVALID_ARGUMENT", "FAILED_PRECONDITION", "OUT_OF_RANGE", "UNIMPLEMENTED", "ALREADY_EXISTS"]);

/** Classify an executor/backend notice. Sign-in, quota and context failures keep the errors a notice reply always got
 *  (a quota stays `agy quota exhausted:`, which fallback chains park per model, not account-wide). A status a retry
 *  cannot fix is reported as a plain `agy error`. Everything else is a transient backend failure that pi retries and
 *  fallback chains rotate on. Neither of the last two quotes agy's text or its status name: either can carry words a
 *  classifier reads differently ("ABORTED" reads as a user abort), and a bare 3-digit code reads as an HTTP status. */
export function executorNoticeError(text: string): AgyError {
	const notice = text.trim().replace(/\s+/g, " ");
	if (EMPTY_OUTPUT.test(notice)) return emptyOutputError();
	const status = grpcStatus(notice);
	if (status === "UNAUTHENTICATED" || status === "PERMISSION_DENIED" || (!status && AUTH.test(notice))) {
		return new AgyError("auth", `agy authentication required (not logged in); run \`agy\` once to sign in. ${notice.slice(0, 300)}`);
	}
	if (status === "RESOURCE_EXHAUSTED" || QUOTA.test(notice)) return new AgyError("quota", `agy quota exhausted: ${notice.slice(0, 300)}`);
	if (CONTEXT.test(notice)) return new AgyError("context", `context_length_exceeded: ${notice.slice(0, 300)}`);
	if (status && PERMANENT_STATUS.has(status)) {
		return new AgyError("other", "agy error: Antigravity rejected the request as invalid (a permanent gRPC status; see the agy log)");
	}
	return new AgyError("other", "agy backend unavailable: Antigravity reported a transient server error; retry");
}

export function looksLikeNotice(text: string): boolean {
	return /^\s*[\u26A0\u2757\u26D4\uD83D\uDEAB]/u.test(text) || QUOTA.test(text) || AUTH.test(text) || CONTEXT.test(text);
}

/** agy reports some failures as an ordinary reply with no model call, for example
 *  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 141h13m52s."
 *  (observed on agy 1.5.3 with no usage field; agy 1.5.17 can emit thinking and nonzero usage before the same warning).
 *  Classify the text like any other failure so quota, login and context problems reach fallback
 *  chains with their words intact; a notice that matches nothing known must still not pass as an answer. */
export function noticeError(text: string): AgyError {
	const notice = text.trim();
	if (QUOTA.test(notice) || AUTH.test(notice) || CONTEXT.test(notice)) return normalizeAgyError(new Error(notice));
	return emptyError(`agy sent a notice instead of an answer: ${notice.slice(0, 300)}`);
}

/** agy discarded the model's reasoning-only replies (see EMPTY_OUTPUT). agy's text is not quoted: it says "exhausted". */
export function emptyOutputError(): AgyError {
	return emptyError("Antigravity discarded the model's replies because they held reasoning only, with no text and no tool call");
}

export function emptyError(detail: string): AgyError {
	return new AgyError("empty", `agy returned success but produced no model output: ${detail}`);
}

/** agy announces a plan reset inside its notice text, for example "Resets in 141h13m52s." (see noticeError). Only that
 *  announcement is read: a quota error without one publishes no reset, and no reset is ever assumed. */
const RESET_ANNOUNCEMENT = /\bResets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i;

/** The reset agy announced, as an epoch timestamp; undefined when it announced none. */
function announcedResetAt(message: string, now: number): number | undefined {
	const match = RESET_ANNOUNCEMENT.exec(message);
	if (!match) return undefined;
	const [, hours, minutes, seconds] = match;
	if (hours === undefined && minutes === undefined && seconds === undefined) return undefined;
	const announced = (Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1000;
	return announced > 0 ? now + announced : undefined;
}

/** The structured form of a failure for `AssistantMessage.diagnostics`, published beside the text pi's classifiers read.
 *  `code` is the AgyErrorKind this failure was already classified with. The optional fields carry only what that
 *  classification proves: today, agy's own reset announcement on a quota error. `scope` and `retryable` have no evidence
 *  behind them here, so they are never emitted, and a reset is never synthesized.
 *
 *  Privacy boundary: this diagnostic can travel in a `/bug` report, so it carries the redacted message and no stack. Pi's
 *  `createAssistantMessageDiagnostic` copies `error.stack` verbatim, and a stack from this process names the operator's
 *  absolute paths; the readable `errorMessage` keeps the full text because pi's fallback classifiers match on it. */
export function agyErrorDiagnostic(error: AgyError): AssistantMessageDiagnostic {
	const resetAt = error.kind === "quota" ? announcedResetAt(error.message, Date.now()) : undefined;
	return {
		type: "agy_error",
		timestamp: Date.now(),
		error: { name: error.name, message: redactForReport(error.message) },
		details: { code: error.kind, ...(resetAt === undefined ? {} : { resetAt }) },
	};
}
