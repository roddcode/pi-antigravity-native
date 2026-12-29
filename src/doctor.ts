// `/agy-native doctor` and `/agy-native status`: a sanitized plain-text report built only from the runtime's own state
// plus one cached handshake. No model call, no quota burned.

import { commandSourceLabel } from "./acp/command.ts";
import { formatFeatureReport } from "./compat/features.ts";
import { historyRewriteHookCount } from "./pi-context-hook.ts";
import { describeModels, toPiModels } from "./model-catalog.ts";
import { describeError } from "./errors.ts";
import { quotaOptionsFor } from "./account-usage.ts";
import { getCachedQuota } from "./quota.ts";
import type { AgyRuntime } from "./runtime.ts";
import { maskEmail, providerIdFor } from "./accounts.ts";
import { redactForReport, sanitizePath, sanitizeText } from "./redact.ts";

/** Re-exported for callers that already reach the doctor for redaction, and for its tests. */
export { redactForReport, sanitizePath, sanitizeText };

export interface DoctorReport {
	ok: boolean;
	lines: string[];
}

/** Registration state of the `gentle-pi:usage-source/v1` descriptors this extension actually emitted. */
export interface UsageSourceHealth {
	/** True once the persisted sign-in mode was read; nothing is emitted before that. */
	hydrated: boolean;
	/** Providers whose usage-source descriptor is currently active. */
	activeSources: readonly string[];
}

export interface DoctorOptions {
	force?: boolean;
	mode?: string;
	/** Live extension registration state; omitted by callers that only hold a runtime. */
	usageSourceHealth?: UsageSourceHealth;
}

/** True when running inside Gentle Shell (CLI or GPUI Desktop). */
export function isGentleShellHost(env: NodeJS.ProcessEnv = process.env): boolean {
	const agentDir = (env.PI_CODING_AGENT_DIR ?? "").toLowerCase();
	return Boolean(env.GENTLE_SHELL || env.GENTLE_SHELL_VERSION || env.GENTLE_SHELL_USER_PI_HOME) || agentDir.includes(".gentle-shell");
}

/** Detect the host surface (Pi CLI, Gentle Shell CLI, or Gentle Shell Desktop RPC). */
export function detectHost(mode?: string, env: NodeJS.ProcessEnv = process.env): string {
	const isGentle = isGentleShellHost(env);
	const isRpc = mode === "rpc";
	if (isGentle && isRpc) return "Gentle Shell Desktop (RPC)";
	if (isGentle) return `Gentle Shell (${mode ?? "tui"})`;
	if (isRpc) return "Pi (RPC)";
	return `Pi (${mode ?? "tui"})`;
}

