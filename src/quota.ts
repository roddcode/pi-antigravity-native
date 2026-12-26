// Subscription quota for one Antigravity account. The default Google account uses the free `agy usage --json`
// subcommand: measured on agy 1.5.25 it runs no turn (`num_turns: 0`, `total_tokens: 0`) and still answers while the
// quota is exhausted. An extra Google account has its own `--gemini-dir` and token storage, which `agy usage` cannot
// address (it rejects `--gemini-dir`); it reads its own quota with `/usage` over its own `agy acp` process through an
// injected reader (see src/account-usage.ts), gated on agy announcing the command and refused if a model turn or tool
// call answers. An API-key account has no subscription quota. Returns per-group 5h and weekly remaining fractions +
// reset timestamps. Cached with a short TTL and deduplicated across concurrent calls, keyed per account and mode.
//
// A report describes exactly one account; no account's numbers are ever published under another account or mode.

import { spawn, type ChildProcess } from "node:child_process";
import { findAgyCommand } from "./acp/command.ts";
import { terminateProcessTree, trackSpawnedIdentity } from "./acp/process-tree.ts";
import { withoutApiKeys, type AuthMode } from "./accounts.ts";

export const QUOTA_TIMEOUT_MS = 20_000;
export const QUOTA_CACHE_TTL_MS = 120_000;
const QUOTA_MAX_BYTES = 1024 * 1024;

export interface QuotaBucket {
	id?: string;
	name: string;
	description?: string;
	disabled?: boolean;
	window: string;
	remainingFraction: number;
	resetTime?: string;
}

export interface QuotaGroup {
	name: string;
	description?: string;
	buckets: QuotaBucket[];
}

export interface QuotaReport {
	source: "reported";
	/** Which reader produced the report when it is not the default `agy usage --json` subcommand. */
	sourceLabel?: string;
	fetchedAt: number;
	groups: QuotaGroup[];
}

type JsonObj = Record<string, unknown>;

const asObj = (v: unknown): JsonObj | undefined =>
	v !== null && typeof v === "object" && !Array.isArray(v) ? (v as JsonObj) : undefined;
const asStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asNum = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** A remaining fraction as the source contract defines it: a finite number in [0, 1]. A value outside that domain is
 *  not a quota, so it is rejected instead of clamped: clamping turned a negative into a false "exhausted" (0) and 2.5
 *  into a false "untouched" (1). A window that carries no valid fraction is not published at all. */
function quotient(v: unknown): number | undefined {
	const n = asNum(v);
	return n !== undefined && n >= 0 && n <= 1 ? n : undefined;
}

function firstStr(o: JsonObj, keys: readonly string[]): string | undefined {
	for (const k of keys) {
		const v = asStr(o[k]);
		if (v !== undefined) return v;
	}
	return undefined;
}

function parseBucket(v: unknown): QuotaBucket | undefined {
	const o = asObj(v);
	if (!o) return undefined;
	const remaining = quotient(o.remaining_fraction) ?? quotient(o.remainingFraction) ?? quotient(o.remaining);
	const name = firstStr(o, ["name", "id"]);
	if (remaining === undefined || name === undefined) return undefined;
	const resetRaw = firstStr(o, ["reset_time", "resetTime"]);
	// agy emits Unix epoch (1970-01-01T00:00:00Z) when a bucket is untouched (100%).
	const resetTime = resetRaw && !resetRaw.startsWith("1970-01-01") ? resetRaw : undefined;
	return {
		id: asStr(o.id),
		name,
		description: asStr(o.description),
		disabled: o.disabled === true,
		window: firstStr(o, ["window"]) ?? "unknown",
		remainingFraction: remaining,
		resetTime,
	};
}

function parseGroup(v: unknown): QuotaGroup | undefined {
	const o = asObj(v);
	if (!o) return undefined;
	const name = asStr(o.name);
	if (name === undefined) return undefined;
	const buckets = Array.isArray(o.buckets)
		? o.buckets.map(parseBucket).filter((b): b is QuotaBucket => b !== undefined)
		: [];
	return { name, description: asStr(o.description), buckets };
}

