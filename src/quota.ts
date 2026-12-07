// Subscription quota query via `agy --print /usage --output-format json`.
//
// Zero tokens consumed (verified live on agy 1.5.25: status SUCCESS, all usage
// counters 0). Returns per-group 5h and weekly remaining fractions + reset
// timestamps. Cached with a short TTL and deduplicated across concurrent calls.

import { spawn } from "node:child_process";
import { findAgyCommand } from "./acp/command.ts";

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
	fetchedAt: number;
	groups: QuotaGroup[];
}

type JsonObj = Record<string, unknown>;

const asObj = (v: unknown): JsonObj | undefined =>
	v !== null && typeof v === "object" && !Array.isArray(v) ? (v as JsonObj) : undefined;
const asStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asNum = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v) ? v : undefined;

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
	const remaining = asNum(o.remaining_fraction) ?? asNum(o.remainingFraction) ?? asNum(o.remaining);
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
		remainingFraction: Math.max(0, Math.min(1, remaining)),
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

/** Parse `agy --print /usage --output-format json` stdout into a typed QuotaReport. */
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
	if (!payload) throw new Error("agy /usage did not return valid JSON");
	const inner = payload.event !== undefined ? asObj(payload.result) : payload;
	if (!inner) throw new Error("agy /usage envelope carried no result object");
	const status = (firstStr(inner, ["status"]) ?? "").toUpperCase();
	if (status !== "" && status !== "SUCCESS" && status !== "OK") {
		throw new Error(`agy /usage reported status ${status}`);
	}
	const command = asObj(inner.command);
	if (!command || command.name !== "usage") {
		throw new Error("payload is not a /usage command result");
	}
	const data = asObj(command.data) ?? asObj(inner.data);
	const rawGroups = data && Array.isArray(data.groups) ? data.groups : undefined;
	if (!rawGroups) throw new Error("no quota groups in /usage payload");
	const groups = rawGroups.map(parseGroup).filter((g): g is QuotaGroup => g !== undefined);
	if (groups.length === 0) throw new Error("no quota groups returned");
	return { source: "reported", fetchedAt: now, groups };
}

function cleanEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
	delete env.GEMINI_API_KEY;
	delete env.GOOGLE_API_KEY;
	return env;
}

export interface FetchQuotaOptions {
	command?: string;
	geminiDir?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
	signal?: AbortSignal;
}

const cacheByKey = new Map<string, QuotaReport>();
const inflightByKey = new Map<string, Promise<QuotaReport>>();

function cacheKey(opts: FetchQuotaOptions): string {
	return `${opts.command ?? "agy"}::${opts.geminiDir ?? "default"}`;
}

export function getCachedQuota(opts: FetchQuotaOptions = {}, maxAgeMs = QUOTA_CACHE_TTL_MS): QuotaReport | undefined {
	const report = cacheByKey.get(cacheKey(opts));
	if (!report) return undefined;
	if (Date.now() - report.fetchedAt > maxAgeMs) return undefined;
	return report;
}

export function setCachedQuota(report: QuotaReport | undefined, opts: FetchQuotaOptions = {}): void {
	const key = cacheKey(opts);
	if (report) cacheByKey.set(key, report);
	else cacheByKey.delete(key);
}

/** Fetch live subscription quota via `agy --print /usage --output-format json`.
 *  Deduplicates concurrent spawns for the same account key. */
