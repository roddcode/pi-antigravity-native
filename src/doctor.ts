// `/agy-native doctor` and `/agy-native status`: a sanitized plain-text report built only from the runtime's own state
// plus one cached handshake. No model call, no quota burned.

import os from "node:os";
import { formatFeatureReport } from "./compat/features.ts";
import { historyRewriteHookCount } from "./pi-context-hook.ts";
import { describeModels, FALLBACK_DESCRIPTORS, toPiModels } from "./model-catalog.ts";
import { describeError } from "./errors.ts";
import { getCachedQuota } from "./quota.ts";
import type { AgyRuntime } from "./runtime.ts";
import { maskEmail, providerIdFor } from "./accounts.ts";

export interface DoctorReport {
	ok: boolean;
	lines: string[];
}

/** Replace the user's home directory prefix with `~` so diagnostics can be shared safely. */
export function sanitizePath(p: string, home: string = os.homedir()): string {
	if (!home || !p) return p;
	const norm = p.replace(/\\/g, "/");
	const normHome = home.replace(/\\/g, "/").replace(/\/+$/, "");
	const lower = norm.toLowerCase();
	const lowerHome = normHome.toLowerCase();
	// A prefix match must end at a path boundary, or C:/Users/USER would also redact C:/Users/USERNAME.
	if (lower === lowerHome) return "~";
	if (lower.startsWith(lowerHome) && norm.charAt(normHome.length) === "/") {
		return `~${norm.slice(normHome.length)}`;
	}
	return p;
}

/** True when running inside Gentle Shell (CLI or GPUI Desktop). */
export function isGentleShellHost(env: NodeJS.ProcessEnv = process.env): boolean {
	const agentDir = (env.PI_CODING_AGENT_DIR ?? "").toLowerCase();
	return Boolean(env.GENTLE_SHELL || env.GENTLE_SHELL_VERSION) || agentDir.includes(".gentle-shell");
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

export async function buildDoctor(
	runtime: AgyRuntime,
	options: { force?: boolean; mode?: string } = {},
): Promise<DoctorReport> {
	const account = runtime.account;
	const provider = account ? providerIdFor(account) : "agy";
	const lines: string[] = [account ? `pi-antigravity-native doctor · ${provider}` : "pi-antigravity-native doctor"];
	let ok = true;
	lines.push(
		`host: ${detectHost(options.mode)}   platform: ${process.platform}/${process.arch}   node: ${process.version}   transport: agy acp`,
	);
	lines.push(`command: ${sanitizePath(runtime.config.command)}   state dir: ${sanitizePath(runtime.stateDir)}`);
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
		const reported = descriptors.length > 0;
		const models = toPiModels(reported ? descriptors : FALLBACK_DESCRIPTORS, runtime.observedWindows);
		lines.push("login/handshake: ok");
		lines.push(`models (${reported ? "reported by agy" : "static fallback"}): ${models.length}`);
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
		lines.push(`login/handshake: FAILED — ${describeError(error)}`);
	}
	const pool = runtime.pool.status();
	lines.push(
		`process: ${pool.alive ? `running (pid ${pool.pid ?? "?"})` : "not running"}   sessions: ${pool.idle} reusable, ${pool.busy} busy`,
	);
	lines.push(
		`coordination: pi-context rewrite registry hooks=${historyRewriteHookCount()} (ours included); /fresh cleanup registered`,
	);
	const cachedQuota = getCachedQuota({
		command: runtime.config.command,
		geminiDir: account ? runtime.stateDir : undefined,
		authMode: runtime.authMode,
	});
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
	if (pool.stderrTail.trim()) lines.push(`agy stderr (tail): ${pool.stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ")}`);
	lines.push(ok ? "result: ready" : "result: NOT ready — fix the item above, then run /agy-native doctor again");
	return { ok, lines };
}

export function buildStatus(runtime: AgyRuntime): string {
	const pool = runtime.pool.status();
	const version = runtime.report ? `agy ${runtime.report.agyVersion} (${runtime.report.versionStatus})` : "agy not contacted yet";
	return `${version}; process ${pool.alive ? `pid ${pool.pid ?? "?"}` : "stopped"}; sessions ${pool.idle} reusable / ${pool.busy} busy`;
}