/** Parse `agy usage --json` stdout into a typed QuotaReport. */
export function parseQuotaJson(text: string, now = Date.now()): QuotaReport {
	const trimmed = text.trim();
	// Tolerate leading non-JSON lines (e.g., startup warnings) by locating the last JSON line if needed.
	let payload: JsonObj | undefined;
	try {
		payload = asObj(JSON.parse(trimmed));
	} catch {
		const lines = trimmed.split(/\r?\n/).reverse();
		for (const line of lines) {
			const s = line.trim();
			if (!s.startsWith("{")) continue;
			try {
				payload = asObj(JSON.parse(s));
				if (payload) break;
			} catch {
				/* keep scanning */
			}
		}
	}
	if (!payload) throw new Error("agy usage --json did not return valid JSON");
	const inner = payload.event !== undefined ? asObj(payload.result) : payload;
	if (!inner) throw new Error("agy usage --json envelope carried no result object");
	const status = (firstStr(inner, ["status"]) ?? "").toUpperCase();
	if (status !== "" && status !== "SUCCESS" && status !== "OK") {
		throw new Error(`agy usage --json reported status ${status}`);
	}
	const command = asObj(inner.command);
	if (!command || command.name !== "usage") {
		throw new Error("payload is not an agy usage --json command result");
	}
	const data = asObj(command.data) ?? asObj(inner.data);
	const rawGroups = data && Array.isArray(data.groups) ? data.groups : undefined;
	if (!rawGroups) throw new Error("no quota groups in agy usage --json payload");
	const groups = rawGroups.map(parseGroup).filter((g): g is QuotaGroup => g !== undefined);
	if (groups.length === 0) throw new Error("no quota groups returned");
	// A report must carry at least one window from the valid domain. An invalid-only payload is a failed query, not a
	// snapshot: caching it would publish an empty answer, and a window that only exists because a bad value was clamped
	// would misreport the account as exhausted or untouched.
	if (!groups.some((group) => group.buckets.length > 0)) throw new Error("agy usage --json returned no valid quota window");
	return { source: "reported", fetchedAt: now, groups };
}

function cleanEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
	// A Google-login quota query must not see an API key from the environment: agy would use the key and describe the
	// key's project, not the account that serves turns. `withoutApiKeys` drops every letter case, because Windows
	// environment names are case-insensitive and `gemini_api_key` would reach agy as GEMINI_API_KEY.
	// FILE_STORAGE_ENV is deliberately NOT added here: that marker is what makes agy swap the keyring for a
	// per-directory token file (the extra-account path), and this query must read the default account's own login.
	return withoutApiKeys({ ...process.env, ...extra });
}

export interface QuotaSpawnOptions {
	stdio: ["ignore", "pipe", "pipe"];
	env: NodeJS.ProcessEnv;
	windowsHide: boolean;
	/** POSIX: lead a new process group so timeout teardown reaches agy's helpers. */
	detached: boolean;
}

/** Replacement for `child_process.spawn`; tests drive a fake CLI through it. */
export type QuotaSpawn = (executable: string, args: string[], options: QuotaSpawnOptions) => ChildProcess;

const defaultSpawn: QuotaSpawn = (executable, args, options) => spawn(executable, args, options);

export interface FetchQuotaOptions {
	command?: string;
	/** Account identity, never an agy flag: absent for the default (keyring) account, the extra account's own state
	 *  dir otherwise. `agy usage --json` rejects `--gemini-dir`, so this value separates accounts in the cache and
	 *  tells the reader path apart from the default keyring query. */
	geminiDir?: string;
	/** The account's sign-in mode. Omitted means Google, the only mode a subscription report can describe. */
	authMode?: AuthMode;
	/** The Google account expected behind an extra account. Part of the identity: after a new sign-in, a report of the
	 *  previous Google account must not answer. */
	email?: string;
	/** Reads an extra Google account's own `/usage` over its own `agy acp` runtime, instead of spawning `agy usage`.
	 *  Only consulted when `geminiDir` is set and `authMode` is Google. */
	readAccountUsage?: (signal?: AbortSignal) => Promise<QuotaReport>;
	env?: Record<string, string>;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Test seam: replaces `child_process.spawn` with a fake CLI. */
	spawn?: QuotaSpawn;
}

