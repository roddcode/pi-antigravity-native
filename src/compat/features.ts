// Feature negotiation for the ACP `initialize` result.
//
// agy changes often (three patch releases in one week in November 2026; the ACP
// surface moved in 1.5.1). The bridge therefore never assumes a capability: it
// derives a feature set from what the running server actually advertises, turns
// every missing optional feature into a documented fallback plus a warning, and
// refuses to run only for the two cases that cannot work (wrong protocol, a
// version that is not supported).
//
// Shape read here is the real agy 1.5.3 `initialize` result (see
// evidence/spike/out/ACP-probe-handshake.json):
//   protocolVersion, agentInfo{name,version},
//   agentCapabilities{loadSession, promptCapabilities{image,audio,embeddedContext},
//     sessionCapabilities{resume,close,load,list,additionalDirectories},
//     auth{logout}, _meta.antigravity{tier, systemPrompt{append}}},
//   authMethods[{id,name,description}]
// snake_case aliases are accepted too: agy 1.5.3 emits both spellings for
// loadSession / sessionCapabilities, so neither can be trusted to stay.

import type { CompatMatrix, KnownBadVersion } from "./matrix.ts";

export type ProblemCode = "protocol" | "below-minimum" | "known-bad" | "not-agy";

export type VersionStatus = "tested" | "newer-untested" | "older-untested" | "below-minimum" | "known-bad";

export interface AgyFeatures {
	/** `_meta.antigravity.systemPrompt.append`: the system prompt can ride along
	 *  with `session/new` instead of inside the conversation resource. */
	systemPromptAppend: boolean;
	/** `promptCapabilities.embeddedContext`: history may be sent as an embedded
	 *  resource instead of being inlined as text. */
	embeddedContext: boolean;
	/** `promptCapabilities.image`: images may be attached to a prompt. */
	images: boolean;
	/** `promptCapabilities.audio`: audio may be attached to a prompt (capability reporting only; Pi transports no audio). */
	audio: boolean;
	sessionClose: boolean;
	sessionLoad: boolean;
	sessionResume: boolean;
	sessionList: boolean;
	/** `sessionCapabilities.fork`: a session can be forked. */
	sessionFork: boolean;
}

export interface FeatureReport {
	agyVersion: string;
	versionStatus: VersionStatus;
	protocolVersion: number;
	features: AgyFeatures;
	authMethods: string[];
	warnings: string[];
	/** Each entry starts with its code and a colon: `protocol: ...`. */
	problems: string[];
}

/** A compatibility problem that stops the provider. The message always says
 *  what the user can do; `problems` keeps every finding for the doctor view. */
export class AgyCompatError extends Error {
	readonly code: ProblemCode;
	readonly problems: string[];

	constructor(code: ProblemCode, message: string, problems: string[] = []) {
		super(message);
		this.name = "AgyCompatError";
		this.code = code;
		this.problems = problems;
	}
}

// ---------------------------------------------------------------------------
// Version comparison
// ---------------------------------------------------------------------------

export interface ParsedVersion {
	numbers: number[];
	prerelease: string[];
}

/** Parse `1.5.3`, `v1.5.3`, `1.10.0-rc.1` and `1.5.3+build.7`. Returns
 *  undefined for anything else (a dev build, a git hash) — never throws. */
export function parseVersion(input: string): ParsedVersion | undefined {
	const trimmed = input.trim().replace(/^v/i, "");
	const match = /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(trimmed);
	if (!match) return undefined;
	const numbers = match[1].split(".").map((part) => Number(part));
	if (numbers.some((value) => !Number.isFinite(value))) return undefined;
	const prerelease = match[2] === undefined ? [] : match[2].split(".");
	return { numbers, prerelease };
}

/** Semver precedence, written out instead of pulling a dependency: numeric
 *  dotted cores compare numerically (1.10.0 > 1.9.0), a prerelease sorts below
 *  its release (1.5.3-rc.1 < 1.5.3) and numeric prerelease parts sort below
 *  alphanumeric ones, as semver 2.0.0 defines. Throws only when a caller passes
 *  an unparseable version; deriveFeatures() checks first. */