export async function buildDoctor(runtime: AgyRuntime, options: DoctorOptions = {}): Promise<DoctorReport> {
	const account = runtime.account;
	const provider = account ? providerIdFor(account) : "agy";
	const lines: string[] = [account ? `pi-antigravity-native doctor · ${provider}` : "pi-antigravity-native doctor"];
	let ok = true;
	lines.push(
		`host: ${detectHost(options.mode)}   platform: ${process.platform}/${process.arch}   node: ${process.version}   transport: agy acp`,
	);
	lines.push(`command: ${sanitizePath(runtime.config.command)}   state dir: ${sanitizePath(runtime.stateDir)}`);
	try {
		if (typeof runtime.inspectCommand === "function") {
			const inspection = await runtime.inspectCommand();
			if (inspection.resolvedPath) {
				lines.push(`binary: ${sanitizePath(inspection.resolvedPath)} (${commandSourceLabel(inspection.source)})`);
			} else {
				lines.push("binary: not found");
			}
		}
	} catch {
		// Binary inspection is diagnostic only; the report still carries the configured command.
	}
	// The sign-in method is what `agy` was started with and what decides quota addressability (see
	// `quotaUnavailableReason`), so the report states it instead of leaving it inferred from an absent account line.
	lines.push(
		runtime.authMode === "api-key"
			? "sign-in: api-key (gemini-api-key; no subscription quota)"
			: "sign-in: google (subscription quota reportable)",
	);
	if (account) {
		const identity = runtime.identity;
		lines.push(
			`account: ${account.id}${account.alias ? ` (alias ${account.alias})` : ""}   expected: ${maskEmail(account.email)}` +
				`   last start: ${identity ? `${identity.ok ? "ok" : "FAILED"} as ${maskEmail(identity.identity.email)}${identity.identity.fileStorage ? " (own token file)" : ""}` : "not started yet"}`,
		);
	}
	try {
		const discovery = await runtime.pool.discover(options.force === true);
		if (runtime.report) lines.push(...formatFeatureReport(runtime.report));
		const descriptors = describeModels(discovery);
		const models = toPiModels(descriptors, runtime.observedWindows);
		lines.push("login/handshake: ok");
		lines.push(`models (reported by agy): ${models.length}`);
		for (const model of models) {
			const levels = Object.entries(model.thinkingLevelMap ?? {})
				.filter(([, value]) => value !== null)
				.map(([key]) => key)
				.join("/");
			lines.push(`  ${provider}/${model.id}  ctx ${Math.round(model.contextWindow / 1000)}K  max ${Math.round(model.maxTokens / 1000)}K  thinking ${levels || "-"}`);
		}
	} catch (error) {
		ok = false;
		if (runtime.report) lines.push(...formatFeatureReport(runtime.report));
		lines.push(`login/handshake: FAILED — ${redactForReport(describeError(error))}`);
	}
	const pool = runtime.pool.status();
	lines.push(
		`process: ${pool.alive ? `running (pid ${pool.pid ?? "?"})` : "not running"}   sessions: ${pool.idle} reusable, ${pool.busy} busy`,
	);
	if (pool.lastError?.trim()) {
		const detail = pool.lastError.trim().split(/\r?\n/).slice(-3).join(" | ");
		lines.push(`last ACP error: ${redactForReport(detail)}`);
	}
	lines.push(
		`coordination: pi-context rewrite registry hooks=${historyRewriteHookCount()} (ours included); /fresh cleanup registered`,
	);
	const usage = options.usageSourceHealth;
	if (usage) {
		if (!usage.hydrated) lines.push("usage-source: not hydrated (descriptors deferred until persisted sign-in mode is read)");
		else if (usage.activeSources.length === 0) lines.push("usage-source: none registered (hydrated; quota unaddressable)");
		else lines.push(`usage-source: registered for ${[...new Set(usage.activeSources)].sort().join(", ")} (hydrated)`);
	}
	const cachedQuota = getCachedQuota(quotaOptionsFor(runtime));
	if (cachedQuota) {
		const summary = cachedQuota.groups
			.map((g) => {
				const parts = g.buckets
					.filter((b) => !b.disabled)
					.map((b) => `${b.window}=${Math.round(b.remainingFraction * 100)}%`);
				return `${g.name}(${parts.join(", ")})`;
			})
			.join(" | ");
		lines.push(`quota (cached): ${summary}`);
	} else {
		lines.push("quota: not queried yet (run /agy-native quota)");
	}
	if (pool.stderrTail.trim()) lines.push(`agy stderr (tail): ${redactForReport(pool.stderrTail.trim().split(/\r?\n/).slice(-3).join(" | "))}`);
	lines.push(ok ? "result: ready" : "result: NOT ready — fix the item above, then run /agy-native doctor again");
	return { ok, lines };
}

export function buildStatus(runtime: AgyRuntime): string {
	const pool = runtime.pool.status();
	const version = runtime.report ? `agy ${runtime.report.agyVersion} (${runtime.report.versionStatus})` : "agy not contacted yet";
	return `${version}; process ${pool.alive ? `pid ${pool.pid ?? "?"}` : "stopped"}; sessions ${pool.idle} reusable / ${pool.busy} busy`;
}