export async function fetchQuota(opts: FetchQuotaOptions = {}): Promise<QuotaReport> {
	const key = cacheKey(opts);
	const existing = inflightByKey.get(key);
	if (existing) return existing;

	const run = (async (): Promise<QuotaReport> => {
		const exe = await findAgyCommand(opts.command ?? "agy");
		if (!exe) throw new Error(`agy executable not found (${opts.command ?? "agy"})`);
		const args = ["--print", "/usage", "--output-format", "json"];
		if (opts.geminiDir) args.push("--gemini-dir", opts.geminiDir);

		const stdout = await new Promise<string>((resolve, reject) => {
			const child = spawn(exe, args, {
				stdio: ["ignore", "pipe", "pipe"],
				env: cleanEnv(opts.env),
				windowsHide: true,
			});
			let out = "";
			let err = "";
			let settled = false;
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				opts.signal?.removeEventListener("abort", onAbort);
				fn();
			};
			const onAbort = () => {
				try {
					child.kill();
				} catch {
					/* ignore */
				}
				finish(() => reject(new Error("quota query aborted")));
			};
			const timer = setTimeout(() => {
				try {
					child.kill();
				} catch {
					/* ignore */
				}
				finish(() => reject(new Error(`agy /usage timed out after ${Math.round((opts.timeoutMs ?? QUOTA_TIMEOUT_MS) / 1000)}s`)));
			}, opts.timeoutMs ?? QUOTA_TIMEOUT_MS);
			timer.unref();
			opts.signal?.addEventListener("abort", onAbort, { once: true });

			child.stdout?.on("data", (chunk: Buffer) => {
				if (out.length < QUOTA_MAX_BYTES) out += chunk.toString("utf8");
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				if (err.length < 16_384) err += chunk.toString("utf8");
			});
			child.on("error", (e) => finish(() => reject(e)));
			child.on("close", (code) => {
				if (code !== 0 && !out.trim()) {
					finish(() => reject(new Error(`agy /usage exited with code ${code ?? "?"}${err.trim() ? `: ${err.trim().slice(0, 200)}` : ""}`)));
					return;
				}
				finish(() => resolve(out));
			});
		});

		const report = parseQuotaJson(stdout);
		cacheByKey.set(key, report);
		return report;
	})();

	inflightByKey.set(key, run);
	try {
		return await run;
	} finally {
		if (inflightByKey.get(key) === run) inflightByKey.delete(key);
	}
}

/** Pick the quota group matching a model id (Claude/GPT vs Gemini). */
export function selectQuotaGroup(report: QuotaReport, modelId?: string): QuotaGroup | undefined {
	if (report.groups.length === 0) return undefined;
	if (!modelId) return report.groups[0];
	const lower = modelId.toLowerCase();
	const isThirdParty = lower.includes("claude") || lower.includes("gpt");
	const matched = report.groups.find((g) => {
		const gLower = g.name.toLowerCase();
		return isThirdParty ? gLower.includes("claude") || gLower.includes("gpt") : gLower.includes("gemini");
	});
	return matched ?? report.groups[0];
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
		const pct = Math.round(b.remainingFraction * 100);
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
	const lines = [`pi-antigravity-native quota · ${label} (reported by agy /usage)`];
	for (const g of report.groups) {
		lines.push(`  ${g.name}`);
		for (const b of g.buckets) {
			if (b.disabled) continue;
			const pct = Math.round(b.remainingFraction * 100);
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
	const fiveHourPct = fiveHour ? Math.round(fiveHour.remainingFraction * 100) : undefined;
	const weeklyPct = weekly ? Math.round(weekly.remainingFraction * 100) : undefined;
	if (fiveHourPct === undefined && weeklyPct === undefined) return undefined;

	const values = [fiveHourPct, weeklyPct].filter((v): v is number => v !== undefined);
	const minPct = Math.min(...values);
	const severity: QuotaSeverity = minPct === 0 ? "exhausted" : minPct <= QUOTA_LOW_THRESHOLD_PCT ? "low" : "ok";

	const resetSource = fiveHourPct === 0 ? fiveHour : weeklyPct === 0 ? weekly : fiveHour ?? weekly;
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
	const selectedGroups = activeGroup ? [activeGroup] : report.groups;

	const limits: GentleUsageLimit[] = [];
	for (const group of selectedGroups) {
		const activeBuckets = group.buckets.filter((b) => !b.disabled && b.window in WINDOW_SPEC);
		if (activeBuckets.length === 0) continue;
		activeBuckets.sort((a, b) => WINDOW_SPEC[a.window]!.order - WINDOW_SPEC[b.window]!.order);
		const windows: GentleUsageWindow[] = activeBuckets.map((b) => {
			const spec = WINDOW_SPEC[b.window]!;
			const usedPercent = Math.max(0, Math.min(100, Math.round((1 - b.remainingFraction) * 100)));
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