export function compareVersions(left: string, right: string): number {
	const a = parseVersion(left);
	const b = parseVersion(right);
	if (!a || !b) throw new Error(`cannot compare versions: "${left}" vs "${right}"`);
	const length = Math.max(a.numbers.length, b.numbers.length);
	for (let index = 0; index < length; index += 1) {
		const l = a.numbers[index] ?? 0;
		const r = b.numbers[index] ?? 0;
		if (l !== r) return l < r ? -1 : 1;
	}
	if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
	if (a.prerelease.length === 0) return 1;
	if (b.prerelease.length === 0) return -1;
	const preLength = Math.max(a.prerelease.length, b.prerelease.length);
	for (let index = 0; index < preLength; index += 1) {
		const l = a.prerelease[index];
		const r = b.prerelease[index];
		if (l === undefined) return -1;
		if (r === undefined) return 1;
		const lNumeric = /^\d+$/.test(l);
		const rNumeric = /^\d+$/.test(r);
		if (lNumeric && rNumeric) {
			const ln = Number(l);
			const rn = Number(r);
			if (ln !== rn) return ln < rn ? -1 : 1;
			continue;
		}
		if (lNumeric) return -1;
		if (rNumeric) return 1;
		if (l !== r) return l < r ? -1 : 1;
	}
	return 0;
}

// ---------------------------------------------------------------------------
// Reading the initialize result
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const firstRecord = (record: Record<string, unknown> | undefined, keys: string[]): Record<string, unknown> | undefined => {
	if (!record) return undefined;
	for (const key of keys) {
		const value = record[key];
		if (isRecord(value)) return value;
	}
	return undefined;
};

const firstString = (record: Record<string, unknown> | undefined, keys: string[]): string | undefined => {
	if (!record) return undefined;
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string") return value;
	}
	return undefined;
};

/** An advertised sub-capability can be `{}` (present), `true` or an object.
 *  Only an explicit `false`/`null`/absence means "not supported". */
const advertised = (value: unknown): boolean => value !== undefined && value !== null && value !== false;

const describeValue = (value: unknown): string => {
	if (value === undefined) return "absent";
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
};

const codeOf = (problem: string): string => problem.slice(0, Math.max(0, problem.indexOf(":")));

const coded = (code: ProblemCode, message: string): string => `${code}: ${message}`;

const TESTED_FALLBACK_ORDER: ProblemCode[] = ["not-agy", "protocol", "below-minimum", "known-bad"];

/** The code of a problem line produced by deriveFeatures(). */
export function problemCode(problem: string): ProblemCode | undefined {
	const prefix = codeOf(problem);
	return TESTED_FALLBACK_ORDER.find((code) => code === prefix);
}

// ---------------------------------------------------------------------------
// deriveFeatures
// ---------------------------------------------------------------------------

/** Derive the feature set, the version status and the warnings/problems from a
 *  raw ACP `initialize` **result** (not the JSON-RPC envelope). Never throws:
 *  a malformed result becomes a `not-agy` problem. */