/** Why this account's subscription quota cannot be reported, or undefined when a reader or the free subcommand
 *  describes it.
 *
 *  `agy usage --json` always reads the machine's default Google sign-in from agy's keyring. An extra Google account
 *  needs its own `/usage` reader (its own agy process with `--gemini-dir`); without one its report would be the
 *  default account's quota wearing its name. An API-key account is a different ACP auth method with no subscription
 *  quota at all, with or without a reader. */
export function quotaUnavailableReason(opts: FetchQuotaOptions = {}): string | undefined {
	if ((opts.authMode ?? "google") === "api-key") {
		return "an API-key account has no subscription quota; `agy usage --json` would report the machine's default Google login instead";
	}
	if (opts.geminiDir && typeof opts.readAccountUsage !== "function") {
		return "`agy usage --json` cannot be scoped to an extra account (it accepts no --gemini-dir), so its report would describe the machine's default Google login";
	}
	return undefined;
}

const cacheByKey = new Map<string, QuotaReport>();
const inflightByKey = new Map<string, Promise<QuotaReport>>();
/** Initiation order of quota queries and of deliberate cache writes. The cache key ignores the extra env and the budget
 *  (the query key does not), so two queries for one account can be in flight together and finish in either order. */
let querySeq = 0;
const lastWriteSeqByKey = new Map<string, number>();

/** Everything that decides which account a report belongs to (command, account, sign-in mode). One account's report
 *  can never answer another account's request, including the other sign-in mode of the same account. */
function cacheKey(opts: FetchQuotaOptions): string {
	return `${opts.command ?? "agy"}::${opts.geminiDir ?? "default"}::${opts.authMode ?? "google"}::${opts.email?.toLowerCase() ?? ""}`;
}

/** Do two requests describe the same account and sign-in mode? A report fetched for one identity must never be
 *  published for another: the default account can change mode while a query is in flight. */
export function sameQuotaIdentity(a: FetchQuotaOptions, b: FetchQuotaOptions): boolean {
	return cacheKey(a) === cacheKey(b);
}

/** Write a query's report only when no newer write happened for the same identity. The order that counts is when the
 *  query started, not when it finished: a slow older query must not overwrite a snapshot a newer query already wrote.
 *
 *  A newer query that fails writes nothing and does not invalidate the last valid snapshot either (a failed newer
 *  attempt leaves the previous answer standing, subject to the normal TTL). That failure is reported to the caller that
 *  started it; the cache keeps the newest successful write. */
function writeReportIfNewest(key: string, report: QuotaReport, startedAt: number): void {
	if (startedAt < (lastWriteSeqByKey.get(key) ?? 0)) return;
	lastWriteSeqByKey.set(key, startedAt);
	cacheByKey.set(key, report);
}

export function getCachedQuota(opts: FetchQuotaOptions = {}, maxAgeMs = QUOTA_CACHE_TTL_MS): QuotaReport | undefined {
	if (quotaUnavailableReason(opts)) return undefined;
	const report = cacheByKey.get(cacheKey(opts));
	if (!report) return undefined;
	if (Date.now() - report.fetchedAt > maxAgeMs) return undefined;
	return report;
}

export function setCachedQuota(report: QuotaReport | undefined, opts: FetchQuotaOptions = {}): void {
	// An unaddressable account has no report to store; a stale one must never be resurrected for it either.
	if (report && quotaUnavailableReason(opts)) return;
	const key = cacheKey(opts);
	// A deliberate write or delete is newer than every query already running, so none of them may undo it.
	lastWriteSeqByKey.set(key, ++querySeq);
	if (report) cacheByKey.set(key, report);
	else cacheByKey.delete(key);
}

/** Everything that can change the answer (the account identity above plus the extra environment the CLI sees) and
 *  the timeout that bounds it. A caller never joins a query whose answer or budget would differ, so two callers with
 *  the same key share exactly one spawn. The caller's signal is deliberately NOT part of the key: one consumer's
 *  abort must not cancel the query another consumer is waiting for. */
function queryKey(opts: FetchQuotaOptions): string {
	const env = opts.env
		? Object.keys(opts.env)
				.sort()
				.map((name) => `${name}=${opts.env?.[name] ?? ""}`)
				.join(",")
		: "";
	return `${cacheKey(opts)}::${env}::${opts.timeoutMs ?? QUOTA_TIMEOUT_MS}`;
}

