// `/agy-bridge doctor` and `/agy-bridge status`: a plain-text report built only from the runtime's own state plus one
// cached handshake. No model call, no quota.

import { formatFeatureReport } from "./compat/features.ts";
import { historyRewriteHookCount } from "./pi-context-hook.ts";
import { describeModels, FALLBACK_DESCRIPTORS, toPiModels } from "./model-catalog.ts";
import { describeError } from "./errors.ts";
import type { AgyRuntime } from "./runtime.ts";
import { maskEmail, providerIdFor } from "./accounts.ts";

export interface DoctorReport {
	ok: boolean;
	lines: string[];
}

export async function buildDoctor(runtime: AgyRuntime, options: { force?: boolean } = {}): Promise<DoctorReport> {
	const account = runtime.account;
	const provider = account ? providerIdFor(account) : "agy";
	const lines: string[] = [account ? `pi-agy-bridge doctor · ${provider}` : "pi-agy-bridge doctor"];
	let ok = true;
	lines.push(`command: ${runtime.config.command}   state dir: ${runtime.stateDir}`);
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
	if (pool.stderrTail.trim()) lines.push(`agy stderr (tail): ${pool.stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ")}`);
	lines.push(ok ? "result: ready" : "result: NOT ready — fix the item above, then run /agy-bridge doctor again");
	return { ok, lines };
}

export function buildStatus(runtime: AgyRuntime): string {
	const pool = runtime.pool.status();
	const version = runtime.report ? `agy ${runtime.report.agyVersion} (${runtime.report.versionStatus})` : "agy not contacted yet";
	return `${version}; process ${pool.alive ? `pid ${pool.pid ?? "?"}` : "stopped"}; sessions ${pool.idle} reusable / ${pool.busy} busy`;
}