export function deriveFeatures(init: unknown, matrix: CompatMatrix): FeatureReport {
	const root = isRecord(init) ? init : {};
	const agentInfo = firstRecord(root, ["agentInfo", "agent_info"]);
	const agentName = firstString(agentInfo, ["name"]) ?? "";
	const rawVersion = firstString(agentInfo, ["version"]) ?? "";
	const rawProtocol = root.protocolVersion ?? root.protocol_version;
	const protocolVersion = typeof rawProtocol === "number" ? rawProtocol : Number.NaN;

	const capabilities = firstRecord(root, ["agentCapabilities", "agent_capabilities"]);
	const promptCapabilities = firstRecord(capabilities, ["promptCapabilities", "prompt_capabilities"]);
	const sessionCapabilities = firstRecord(capabilities, ["sessionCapabilities", "session_capabilities"]);
	const meta = firstRecord(capabilities, ["_meta"]) ?? firstRecord(root, ["_meta"]);
	const antigravity = firstRecord(meta, ["antigravity"]);
	const systemPrompt = firstRecord(antigravity, ["systemPrompt", "system_prompt"]);

	const features: AgyFeatures = {
		systemPromptAppend: advertised(systemPrompt?.append),
		embeddedContext: promptCapabilities?.embeddedContext === true || promptCapabilities?.embedded_context === true,
		images: promptCapabilities?.image === true || promptCapabilities?.images === true,
		audio: promptCapabilities?.audio === true,
		sessionClose: advertised(sessionCapabilities?.close),
		sessionLoad:
			advertised(sessionCapabilities?.load) ||
			capabilities?.loadSession === true ||
			capabilities?.load_session === true,
		sessionResume: advertised(sessionCapabilities?.resume),
		sessionList: advertised(sessionCapabilities?.list),
		sessionFork: advertised(sessionCapabilities?.fork),
	};

	const authMethodsRaw = root.authMethods ?? root.auth_methods;
	const authMethods = Array.isArray(authMethodsRaw)
		? authMethodsRaw
				.map((entry) => (isRecord(entry) ? firstString(entry, ["id"]) : undefined))
				.filter((id): id is string => typeof id === "string" && id !== "")
		: [];

	const parsed = parseVersion(rawVersion);
	const knownBad: KnownBadVersion | undefined = parsed
		? matrix.agy.knownBad.find((entry) => {
				const known = parseVersion(entry.version);
				return known !== undefined && compareVersions(rawVersion, entry.version) === 0;
			})
		: undefined;

	let versionStatus: VersionStatus;
	if (!parsed) versionStatus = "newer-untested";
	else if (knownBad) versionStatus = "known-bad";
	else if (compareVersions(rawVersion, matrix.agy.minimum) < 0) versionStatus = "below-minimum";
	else if (matrix.agy.tested.some((version) => compareVersions(rawVersion, version) === 0)) versionStatus = "tested";
	else {
		const newestTested = [...matrix.agy.tested].sort(compareVersions).at(-1);
		versionStatus = newestTested !== undefined && compareVersions(rawVersion, newestTested) > 0 ? "newer-untested" : "older-untested";
	}

	const warnings: string[] = [];
	const problems: string[] = [];

	if (agentName === "") {
		problems.push(coded("not-agy", "initialize returned no agentInfo.name, so this server cannot be the Antigravity ACP server."));
	} else if (!/antigravity/i.test(agentName)) {
		problems.push(coded("not-agy", `initialize identified the server as "${agentName}", not Antigravity.`));
	}

	if (!Number.isInteger(protocolVersion)) {
		problems.push(coded("protocol", `initialize returned no integer protocolVersion (saw ${describeValue(rawProtocol)}).`));
	} else if (protocolVersion !== matrix.acp.protocolVersion) {
		problems.push(
			coded(
				"protocol",
				`agy speaks ACP protocol ${protocolVersion} but this package implements protocol ${matrix.acp.protocolVersion}.`,
			),
		);
	}

	if (versionStatus === "below-minimum") {
		problems.push(coded("below-minimum", `agy ${rawVersion} is below the minimum supported version ${matrix.agy.minimum}.`));
	}
	if (versionStatus === "known-bad") {
		problems.push(coded("known-bad", `agy ${rawVersion} is on the known-bad list: ${knownBad?.reason ?? "listed in compat/matrix.json"}.`));
	}

	const testedLabel = matrix.agy.tested.length > 0 ? matrix.agy.tested.join(", ") : "none recorded";
	if (!parsed) {
		warnings.push(
			`could not parse the agy version "${rawVersion}"; treating it as untested — /agy-native doctor will show "untested".`,
		);
	} else if (versionStatus === "newer-untested") {
		warnings.push(
			`agy ${rawVersion} is newer than the tested matrix (${testedLabel}); running untested — /agy-native doctor shows "untested". Run \`npm run compat:probe\` (free, no model call) to see what changed.`,
		);
	} else if (versionStatus === "older-untested") {
		warnings.push(
			`agy ${rawVersion} is above the minimum ${matrix.agy.minimum} but older than the tested matrix (${testedLabel}); running untested — run \`agy update\`.`
		);
	}

	if (!features.systemPromptAppend) {
		warnings.push(
			"agy does not advertise the system-prompt append hook (_meta.antigravity.systemPrompt.append); the system prompt will travel inside the conversation resource instead.",
		);
	}
	if (!features.embeddedContext) {
		warnings.push(
			"agy does not advertise embedded context (promptCapabilities.embeddedContext); history will be inlined as text instead of an embedded resource.",
		);
	}
	if (!features.images) {
		warnings.push("agy does not advertise image prompts (promptCapabilities.image); image attachments will be skipped.");
	}
	if (!features.sessionClose) {
		warnings.push("session/close is not advertised; sessions are left to idle expiry instead of being closed explicitly.");
	}
	if (!features.sessionLoad) {
		warnings.push("session/load is not advertised; a continued conversation will be replayed as one conversation resource instead.");
	}
	if (!features.sessionResume) {
		warnings.push("session/resume is not advertised; a fresh session is created and seeded from pi's transcript instead.");
	}
	if (!features.sessionList) {
		warnings.push("session/list is not advertised; session pickers fall back to pi's own session history.");
	}
	if (!features.sessionFork) {
		warnings.push("session/fork is not advertised; a forked session will start a new conversation instead.");
	}
	if (authMethods.length === 0 && problems.length === 0) {
		warnings.push("agy advertised no auth methods; if authentication fails, run `agy` once to log in or `agy acp --login`.");
	}

	return {
		agyVersion: rawVersion,
		versionStatus,
		protocolVersion,
		features,
		authMethods,
		warnings,
		problems,
	};
}