function abortError(): Error {
	const error = new Error("quota query aborted");
	error.name = "AbortError";
	return error;
}

/** One consumer's abortable view of a shared result. Aborting it rejects only this caller: the query itself is not tied
 *  to any single caller's signal, so a pi session that cancels its status refresh cannot fail another session's. */
function abortableView<T>(shared: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return shared;
	if (signal.aborted) return Promise.reject(abortError());
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => {
			signal.removeEventListener("abort", onAbort);
			reject(abortError());
		};
		signal.addEventListener("abort", onAbort, { once: true });
		shared.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

async function runAccountUsage(
	opts: FetchQuotaOptions,
	read: (signal?: AbortSignal) => Promise<QuotaReport>,
): Promise<QuotaReport> {
	const timeoutMs = opts.timeoutMs ?? QUOTA_TIMEOUT_MS;
	const controller = new AbortController();
	const timedOutError = new Error(`account usage timed out after ${timeoutMs}ms`);
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort(timedOutError);
			reject(timedOutError);
		}, timeoutMs);
		timer.unref();
	});
	try {
		// The shared query owns this timeout signal; no individual consumer's signal is ever passed to the reader.
		const report = await Promise.race([read(controller.signal), timeout]);
		return report.sourceLabel === undefined ? { ...report, sourceLabel: "/usage in the account's own agy" } : report;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function runQuery(opts: FetchQuotaOptions): Promise<QuotaReport> {
	if (opts.geminiDir && (opts.authMode ?? "google") === "google" && opts.readAccountUsage) {
		return runAccountUsage(opts, opts.readAccountUsage);
	}
	const command = opts.command ?? "agy";
	const exe = await findAgyCommand(command);
	if (!exe) throw new Error(`agy executable not found (${command})`);
	// Free subcommand: no turn, no tokens, and it answers while the quota is exhausted.
	const args = ["usage", "--json"];
	const timeoutMs = opts.timeoutMs ?? QUOTA_TIMEOUT_MS;
	// POSIX: own process group, so the timeout teardown reaches agy's helpers (see terminateProcessTree). Windows
	// tears down the tree with taskkill /T and `detached` there would only separate the console.
	const isolateProcessGroup = process.platform !== "win32";

	const stdout = await new Promise<string>((resolve, reject) => {
		const child = (opts.spawn ?? defaultSpawn)(exe, args, {
			stdio: ["ignore", "pipe", "pipe"],
			env: cleanEnv(opts.env),
			windowsHide: true,
			detached: isolateProcessGroup,
		});
		// Identity at spawn time: after an exit, teardown may re-signal the PID only if it still proves this image.
		trackSpawnedIdentity(child, exe);
		let out = "";
		let err = "";
		let settled = false;
		let timer: NodeJS.Timeout | undefined;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			fn();
		};
		timer = setTimeout(() => {
			// The whole tree, not child.kill(): agy starts helpers. POSIX signals the group this spawn created; on
			// Windows only taskkill /T /F (with the identity check inside the helper) reaps them. Teardown also
			// destroys the stdio it owns.
			void terminateProcessTree(child, { posixGroup: isolateProcessGroup });
			finish(() => reject(new Error(`agy usage timed out after ${timeoutMs}ms`)));
		}, timeoutMs);
		timer.unref();

		child.stdout?.on("data", (chunk: Buffer) => {
			if (out.length < QUOTA_MAX_BYTES) out += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (err.length < 16_384) err += chunk.toString("utf8");
		});
		child.on("error", (e) => finish(() => reject(e)));
		child.on("close", (code, signal) => {
			// Process status wins: a well-formed payload on stdout never excuses a failed run.
			if (code !== 0) {
				const status = code !== null ? `code ${code}` : `signal ${signal ?? "?"}`;
				const detail = err.trim() ? `: ${err.trim().slice(0, 200)}` : "";
				finish(() => reject(new Error(`agy usage exited with ${status}${detail}`)));
				return;
			}
			finish(() => resolve(out));
		});
	});

	return parseQuotaJson(stdout);
}

/** Fetch live subscription quota for one account: the default's free `agy usage --json`, or an extra Google
 *  account's own `/usage` reader. Deduplicates concurrent queries for the same query key; each caller keeps its own
 *  abortable view. */
