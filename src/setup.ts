// Guided first run for the default account (`/agy-native setup`).
//
// Checks, in order: agy is found, the handshake and sign-in work, models are discovered, and quota is read when
// addressable. It stops at the first failure with the concrete next action and spends no model turn. Quota failing or
// being unavailable is informational and never fails setup.

import type { AccountManager } from "./account-manager.ts";
import { DEFAULT_ACCOUNT } from "./accounts.ts";
import { commandSourceLabel, type AgyCommandInspection } from "./acp/command.ts";
import { compareVersions, problemCode, type FeatureReport, type ProblemCode } from "./compat/features.ts";
import { getMatrix } from "./compat/matrix.ts";
import { describeError, normalizeAgyError, type AgyErrorKind } from "./errors.ts";
import { fetchQuota, quotaUnavailableReason, type QuotaReport } from "./quota.ts";
import { sanitizePath, sanitizeText } from "./redact.ts";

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
	/** Resolved executable details; optional so minimal test doubles keep the plain "PASS agy found" line. */
	inspect?(): Promise<AgyCommandInspection>;
	/** Compatibility report from the handshake, when one was produced. */
	compatibility?(): FeatureReport | undefined;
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
const INSTALL_URL = "https://antigravity.google/docs/getting-started/?tab=cli";

function installGuidance(): string[] {
	return [
		`Next: install the official Antigravity CLI (${INSTALL_URL}), then run /agy-native setup again.`,
		"  Windows: install agy.exe (default %LOCALAPPDATA%\\agy\\bin\\agy.exe, or %USERPROFILE%\\AppData\\Local\\agy\\bin\\agy.exe), or set PI_AGY_COMMAND / AGY_BIN.",
		"  macOS: install agy at /opt/homebrew/bin/agy, /usr/local/bin/agy or ~/.local/bin/agy, or set PI_AGY_COMMAND / AGY_BIN.",
		"  Linux: install agy at ~/.local/bin/agy, /usr/local/bin/agy or /usr/bin/agy, or set PI_AGY_COMMAND / AGY_BIN.",
	];
}

function foundLine(inspection: AgyCommandInspection | undefined): string {
	if (!inspection?.resolvedPath) return "PASS agy found";
	return `PASS agy found: ${sanitizePath(inspection.resolvedPath)} (${commandSourceLabel(inspection.source)})`;
}

function handshakeLine(report: FeatureReport | undefined): string {
	const version = report?.agyVersion?.trim();
	if (!version) return "PASS handshake and sign-in";
	return `PASS handshake and sign-in: agy ${sanitizeText(version)} (${report!.versionStatus})`;
}

function testedBounds(): { minimum: string; latest: string } {
	const agy = getMatrix().agy;
	const latest = [...agy.tested].sort(compareVersions).at(-1) ?? agy.minimum;
	return { minimum: agy.minimum, latest };
}

function untestedNote(report: FeatureReport | undefined): string | undefined {
	const version = report?.agyVersion?.trim();
	if (!report || !version) return undefined;
	const { latest } = testedBounds();
	const safeVersion = sanitizeText(version);
	if (report.versionStatus === "older-untested") {
		return `INFO agy ${safeVersion} is older than the tested matrix (tested through ${latest}); run \`agy update\`, then run /agy-native setup again.`;
	}
	if (report.versionStatus === "newer-untested") {
		return `INFO agy ${safeVersion} is newer than the tested matrix (tested through ${latest}); run /agy-native doctor for feature details.`;
	}
	return undefined;
}

function withoutCode(problem: string): string {
	const colon = problem.indexOf(":");
	return colon < 0 ? problem : problem.slice(colon + 1).trim();
}

function detectCompatProblem(report: FeatureReport | undefined, check: SetupCheck): ProblemCode | undefined {
	if (report) {
		for (const problem of report.problems) {
			const code = problemCode(problem);
			if (code) return code;
		}
		if (report.versionStatus === "below-minimum") return "below-minimum";
		if (report.versionStatus === "known-bad") return "known-bad";
	}
	const text = check.message;
	const coded = /\b(not-agy|protocol|below-minimum|known-bad)\s*:/i.exec(text)?.[1]?.toLowerCase();
	if (coded) return coded as ProblemCode;
	if (/below the minimum supported version/i.test(text)) return "below-minimum";
	if (/known-bad list/i.test(text)) return "known-bad";
	if (/not Antigravity|no agentInfo\.name/i.test(text)) return "not-agy";
	if (/speaks ACP protocol|no integer protocolVersion|protocolVersion/i.test(text)) return "protocol";
	return undefined;
}

function detectedVersion(report: FeatureReport | undefined, message: string): string | undefined {
	const fromReport = report?.agyVersion?.trim();
	if (fromReport) return fromReport;
	return /\bagy\s+(\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?)\b/i.exec(message)?.[1];
}