// ---------------------------------------------------------------------------
// assertUsable
// ---------------------------------------------------------------------------

/** What the user can do about each stop-the-provider problem. */
const ACTION: Record<ProblemCode, string> = {
	"not-agy":
		"Point PI_AGY_COMMAND (or AGY_BIN) at the real Antigravity `agy` binary, or install the official Antigravity CLI (`agy update` if it is already installed). pi-antigravity-native is not a replacement for agy and never talks to anything else.",
	protocol:
		"Update the bridge (`pi update --extensions`, or `npm i -g @roddcode/pi-antigravity-native@latest`) so it speaks that protocol; if no bridge release does yet, install an agy release that speaks the supported protocol and pin it (see `agy changelog`).",
	"below-minimum":
		"Run `agy update`, then run /agy-native setup again to confirm the new version. If this account must stay on the old release, install an older pi-antigravity-native release instead.",
	"known-bad":
		"Run `agy update` to move to a tested release, then run /agy-native setup again before switching back. If `agy update` still installs this version, install the official Antigravity CLI from https://antigravity.google/docs/getting-started/?tab=cli.",
};

const problemRank = (problem: string): number => {
	const index = TESTED_FALLBACK_ORDER.indexOf(problemCode(problem) ?? "protocol");
	return index < 0 ? TESTED_FALLBACK_ORDER.length : index;
};

const withoutCode = (problem: string): string => {
	const colon = problem.indexOf(":");
	return colon < 0 ? problem : problem.slice(colon + 1).trim();
};

/** Stop-the-provider check. Throws AgyCompatError carrying the highest-priority
 *  problem plus the concrete next step; returns quietly when the server is
 *  usable (untested-but-newer versions only produce warnings on purpose). */
export function assertUsable(report: FeatureReport): void {
	if (report.problems.length === 0) return;
	const problem = [...report.problems].sort((a, b) => problemRank(a) - problemRank(b))[0];
	const code = problemCode(problem) ?? "protocol";
	throw new AgyCompatError(code, `${withoutCode(problem)} ${ACTION[code]}`, report.problems);
}

/** Human-readable lines for `/agy-native doctor`: version status, feature
 *  flags and fallbacks. The provider keeps running. */
export function formatFeatureReport(report: FeatureReport): string[] {
	const flags = Object.entries(report.features)
		.map(([name, enabled]) => `${name}=${enabled ? "yes" : "no"}`)
		.join(" ");
	return [
		`agy ${report.agyVersion || "(unknown)"} — ${report.versionStatus} (ACP protocol ${Number.isInteger(report.protocolVersion) ? report.protocolVersion : "?"})`,
		`features: ${flags}`,
		`auth: ${report.authMethods.length > 0 ? report.authMethods.join(", ") : "(none advertised)"}`,
		...report.problems.map((problem) => `problem: ${problem}`),
		...report.warnings.map((warning) => `warning: ${warning}`),
	];
}