export async function fetchQuota(opts: FetchQuotaOptions = {}): Promise<QuotaReport> {
	const unavailable = quotaUnavailableReason(opts);
	if (unavailable) throw new Error(`quota unavailable: ${unavailable}`);
	// Before anything else: a caller that already gave up must not spawn, join an in-flight query or fill the cache.
	if (opts.signal?.aborted) throw abortError();

	const key = queryKey(opts);
	let shared = inflightByKey.get(key);
	if (!shared) {
		// Captured before the query runs: initiation order decides which report may replace which snapshot.
		const startedAt = ++querySeq;
		const created = runQuery(opts).then((report) => {
			// Only a successful query updates the cache: a failed, timed-out or unparsable run never poisons the TTL.
			writeReportIfNewest(cacheKey(opts), report, startedAt);
			return report;
		});
		shared = created;
		inflightByKey.set(key, created);
		const cleanup = () => {
			if (inflightByKey.get(key) === created) inflightByKey.delete(key);
		};
		void created.then(cleanup, cleanup);
	}
	return abortableView(shared, opts.signal);
}

/** Pick the quota group matching a model id (Claude/GPT vs Gemini). An unmatched family is unavailable: another
 *  family's buckets (typically a depleted Gemini group on a Claude turn) would describe the wrong quota. */
export function selectQuotaGroup(report: QuotaReport, modelId?: string): QuotaGroup | undefined {
	if (report.groups.length === 0) return undefined;
	if (!modelId) return report.groups[0];
	const lower = modelId.toLowerCase();
	const isThirdParty = lower.includes("claude") || lower.includes("gpt");
	return report.groups.find((g) => {
		const gLower = g.name.toLowerCase();
		return isThirdParty ? gLower.includes("claude") || gLower.includes("gpt") : gLower.includes("gemini");
	});
}

/** Round a remaining fraction for display only. Every decision above (severity, limitReached, reset choice) reads the
 *  exact fraction; here a bucket with any quota left renders at least 1% remaining and at most 99% used, so 0.4%
 *  cannot look exhausted and the chip and the usage snapshot always add up to 100. Only an exact zero renders 0%. */
function remainingPercent(fraction: number): number {
	if (fraction <= 0) return 0;
	return Math.max(1, Math.min(100, Math.round(fraction * 100)));
}

/** Build HTTP-style telemetry headers for Pi's `options.onResponse` hook. */
export function buildQuotaHeaders(report: QuotaReport | undefined, modelId?: string): Record<string, string> {
	const headers: Record<string, string> = {
		"x-provider": "antigravity-native",
		"x-antigravity-transport": "acp",
	};
	if (!report) return headers;
	const group = selectQuotaGroup(report, modelId);
	if (!group) return headers;
	for (const b of group.buckets) {
		if (b.disabled) continue;
		const pct = remainingPercent(b.remainingFraction);
		const key = `x-antigravity-quota-${b.window}`;
		headers[key] = String(pct);
		if (b.resetTime) headers[`${key}-reset`] = b.resetTime;
		if (b.window === "5h" && !headers["x-ratelimit-remaining"]) {
			headers["x-ratelimit-remaining"] = String(pct);
			if (b.resetTime) headers["x-ratelimit-reset"] = b.resetTime;
		}
	}
	return headers;
}

/** Render a concise, sanitized human-readable quota report for `/agy-native quota`. */
export function formatQuotaReport(report: QuotaReport, label = "agy"): string {
	const source = report.sourceLabel ?? "agy usage --json";
	const lines = [`pi-antigravity-native quota · ${label} (reported by ${source})`];
	for (const g of report.groups) {
		lines.push(`  ${g.name}`);
		for (const b of g.buckets) {
			if (b.disabled) continue;
			const pct = remainingPercent(b.remainingFraction);
			const reset = b.resetTime ? ` · resets ${b.resetTime}` : "";
			lines.push(`    ${b.window.padEnd(7)} ${String(pct).padStart(3)}% remaining${reset}`);
		}
	}
	return lines.join("\n");
}

export const QUOTA_LOW_THRESHOLD_PCT = 20;