function diagnoseCompat(
	report: FeatureReport | undefined,
	check: SetupCheck,
): { detail: string; next: string } | undefined {
	const code = detectCompatProblem(report, check);
	if (!code) return undefined;
	const { minimum, latest } = testedBounds();
	const message = sanitizeText(check.message);
	const problem = report?.problems.find((entry) => problemCode(entry) === code) ?? report?.problems[0];
	const problemText = problem ? sanitizeText(withoutCode(problem)) : undefined;
	const version = detectedVersion(report, message);
	const versionLabel = version ? `agy ${version}` : "the detected agy";

	switch (code) {
		case "not-agy": {
			const who = /identified the server as "([^"]+)"/i.exec(message)?.[1];
			const missingName = /initialize returned no agentInfo\.name[^.]*\.?/i.exec(message)?.[0];
			const detail =
				problemText ??
				(who
					? `initialize identified the server as "${who}", not Antigravity.`
					: missingName ?? "the server is not the Antigravity ACP server.");
			return {
				detail,
				next: "check PI_AGY_COMMAND (or AGY_BIN) points at the official Antigravity CLI `agy`, then run /agy-native setup again.",
			};
		}
		case "protocol": {
			const speaks = /speaks ACP protocol\s+([^\s]+)\s+but this package implements protocol\s+([^\s.]+)/i.exec(message);
			const detail =
				problemText ??
				(speaks
					? `agy speaks ACP protocol ${speaks[1]} but this package implements protocol ${speaks[2]}.`
					: "the server's ACP protocol version does not match this package.");
			return {
				detail: `${version ? `detected agy ${version}: ` : ""}${detail} Minimum supported agy ${minimum}; tested through ${latest}.`,
				next: "run `agy update` (or update pi-antigravity-native with `pi update --extensions`), then run /agy-native setup again.",
			};
		}
		case "below-minimum":
			return {
				detail: `${versionLabel} is below the minimum supported version ${minimum}. Tested versions go up to ${latest}.`,
				next: "run `agy update`, then run /agy-native setup again.",
			};
		case "known-bad": {
			const fromProblem = problemText?.replace(/^agy\s+\S+\s+is on the known-bad list:\s*/i, "");
			const fromMessage = /known-bad list:\s*([^.\n]+)/i.exec(message)?.[1];
			const reason = (fromProblem ?? fromMessage)?.replace(/\.?\s*$/, "").trim();
			return {
				detail: `${versionLabel} is on the known-bad list${reason ? `: ${reason}` : ""}. Minimum supported version ${minimum}; tested through ${latest}.`,
				next: "run `agy update`, then run /agy-native setup again.",
			};
		}
	}
}

export async function runSetup(deps: SetupDeps): Promise<SetupReport> {
	const lines = [HEADER];

	// (1) agy is found. availability() also consults a cached unusable hint and API-key presence; only a "not found"
	// answer means the executable itself is missing, so a recorded sign-in or compatibility hint still reaches step 2.
	const available = await deps.availability();
	if (!available.available && /was not found/i.test(available.reason ?? "")) {
		lines.push(`FAIL agy found: ${sanitizeText(available.reason ?? "agy was not found")}`);
		lines.push(...installGuidance());
		return { ok: false, text: lines.join("\n") };
	}
	let inspection: AgyCommandInspection | undefined;
	try {
		inspection = await deps.inspect?.();
	} catch {
		inspection = undefined;
	}
	lines.push(foundLine(inspection));

	// (2) handshake and sign-in, or a clear incompatible-version / wrong-server stop.
	const check = await deps.check();
	if (!check.ok) {
		let report: FeatureReport | undefined;
		try {
			report = deps.compatibility?.();
		} catch {
			report = undefined;
		}
		const diagnosis = diagnoseCompat(report, check);
		if (diagnosis) {
			lines.push(`FAIL agy version: ${sanitizeText(diagnosis.detail)}`);
			lines.push(`Next: ${diagnosis.next}`);
			return { ok: false, text: lines.join("\n") };
		}
		lines.push(`FAIL handshake and sign-in: ${sanitizeText(check.message)}`);
		const kind = check.kind ?? normalizeAgyError(new Error(check.message)).kind;
		if (kind === "auth") lines.push("Next: run `agy` once to sign in, then run /agy-native setup again.");
		else lines.push("Next: run /agy-native doctor.");
		return { ok: false, text: lines.join("\n") };
	}
	let report: FeatureReport | undefined;
	try {
		report = deps.compatibility?.();
	} catch {
		report = undefined;
	}
	lines.push(handshakeLine(report));
	const note = untestedNote(report);
	if (note) lines.push(note);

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
		if (quota.available) lines.push(`PASS quota: ${sanitizeText(quota.text)}`);
		else lines.push(`INFO quota unavailable: ${sanitizeText(quota.text)}`);
	} catch (error) {
		lines.push(`INFO quota unavailable: ${sanitizeText(describeError(error))}`);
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
		inspect: () => runtime.inspectCommand(),
		compatibility: () => runtime.report,
		...overrides,
	};
	return runSetup(deps);
}
