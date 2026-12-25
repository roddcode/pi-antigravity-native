// Guided first run for the default account (`/agy-native setup`).
//
// Checks, in order: agy is found, the handshake and sign-in work, models are discovered, and quota is read when
// addressable. It stops at the first failure with the concrete next action and spends no model turn. Quota failing or
// being unavailable is informational and never fails setup.

import type { AccountManager } from "./account-manager.ts";
import { DEFAULT_ACCOUNT } from "./accounts.ts";
import { describeError, normalizeAgyError, type AgyErrorKind } from "./errors.ts";
import { fetchQuota, quotaUnavailableReason, type QuotaReport } from "./quota.ts";

export interface SetupReport {
	ok: boolean;
	text: string;
}

export interface SetupAvailability {
	available: boolean;
	reason?: string;
}

export interface SetupCheck {
	ok: boolean;
	message: string;
	kind?: AgyErrorKind;
	models?: string[];
}

export interface SetupQuota {
	available: boolean;
	text: string;
}

export interface SetupDeps {
	availability(): Promise<SetupAvailability>;
	check(): Promise<SetupCheck>;
	quota(): Promise<SetupQuota>;
}

/** One readable line per report: "Gemini Models 47% left (5h), 43% left (weekly); ...". */
export function describeQuota(report: QuotaReport): string {
	const groups = report.groups
		.map((group) => {
			const windows = group.buckets
				.filter((bucket) => !bucket.disabled)
				.map((bucket) => `${Math.floor(bucket.remainingFraction * 100)}% left (${bucket.window})`);
			return windows.length ? `${group.name} ${windows.join(", ")}` : "";
		})
		.filter(Boolean);
	return groups.join("; ") || "reported by agy usage --json";
}

const HEADER = "pi-antigravity-native setup (default account)";

export async function runSetup(deps: SetupDeps): Promise<SetupReport> {
	const lines = [HEADER];

	// (1) agy is found. availability() also consults a cached unusable hint and API-key presence; only a "not found"
	// answer means the executable itself is missing, so a recorded sign-in or compatibility hint still reaches step 2.
	const available = await deps.availability();
	if (!available.available && /was not found/i.test(available.reason ?? "")) {
		lines.push(`FAIL agy found: ${available.reason ?? "agy was not found"}`);
		lines.push("Next: install the Antigravity CLI, then run /agy-native setup again.");
		return { ok: false, text: lines.join("\n") };
	}
	lines.push("PASS agy found");

	// (2) handshake and sign-in.
	const check = await deps.check();
	if (!check.ok) {
		lines.push(`FAIL handshake and sign-in: ${check.message}`);
		const kind = check.kind ?? normalizeAgyError(new Error(check.message)).kind;
		if (kind === "auth") lines.push("Next: run `agy` once to sign in, then run /agy-native setup again.");
		else lines.push("Next: run /agy-native doctor.");
		return { ok: false, text: lines.join("\n") };
	}
	lines.push("PASS handshake and sign-in");

	// (3) models discovered.
	const models = check.models ?? [];
	const model = models[0];
	if (!model) {
		lines.push("FAIL models discovered: agy reported no models");
		lines.push("Next: run /agy-native doctor.");
		return { ok: false, text: lines.join("\n") };
	}
	lines.push(`PASS models discovered: ${models.length} (${models.join(", ")})`);

	// (4) quota when available is informational: a failed or unavailable query never fails setup.
	try {
		const quota = await deps.quota();
		if (quota.available) lines.push(`PASS quota: ${quota.text}`);
		else lines.push(`INFO quota unavailable: ${quota.text}`);
	} catch (error) {
		lines.push(`INFO quota unavailable: ${describeError(error)}`);
	}

	lines.push(`Setup complete. Choose a model with /model (for example agy/${model}).`);
	return { ok: true, text: lines.join("\n") };
}

export async function setupText(manager: AccountManager, overrides: Partial<SetupDeps> = {}): Promise<SetupReport> {
	const runtime = manager.runtimeFor(DEFAULT_ACCOUNT);
	if (!runtime) {
		return {
			ok: false,
			text: [HEADER, "FAIL agy found: the default account is not active", "Next: run /agy-native doctor."].join("\n"),
		};
	}
	const quotaOptions = { command: runtime.config.command, authMode: runtime.authMode };
	const deps: SetupDeps = {
		availability: () => runtime.availability(),
		check: () => manager.check(DEFAULT_ACCOUNT),
		quota: async () => {
			const unavailable = quotaUnavailableReason(quotaOptions);
			if (unavailable) return { available: false, text: unavailable };
			const report = await fetchQuota(quotaOptions);
			return { available: true, text: describeQuota(report) };
		},
		...overrides,
	};
	return runSetup(deps);
}