export type QuotaSeverity = "ok" | "low" | "exhausted";

export interface QuotaStatusSnapshot {
	text: string;
	severity: QuotaSeverity;
	groupName: string;
	fiveHourPct?: number;
	weeklyPct?: number;
	resetTime?: string;
}

function shortGroupLabel(name: string): string {
	const lower = name.toLowerCase();
	if (lower.includes("claude") || lower.includes("gpt")) return "claude/gpt";
	if (lower.includes("gemini")) return "gemini";
	return lower;
}

function formatShortReset(iso: string | undefined): string | undefined {
	if (!iso) return undefined;
	const match = /T(\d{2}:\d{2})/.exec(iso);
	return match ? `${match[1]}Z` : undefined;
}

/** Format a plain-text (ANSI-free) status bar chip for Pi standalone fallback. */
export function formatQuotaStatus(report: QuotaReport, modelId?: string, prefix = "agy"): QuotaStatusSnapshot | undefined {
	const group = selectQuotaGroup(report, modelId);
	if (!group) return undefined;
	const active = group.buckets.filter((b) => !b.disabled);
	if (active.length === 0) return undefined;

	const fiveHour = active.find((b) => b.window === "5h");
	const weekly = active.find((b) => b.window === "weekly");
	const fiveHourFraction = fiveHour?.remainingFraction;
	const weeklyFraction = weekly?.remainingFraction;
	if (fiveHourFraction === undefined && weeklyFraction === undefined) return undefined;

	// Severity reads the exact fractions; the percentages below are display only.
	const fractions = [fiveHourFraction, weeklyFraction].filter((v): v is number => v !== undefined);
	const minFraction = Math.min(...fractions);
	const severity: QuotaSeverity =
		minFraction <= 0 ? "exhausted" : minFraction <= QUOTA_LOW_THRESHOLD_PCT / 100 ? "low" : "ok";
	const fiveHourPct = fiveHourFraction !== undefined ? remainingPercent(fiveHourFraction) : undefined;
	const weeklyPct = weeklyFraction !== undefined ? remainingPercent(weeklyFraction) : undefined;

	const resetSource = fiveHourFraction === 0 ? fiveHour : weeklyFraction === 0 ? weekly : fiveHour ?? weekly;
	const shortReset = severity === "exhausted" ? formatShortReset(resetSource?.resetTime) : undefined;
	const lowTag = severity === "low" ? " low" : "";
	const resetSuffix = shortReset ? ` · resets ${shortReset}` : "";
	const groupLabel = shortGroupLabel(group.name);

	let text: string;
	if (fiveHourPct !== undefined) {
		const wkSuffix = weeklyPct !== undefined ? ` · ${weeklyPct}% week` : "";
		text = `${prefix} · ${groupLabel}${lowTag} ${fiveHourPct}%${wkSuffix}${resetSuffix}`;
	} else {
		text = `${prefix} · ${groupLabel}${lowTag} ${weeklyPct}% week${resetSuffix}`;
	}

	return {
		text,
		severity,
		groupName: group.name,
		...(fiveHourPct !== undefined ? { fiveHourPct } : {}),
		...(weeklyPct !== undefined ? { weeklyPct } : {}),
		...(resetSource?.resetTime ? { resetTime: resetSource.resetTime } : {}),
	};
}

export const GENTLE_USAGE_SOURCE_EVENT = "gentle-pi:usage-source/v1";
export const GENTLE_USAGE_SOURCE_SCHEMA = "gentle-pi.usage-source/v1";

const WINDOW_SPEC: Record<string, { label: string; windowSeconds: number; order: number }> = {
	"5h": { label: "5h", windowSeconds: 18_000, order: 0 },
	weekly: { label: "week", windowSeconds: 604_800, order: 1 },
};

export interface GentleUsageWindow {
	label: string;
	usedPercent: number;
	windowSeconds: number;
	resetAt: number | null;
}

export interface GentleUsageLimit {
	name: string;
	windows: GentleUsageWindow[];
	limitReached: boolean;
}

export interface GentleProviderUsage {
	provider: string;
	plan: string | undefined;
	limits: GentleUsageLimit[];
	fetchedAt: number;
}

export interface GentleUsageSource {
	schema: typeof GENTLE_USAGE_SOURCE_SCHEMA;
	provider: string;
	pendingNote?: string;
	fetch(apiKey: string | undefined, fetchFn: typeof fetch, now: number): Promise<GentleProviderUsage | undefined>;
}

/** Map a QuotaReport to Gentle Shell's gentle-pi.usage-source/v1 contract. */
export function toGentleUsage(
	report: QuotaReport,
	provider: string,
	activeModelId?: string,
	plan = "antigravity",
): GentleProviderUsage {
	const activeGroup = activeModelId ? selectQuotaGroup(report, activeModelId) : undefined;
	// An active model whose family no group describes stays empty: no limits means no chip, not another family's.
	const selectedGroups = activeModelId ? (activeGroup ? [activeGroup] : []) : report.groups;

	const limits: GentleUsageLimit[] = [];
	for (const group of selectedGroups) {
		const activeBuckets = group.buckets.filter((b) => !b.disabled && b.window in WINDOW_SPEC);
		if (activeBuckets.length === 0) continue;
		activeBuckets.sort((a, b) => WINDOW_SPEC[a.window]!.order - WINDOW_SPEC[b.window]!.order);
		const windows: GentleUsageWindow[] = activeBuckets.map((b) => {
			const spec = WINDOW_SPEC[b.window]!;
			const usedPercent = 100 - remainingPercent(b.remainingFraction);
			const parsedReset = b.resetTime ? Date.parse(b.resetTime) : Number.NaN;
			return {
				label: spec.label,
				usedPercent,
				windowSeconds: spec.windowSeconds,
				resetAt: Number.isFinite(parsedReset) ? parsedReset : null,
			};
		});
		limits.push({
			name: shortGroupLabel(group.name),
			windows,
			limitReached: activeBuckets.some((b) => b.remainingFraction <= 0),
		});
	}

	return {
		provider,
		plan: activeGroup ? `${plan} · ${shortGroupLabel(activeGroup.name)}` : plan,
		limits,
		fetchedAt: report.fetchedAt,
	};
}

export interface GentleUsageSourceOptions {
	provider: string;
	loadReport: () => Promise<QuotaReport>;
	getActiveModelId?: () => string | undefined;
	plan?: string;
	pendingNote?: string;
}

/** Build a gentle-pi:usage-source/v1 descriptor for native Gentle Shell CLI & GPUI integration. */
export function createGentleUsageSource(options: GentleUsageSourceOptions): GentleUsageSource {
	return {
		schema: GENTLE_USAGE_SOURCE_SCHEMA,
		provider: options.provider,
		pendingNote: options.pendingNote ?? "no usage yet · r to fetch",
		fetch: async (_apiKey, _fetchFn, now) => {
			try {
				const report = await options.loadReport();
				const usage = toGentleUsage(report, options.provider, options.getActiveModelId?.(), options.plan);
				if (usage.limits.length === 0) return undefined;
				return { ...usage, fetchedAt: report.fetchedAt || now };
			} catch {
				return undefined;
			}
		},
	};
}

const SEVERITY_RANK: Record<QuotaSeverity, number> = { ok: 0, low: 1, exhausted: 2 };

/** Tracks downward quota threshold crossings per account/group to notify once without spam. */
export class QuotaAlertTracker {
	readonly #warned = new Map<string, number>();

	evaluate(accountId: string, snapshot: QuotaStatusSnapshot): string | undefined {
		const key = `${accountId}::${snapshot.groupName}`;
		if (snapshot.severity === "ok") {
			this.#warned.delete(key);
			return undefined;
		}
		const rank = SEVERITY_RANK[snapshot.severity];
		const prev = this.#warned.get(key) ?? 0;
		if (rank <= prev) return undefined;
		this.#warned.set(key, rank);
		const state = snapshot.severity === "exhausted" ? "quota exhausted" : "quota low";
		return `pi-antigravity-native: ${snapshot.groupName} ${state} (${snapshot.text}).`;
	}

	reset(accountId?: string): void {
		if (!accountId) {
			this.#warned.clear();
			return;
		}
		const prefix = `${accountId}::`;
		for (const key of [...this.#warned.keys()]) {
			if (key.startsWith(prefix)) this.#warned.delete(key);
		}
	}
}
