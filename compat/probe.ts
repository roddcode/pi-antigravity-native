// Zero-cost drift probe for the installed agy.
//
// Everything here is FREE: `agy --version`, `agy --help`, `agy acp --help`,
// `agy models` and one ACP `initialize` + `session/new` handshake. No
// `session/prompt` is ever sent, so no model call and no quota is used.
//
// The snapshot is a stable, diffable description of what the running agy
// exposes:
//   - the flag inventory of `agy` and `agy acp`,
//   - the models `agy models` lists,
//   - the flattened ACP capabilities, agent name/version, auth methods,
//   - the `session/new` config options, modes, model ids and `_meta` keys.
// Volatile data (collection time, account tier values, model labels) is
// recorded for humans but never classified as a change.
//
// `ProbeRunner` is injectable: the test suite replays the recorded 1.5.3 output
// through a fake runner, production spawns the real binary in a temp cwd with a
// PRIVATE --gemini-dir (the user's ~/.gemini is never written) and kills only
// the process it spawned (terminateProcessTree).

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcSession } from "../src/acp/jsonrpc.ts";
import { terminateProcessTree, trackSpawnedIdentity } from "../src/acp/process-tree.ts";
import { compareVersions, parseVersion } from "../src/compat/features.ts";

export const PROBE_SCHEMA = 1;

export const DEFAULT_BASELINE_DIR = fileURLToPath(new URL("./baselines/", import.meta.url));

/** Client protocol version used for the handshake. Keep in sync with
 *  compat/matrix.json -> acp.protocolVersion (the probe must still run when the
 *  matrix itself is being edited, so it does not read the matrix). */
export const PROBE_PROTOCOL_VERSION = 1;

export const PROBE_CLIENT_INFO = {
	name: "pi-agy-bridge-compat-probe",
	title: "pi-agy-bridge zero-cost compat probe",
	version: "0.5.3",
} as const;

/** One failed probe step. `step` names the command or exchange. */
export class ProbeError extends Error {
	readonly step: string;

	constructor(step: string, message: string) {
		super(`${step}: ${message}`);
		this.name = "ProbeError";
		this.step = step;
	}
}

export interface CommandResult {
	stdout: string;
	stderr: string;
	code: number;
}

export interface AcpHandshake {
	/** Raw JSON-RPC `initialize` result. */
	initialize: unknown;
	/** Raw JSON-RPC `session/new` result. */
	sessionNew: unknown;
}

export interface ProbeRunner {
	runCommand(args: string[]): Promise<CommandResult>;
	acpHandshake(): Promise<AcpHandshake>;
	/** Does agy switch to its per-folder token file when SSH_CONNECTION is set (what extra accounts rely on)? Returns
	 *  the trigger that worked, or undefined. Optional: recorded fixtures and older runners do not have it. */
	fileStorageTrigger?(): Promise<string | undefined>;
}

export interface ProbeModel {
	id: string;
	label: string;
}

export interface ProbeConfigOption {
	id: string;
	type: string;
	values: string[];
}

export interface ProbeInitialize {
	protocolVersion: number;
	agentName: string;
	agentVersion: string;
	/** Dotted capability paths; `{}` capabilities become `true`. */
	capabilities: Record<string, boolean | string | number>;
	authMethodIds: string[];
}

export interface ProbeSession {
	configOptions: ProbeConfigOption[];
	modeIds: string[];
	modelIds: string[];
	metaKeys: string[];
}

export interface ProbeSnapshot {
	schema: number;
	agyVersion: string;
	collectedAt: string;
	helpFlags: string[];
	acpHelpFlags: string[];
	models: ProbeModel[];
	initialize: ProbeInitialize;
	session: ProbeSession;
	/** `SSH_CONNECTION` when agy used per-folder token storage under that variable (multi-account support); absent when
	 *  not measured. A baseline that has it and a current snapshot that lost it is breaking drift. */
	fileTokenStorageTrigger?: string;
}

export interface ProbeDiff {
	breaking: string[];
	additive: string[];
}

// ---------------------------------------------------------------------------
// Parsing recorded output
// ---------------------------------------------------------------------------

const FLAG_TOKEN = /^--?[A-Za-z0-9][A-Za-z0-9_.-]*$/;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** Flag inventory of a help text. Only the flag column of a line that starts with `-` counts (the text before the
 *  first run of two spaces, so `-v, --verbose` yields both flags), so prose and subcommand names never leak in.
 *  Colour codes are stripped first: a colourised help must not turn every flag into "removed". */
export function parseHelpFlags(text: string): string[] {
	const flags = new Set<string>();
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.replace(ANSI, "").trim();
		if (!line.startsWith("-")) continue;
		const column = line.split(/\s{2,}|\t/)[0] ?? "";
		for (const token of column.split(/[\s,]+/)) {
			if (FLAG_TOKEN.test(token)) flags.add(token);
		}
	}
	return [...flags].sort();
}

/** `agy models` output: `<id>\t<label>` lines after a "Fetching..." banner. */
export function parseModels(text: string): ProbeModel[] {
	const models: ProbeModel[] = [];
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === "") continue;
		const parts = line.includes("\t") ? line.split("\t") : line.split(/\s{2,}/);
		const id = (parts[0] ?? "").trim();
		// Real ids are lowercase (gemini-3.8-flash); a capitalised banner or header word ("Fetching", "ID") is not a model.
		if (!/^[a-z0-9][a-z0-9._:-]*$/.test(id)) continue;
		const label = parts.slice(1).join(" ").trim();
		models.push({ id, label: label === "" ? id : label });
	}
	models.sort((a, b) => a.id.localeCompare(b.id));
	return models;
}

/** `agy --version` prints a bare version ("1.5.3"); tolerate a prefix. */
export function parseVersionOutput(text: string): string | undefined {
	const match = /(\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?)/.exec(text);
	if (!match) return undefined;
	return parseVersion(match[1]) ? match[1] : undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** False when the field is absent, `false` or `null`; true for `{}` and `true`. */
const advertised = (value: unknown): boolean => value !== undefined && value !== null && value !== false;

/** Account-specific detail: the tier name/id/URI changes with billing, not with
 *  the protocol, so it must never show up as drift. */
const TIER_PATH = /(^|\.)_?tier$/;
const VOLATILE_PATH =
	/(^|\.)(account|email|emailAddress|upgradeUri|upgrade_uri|collectedAt|sessionId|session_id|requestId|currentValue|currentModelId|currentModeId)(\.|$)/;

/** Flatten ACP capabilities to dotted boolean/scalar paths. Empty capability
 *  objects count as `true`; tier *details* and request/session ids are dropped. */
export function flattenCapabilities(input: unknown, prefix = "", depth = 0): Record<string, boolean | string | number> {
	const flat: Record<string, boolean | string | number> = {};
	const walk = (value: unknown, path: string, level: number): void => {
		if (level > 8 || value === undefined || value === null) return;
		// Tier is account/billing detail. It is a scalar (`tier: true`) in the initialize capabilities and an object in
		// session/new, so it has to be dropped before the scalar branch below, not only for objects.
		if (TIER_PATH.test(path)) return;
		if (typeof value === "boolean" || typeof value === "string" || typeof value === "number") {
			if (!VOLATILE_PATH.test(path)) flat[path] = value;
			return;
		}
		if (Array.isArray(value)) return;
		if (!isRecord(value)) return;
		const keys = Object.keys(value);
		if (keys.length === 0) {
			if (!VOLATILE_PATH.test(path)) flat[path] = true;
			return;
		}
		for (const key of keys.sort()) walk(value[key], path === "" ? key : `${path}.${key}`, level + 1);
	};
	walk(input, prefix, depth);
	return flat;
}

const sortedUnique = (values: string[]): string[] => [...new Set(values)].sort((a, b) => a.localeCompare(b));

/** ACP `initialize` result -> flat initialize snapshot. */
export function initializeSnapshot(result: unknown): ProbeInitialize {
	const root = isRecord(result) ? result : {};
	const agentInfo = isRecord(root.agentInfo) ? root.agentInfo : isRecord(root.agent_info) ? root.agent_info : {};
	const rawProtocol = root.protocolVersion ?? root.protocol_version;
	const authMethodsRaw = Array.isArray(root.authMethods)
		? root.authMethods
		: Array.isArray(root.auth_methods)
			? root.auth_methods
			: [];
	const authMethodIds = sortedUnique(
		authMethodsRaw
			.map((entry) => (isRecord(entry) && typeof entry.id === "string" ? entry.id : undefined))
			.filter((id): id is string => id !== undefined),
	);
	return {
		protocolVersion: typeof rawProtocol === "number" ? rawProtocol : Number.NaN,
		agentName: typeof agentInfo.name === "string" ? agentInfo.name : "",
		agentVersion: typeof agentInfo.version === "string" ? agentInfo.version : "",
		capabilities: flattenCapabilities(root.agentCapabilities ?? root.agent_capabilities),
		authMethodIds,
	};
}

const stringFieldList = (values: unknown, field: string): string[] =>
	Array.isArray(values)
		? sortedUnique(values.filter(isRecord).map((entry) => (typeof entry[field] === "string" ? entry[field] : undefined)).filter((v): v is string => v !== undefined))
		: [];

/** ACP `session/new` result -> flat session snapshot. */
export function sessionSnapshot(result: unknown): ProbeSession {
	const root = isRecord(result) ? result : {};
	const rawOptions = Array.isArray(root.configOptions) ? root.configOptions : Array.isArray(root.config_options) ? root.config_options : [];
	const configOptions: ProbeConfigOption[] = rawOptions.filter(isRecord).map((entry) => ({
		id: typeof entry.id === "string" ? entry.id : "",
		type: typeof entry.type === "string" ? entry.type : typeof entry.category === "string" ? entry.category : "",
		values: Array.isArray(entry.options)
			? sortedUnique(entry.options.filter(isRecord).map((option) => (typeof option.value === "string" ? option.value : undefined)).filter((v): v is string => v !== undefined))
			: [],
	}));
	const modes = root.modes;
	const models = root.models;
	const meta = isRecord(root._meta) ? root._meta : undefined;
	return {
		configOptions: configOptions.filter((option) => option.id !== "").sort((a, b) => a.id.localeCompare(b.id)),
		modeIds: stringFieldList(isRecord(modes) ? modes.availableModes : undefined, "id"),
		modelIds: stringFieldList(isRecord(models) ? models.availableModels : undefined, "modelId"),
		metaKeys: meta ? Object.keys(meta).sort() : [],
	};
}

// ---------------------------------------------------------------------------
// collectSnapshot
// ---------------------------------------------------------------------------

export interface CollectOptions {
	/** Clock seam (tests pin `collectedAt`). */
	now?: () => Date;
}

const outputOf = (result: CommandResult): string => [result.stdout, result.stderr].filter((part) => part.trim() !== "").join("\n");

const tail = (text: string): string => {
	const trimmed = text.trim();
	if (trimmed === "") return "";
	const last = trimmed.split(/\r?\n/).at(-1) ?? trimmed;
	return ` (${last.slice(0, 300)})`;
};

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Run every free probe step and build the snapshot. Throws ProbeError naming
 *  the failing step; never sends a prompt. */
export async function collectSnapshot(runner: ProbeRunner, options: CollectOptions = {}): Promise<ProbeSnapshot> {
	const now = options.now ?? (() => new Date());
	const run = async (args: string[]): Promise<CommandResult> => {
		let result: CommandResult;
		try {
			result = await runner.runCommand(args);
		} catch (err) {
			if (err instanceof ProbeError) throw err;
			throw new ProbeError(`agy ${args.join(" ")}`, errorMessage(err));
		}
		if (result.code !== 0) {
			throw new ProbeError(`agy ${args.join(" ")}`, `exited with code ${result.code}${tail(result.stderr)}`);
		}
		return result;
	};

	const version = await run(["--version"]);
	const agyVersion = parseVersionOutput(outputOf(version));
	if (agyVersion === undefined) {
		throw new ProbeError("agy --version", `could not parse a version from ${JSON.stringify(outputOf(version).trim().slice(0, 120))}`);
	}
	const help = await run(["--help"]);
	const acpHelp = await run(["acp", "--help"]);
	const models = await run(["models"]);
	let handshake: AcpHandshake;
	try {
		handshake = await runner.acpHandshake();
	} catch (err) {
		if (err instanceof ProbeError) throw err;
		throw new ProbeError("agy acp handshake", errorMessage(err));
	}
	let trigger: string | undefined;
	if (runner.fileStorageTrigger) {
		try {
			trigger = await runner.fileStorageTrigger();
		} catch (err) {
			if (err instanceof ProbeError) throw err;
			throw new ProbeError("agy acp file-storage check", errorMessage(err));
		}
	}

	return {
		schema: PROBE_SCHEMA,
		agyVersion,
		collectedAt: now().toISOString(),
		helpFlags: parseHelpFlags(outputOf(help)),
		acpHelpFlags: parseHelpFlags(outputOf(acpHelp)),
		models: parseModels(outputOf(models)),
		initialize: initializeSnapshot(handshake.initialize),
		session: sessionSnapshot(handshake.sessionNew),
		...(trigger ? { fileTokenStorageTrigger: trigger } : {}),
	};
}

// ---------------------------------------------------------------------------
// diffSnapshots
// ---------------------------------------------------------------------------

const isScalar = (value: unknown): value is boolean | string | number =>
	typeof value === "boolean" || typeof value === "string" || typeof value === "number";

const scalar = (value: unknown): string => {
	if (typeof value === "string") return JSON.stringify(value);
	if (value === undefined) return "absent";
	return String(value);
};

/** Classify drift between a committed baseline and the current snapshot.
 *
 *  Breaking (the adapter or a user-visible feature would have to change):
 *    - removed `agy` / `agy acp` flag,
 *    - removed capability key or a changed capability value,
 *    - removed auth method, mode, session model, `agy models` entry or `_meta` key,
 *    - removed config option id or value, changed config option type,
 *    - changed protocolVersion, agent name or snapshot schema.
 *  Additive: anything new.
 *  Ignored: collectedAt, agy/agent version numbers, model labels, account tier. */
export function diffSnapshots(baseline: ProbeSnapshot, current: ProbeSnapshot): ProbeDiff {
	const breaking: string[] = [];
	const additive: string[] = [];

	const compareSets = (label: string, before: string[], after: string[]): void => {
		const beforeSet = new Set(before);
		const afterSet = new Set(after);
		for (const item of [...beforeSet].filter((value) => !afterSet.has(value)).sort()) {
			breaking.push(`${label} removed: ${item}`);
		}
		for (const item of [...afterSet].filter((value) => !beforeSet.has(value)).sort()) {
			additive.push(`${label} added: ${item}`);
		}
	};

	if (baseline.schema !== current.schema) {
		breaking.push(`snapshot schema changed: ${baseline.schema} -> ${current.schema}`);
	}
	if (!Object.is(baseline.initialize.protocolVersion, current.initialize.protocolVersion)) {
		breaking.push(
			`initialize.protocolVersion changed: ${scalar(baseline.initialize.protocolVersion)} -> ${scalar(current.initialize.protocolVersion)}`,
		);
	}
	if (baseline.initialize.agentName !== current.initialize.agentName) {
		breaking.push(
			`initialize.agentInfo.name changed: ${scalar(baseline.initialize.agentName)} -> ${scalar(current.initialize.agentName)}`,
		);
	}

	if (baseline.fileTokenStorageTrigger && current.fileTokenStorageTrigger !== baseline.fileTokenStorageTrigger) {
		breaking.push(
			`per-account token storage trigger lost: ${baseline.fileTokenStorageTrigger} -> ${current.fileTokenStorageTrigger ?? "none"} (extra accounts would stop; see UPGRADING.md)`,
		);
	} else if (!baseline.fileTokenStorageTrigger && current.fileTokenStorageTrigger) {
		additive.push(`per-account token storage trigger recorded: ${current.fileTokenStorageTrigger}`);
	}
	compareSets("agy flag", baseline.helpFlags, current.helpFlags);
	compareSets("agy acp flag", baseline.acpHelpFlags, current.acpHelpFlags);
	compareSets("auth method", baseline.initialize.authMethodIds, current.initialize.authMethodIds);
	compareSets("session mode", baseline.session.modeIds, current.session.modeIds);
	compareSets("session model", baseline.session.modelIds, current.session.modelIds);
	compareSets("agy models entry", baseline.models.map((model) => model.id), current.models.map((model) => model.id));
	compareSets("session _meta key", baseline.session.metaKeys, current.session.metaKeys);

	const beforeCaps = baseline.initialize.capabilities;
	const afterCaps = current.initialize.capabilities;
	for (const key of Object.keys(beforeCaps).sort()) {
		if (!(key in afterCaps)) {
			breaking.push(`capability removed: ${key}`);
			continue;
		}
		if (beforeCaps[key] !== afterCaps[key] && isScalar(beforeCaps[key]) && isScalar(afterCaps[key])) {
			breaking.push(`capability changed: ${key} ${scalar(beforeCaps[key])} -> ${scalar(afterCaps[key])}`);
		}
	}
	for (const key of Object.keys(afterCaps).sort()) {
		if (!(key in beforeCaps)) additive.push(`capability added: ${key} (${scalar(afterCaps[key])})`);
	}

	const beforeOptions = new Map(baseline.session.configOptions.map((option) => [option.id, option]));
	const afterOptions = new Map(current.session.configOptions.map((option) => [option.id, option]));
	for (const [id, option] of beforeOptions) {
		const next = afterOptions.get(id);
		if (!next) {
			breaking.push(`config option removed: ${id}`);
			continue;
		}
		if (option.type !== next.type) breaking.push(`config option type changed: ${id} ${scalar(option.type)} -> ${scalar(next.type)}`);
		compareSets(`config option value (${id})`, option.values, next.values);
	}
	for (const [id, option] of afterOptions) {
		if (!beforeOptions.has(id)) additive.push(`config option added: ${id} (${option.type === "" ? "untyped" : option.type})`);
	}

	return { breaking: breaking.sort(), additive: additive.sort() };
}

export type ProbeStatus = "identical" | "additive" | "breaking" | "no-baseline";

export function statusOf(diff: ProbeDiff): ProbeStatus {
	if (diff.breaking.length > 0) return "breaking";
	if (diff.additive.length > 0) return "additive";
	return "identical";
}

/** 0 identical, 1 additive (review, then re-record), 2 breaking. A missing
 *  baseline is 1: nothing is verified yet, so CI must not pass silently. */
export const exitCodeForStatus = (status: ProbeStatus): number => {
	if (status === "identical") return 0;
	if (status === "breaking") return 2;
	return 1;
};

const MAX_LISTED = 40;

const listSection = (title: string, items: string[]): string[] => {
	if (items.length === 0) return [`  ${title}: none`];
	const shown = items.slice(0, MAX_LISTED).map((item) => `    ${title === "added" ? "+" : "-"} ${item}`);
	if (items.length > MAX_LISTED) shown.push(`    ... ${items.length - MAX_LISTED} more`);
	return [`  ${title}:`, ...shown];
};

/** Printable report, grouped added/removed. */
export function formatProbeReport(input: {
	current: ProbeSnapshot;
	baseline?: ProbeSnapshot;
	baselinePath?: string;
	diff?: ProbeDiff;
	status: ProbeStatus;
}): string {
	const { current, baseline, diff, status } = input;
	const lines: string[] = [];
	const head = baseline
		? `agy drift probe — installed ${current.agyVersion}, baseline ${baseline.agyVersion}${input.baselinePath ? ` (${input.baselinePath})` : ""}`
		: `agy drift probe — installed ${current.agyVersion}, no baseline`;
	lines.push(head);
	lines.push(
		`  ${current.helpFlags.length} agy flags, ${current.acpHelpFlags.length} agy acp flags, ${current.models.length} models, ` +
			`${current.session.configOptions.length} config options, ${current.session.modelIds.length} session models`,
	);
	lines.push(
		`  initialize: protocol ${Number.isFinite(current.initialize.protocolVersion) ? current.initialize.protocolVersion : "?"}, ` +
			`agent ${JSON.stringify(current.initialize.agentName)} ${current.initialize.agentVersion}, ` +
			`${current.initialize.authMethodIds.length} auth methods`,
	);
	if (status === "no-baseline") {
		lines.push("");
		lines.push(`no baseline for agy ${current.agyVersion}.`);
		lines.push("  review the snapshot, then run: npm run compat:probe -- --record");
		return lines.join("\n");
	}
	const resolved = diff ?? { breaking: [], additive: [] };
	lines.push("");
	lines.push(`breaking: ${resolved.breaking.length}   additive: ${resolved.additive.length}`);
	lines.push(...listSection("added", resolved.additive));
	lines.push(...listSection("removed", resolved.breaking));
	lines.push("");
	lines.push(
		status === "identical"
			? "verdict: identical — nothing to do."
			: status === "additive"
				? "verdict: additive only — review, then re-record the baseline (npm run compat:probe -- --record) and update compat/matrix.json."
				: "verdict: BREAKING — stop, read `agy changelog`, adjust the adapter and add a fixture before touching the baseline (see UPGRADING.md).",
	);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Baseline files
// ---------------------------------------------------------------------------

export interface BaselineRef {
	path: string;
	version: string;
	exact: boolean;
}

const baselineFileName = (version: string): string => `agy-${version}.json`;

/** Serialize with a fixed key order and sorted collections, so re-recording a
 *  version that did not change produces an empty diff. */
export function serializeSnapshot(snapshot: ProbeSnapshot): string {
	const sortedRecord = (record: Record<string, boolean | string | number>): Record<string, boolean | string | number> =>
		Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
	const ordered = {
		schema: snapshot.schema,
		agyVersion: snapshot.agyVersion,
		collectedAt: snapshot.collectedAt,
		helpFlags: [...snapshot.helpFlags].sort(),
		acpHelpFlags: [...snapshot.acpHelpFlags].sort(),
		models: [...snapshot.models].map((model) => ({ id: model.id, label: model.label })).sort((a, b) => a.id.localeCompare(b.id)),
		initialize: {
			protocolVersion: Number.isFinite(snapshot.initialize.protocolVersion) ? snapshot.initialize.protocolVersion : null,
			agentName: snapshot.initialize.agentName,
			agentVersion: snapshot.initialize.agentVersion,
			capabilities: sortedRecord(snapshot.initialize.capabilities),
			authMethodIds: [...snapshot.initialize.authMethodIds].sort(),
		},
		session: {
			configOptions: [...snapshot.session.configOptions]
				.map((option) => ({ id: option.id, type: option.type, values: [...option.values].sort() }))
				.sort((a, b) => a.id.localeCompare(b.id)),
			modeIds: [...snapshot.session.modeIds].sort(),
			modelIds: [...snapshot.session.modelIds].sort(),
			metaKeys: [...snapshot.session.metaKeys].sort(),
		},
		...(snapshot.fileTokenStorageTrigger ? { fileTokenStorageTrigger: snapshot.fileTokenStorageTrigger } : {}),
	};
	return `${JSON.stringify(ordered, null, "\t")}\n`;
}

export async function writeSnapshot(path: string, snapshot: ProbeSnapshot): Promise<void> {
	await writeFile(path, serializeSnapshot(snapshot), "utf8");
}

const stringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string");

const parseOptionList = (value: unknown, issues: string[]): ProbeConfigOption[] => {
	if (!Array.isArray(value)) {
		issues.push("session.configOptions must be an array");
		return [];
	}
	const options: ProbeConfigOption[] = [];
	for (const [index, entry] of value.entries()) {
		if (!isRecord(entry) || typeof entry.id !== "string" || !stringArray(entry.values)) {
			issues.push(`session.configOptions[${index}] must be {id, type, values}`);
			continue;
		}
		options.push({ id: entry.id, type: typeof entry.type === "string" ? entry.type : "", values: entry.values });
	}
	return options;
};

/** Validate a stored baseline and return it in the in-memory shape (a hand
 *  edited file must fail loudly: a half-empty baseline makes every probe look
 *  additive). */
function parseBaselineSnapshot(raw: unknown, path: string): ProbeSnapshot {
	const issues: string[] = [];
	if (!isRecord(raw)) {
		throw new ProbeError(`baseline ${path}`, "is not a probe snapshot: the top level must be an object");
	}
	const root = raw;
	if (root.schema !== PROBE_SCHEMA) issues.push(`schema must be ${PROBE_SCHEMA}`);
	if (typeof root.agyVersion !== "string") issues.push("agyVersion must be a string");
	if (!stringArray(root.helpFlags)) issues.push("helpFlags must be a string array");
	if (!stringArray(root.acpHelpFlags)) issues.push("acpHelpFlags must be a string array");

	const models: ProbeModel[] = [];
	if (!Array.isArray(root.models)) {
		issues.push("models must be an array");
	} else {
		for (const [index, entry] of root.models.entries()) {
			if (!isRecord(entry) || typeof entry.id !== "string") {
				issues.push(`models[${index}] must be {id, label}`);
				continue;
			}
			models.push({ id: entry.id, label: typeof entry.label === "string" ? entry.label : entry.id });
		}
	}

	const initialize = isRecord(root.initialize) ? root.initialize : undefined;
	const capabilities: Record<string, boolean | string | number> = {};
	if (!initialize) {
		issues.push("initialize must be an object");
	} else {
		if (typeof initialize.agentName !== "string") issues.push("initialize.agentName must be a string");
		if (typeof initialize.agentVersion !== "string") issues.push("initialize.agentVersion must be a string");
		if (!stringArray(initialize.authMethodIds)) issues.push("initialize.authMethodIds must be a string array");
		if (typeof initialize.protocolVersion !== "number" && initialize.protocolVersion !== null) {
			issues.push("initialize.protocolVersion must be a number or null");
		}
		if (!isRecord(initialize.capabilities)) {
			issues.push("initialize.capabilities must be an object");
		} else {
			for (const [key, value] of Object.entries(initialize.capabilities)) {
				if (isScalar(value)) capabilities[key] = value;
				else issues.push(`initialize.capabilities.${key} must be a boolean, string or number`);
			}
		}
	}

	const session = isRecord(root.session) ? root.session : undefined;
	if (!session) {
		issues.push("session must be an object");
	}
	const configOptions = session ? parseOptionList(session.configOptions, issues) : [];
	if (session) {
		if (!stringArray(session.modeIds)) issues.push("session.modeIds must be a string array");
		if (!stringArray(session.modelIds)) issues.push("session.modelIds must be a string array");
		if (!stringArray(session.metaKeys)) issues.push("session.metaKeys must be a string array");
	}

	if (issues.length > 0 || initialize === undefined || session === undefined) {
		throw new ProbeError(`baseline ${path}`, `is not a probe snapshot: ${issues.join("; ") || "incomplete"}`);
	}

	const protocolRaw = initialize.protocolVersion;
	return {
		schema: PROBE_SCHEMA,
		agyVersion: root.agyVersion as string,
		collectedAt: typeof root.collectedAt === "string" ? root.collectedAt : "",
		helpFlags: root.helpFlags as string[],
		acpHelpFlags: root.acpHelpFlags as string[],
		models,
		initialize: {
			protocolVersion: typeof protocolRaw === "number" ? protocolRaw : Number.NaN,
			agentName: initialize.agentName as string,
			agentVersion: initialize.agentVersion as string,
			capabilities,
			authMethodIds: initialize.authMethodIds as string[],
		},
		session: {
			configOptions,
			modeIds: session.modeIds as string[],
			modelIds: session.modelIds as string[],
			metaKeys: session.metaKeys as string[],
		},
		...(typeof root.fileTokenStorageTrigger === "string" ? { fileTokenStorageTrigger: root.fileTokenStorageTrigger } : {}),
	};
}

/** Read a baseline file, with a clear error for a hand-edited or truncated
 *  file (a silently empty baseline would make every probe look additive). */
export async function readSnapshot(path: string): Promise<ProbeSnapshot> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (err) {
		throw new ProbeError(`baseline ${path}`, `cannot read it (${errorMessage(err)})`);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text) as unknown;
	} catch (err) {
		throw new ProbeError(`baseline ${path}`, `invalid JSON (${errorMessage(err)})`);
	}
	return parseBaselineSnapshot(raw, path);
}

/** Exact `agy-<version>.json` when present, else the nearest OLDER baseline
 *  (a newer baseline compared to an older agy would report every removal). */
export async function findBaseline(dir: string, version: string): Promise<BaselineRef | undefined> {
	let names: string[];
	try {
		names = await readdir(dir);
	} catch (err) {
		const code = err instanceof Error && "code" in err ? String((err as NodeJS.ErrnoException).code) : "unknown";
		if (code === "ENOENT") return undefined;
		throw new ProbeError(`baseline dir ${dir}`, `cannot list it (${code})`);
	}
	const candidates = names
		.map((name) => ({ name, match: /^agy-(.+)\.json$/.exec(name) }))
		.filter((entry): entry is { name: string; match: RegExpExecArray } => entry.match !== null)
		.map((entry) => ({ path: join(dir, entry.name), version: entry.match[1] }))
		.filter((entry) => parseVersion(entry.version) !== undefined);
	if (candidates.length === 0) return undefined;
	const exact = candidates.find((entry) => entry.version === version);
	if (exact) return { ...exact, exact: true };
	if (parseVersion(version) === undefined) return undefined;
	const older = candidates
		.filter((entry) => compareVersions(entry.version, version) < 0)
		.sort((a, b) => compareVersions(a.version, b.version));
	const nearest = older.at(-1);
	return nearest ? { ...nearest, exact: false } : undefined;
}

export const baselinePathFor = (dir: string, version: string): string => join(dir, baselineFileName(version));

// ---------------------------------------------------------------------------
// Real runner
// ---------------------------------------------------------------------------

/** AGY_BIN, else %LOCALAPPDATA%\agy\bin\agy.exe when it exists, else `agy`. */
export function defaultAgyBin(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.AGY_BIN?.trim();
	if (override) return override;
	const localAppData = env.LOCALAPPDATA?.trim();
	if (localAppData) {
		const candidate = join(localAppData, "agy", "bin", "agy.exe");
		if (existsSync(candidate)) return candidate;
	}
	return "agy";
}

export interface AgyRunnerOptions {
	agyBin?: string;
	/** `agy models` fetches from the network; keep this generous. */
	commandTimeoutMs?: number;
	handshakeTimeoutMs?: number;
	env?: NodeJS.ProcessEnv;
	tempRoot?: string;
}

export interface AgyProbeRunner extends ProbeRunner {
	readonly agyBin: string;
	/** Remove the temp workspace and the private gemini dir. */
	dispose(): Promise<void>;
}

const INITIALIZE_PARAMS = {
	protocolVersion: PROBE_PROTOCOL_VERSION,
	clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
	clientInfo: PROBE_CLIENT_INFO,
};

/** Real runner: every command runs in a fresh temp cwd; the ACP handshake uses
 *  `--gemini-dir <temp>` so the user's login is used without touching ~/.gemini.
 *  Only the spawned child is killed (exact PID, via terminateProcessTree). */
export function createAgyRunner(options: AgyRunnerOptions = {}): AgyProbeRunner {
	const agyBin = options.agyBin ?? defaultAgyBin();
	const commandTimeoutMs = options.commandTimeoutMs ?? 180_000;
	const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 120_000;
	const tempRoot = options.tempRoot ?? tmpdir();
	const env = { ...process.env, ...options.env };
	let workspace: string | undefined;
	let privateGeminiDir: string | undefined;

	const ensureWorkspace = async (): Promise<string> => {
		workspace ??= await mkdtemp(join(tempRoot, "pi-agy-probe-"));
		return workspace;
	};

	const dispose = async (): Promise<void> => {
		for (const dir of [workspace, privateGeminiDir]) {
			if (dir === undefined) continue;
			await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((err: unknown) => {
				// A locked dir must not fail the probe; report the reason once.
				process.stderr.write(`compat probe: could not remove ${dir} (${errorMessage(err)})\n`);
			});
		}
		workspace = undefined;
		privateGeminiDir = undefined;
	};

	const runCommand = async (args: string[], timeoutMs = commandTimeoutMs): Promise<CommandResult> => {
		const cwd = await ensureWorkspace();
		const label = `agy ${args.join(" ")}`;
		return await new Promise<CommandResult>((resolvePromise, rejectPromise) => {
			let child: ChildProcess;
			try {
				child = trackSpawnedIdentity(spawn(agyBin, args, { cwd, windowsHide: true, env }), agyBin);
			} catch (err) {
				rejectPromise(new ProbeError(label, `could not start ${agyBin}: ${errorMessage(err)}`));
				return;
			}
			let stdout = "";
			let stderr = "";
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const settle = (error?: Error, code = -1): void => {
				if (settled) return;
				settled = true;
				if (timer !== undefined) clearTimeout(timer);
				void terminateProcessTree(child);
				if (error) rejectPromise(error);
				else resolvePromise({ stdout, stderr, code });
			};
			timer = setTimeout(() => settle(new ProbeError(label, `timed out after ${timeoutMs}ms`)), timeoutMs);
			child.stdout?.setEncoding("utf8");
			child.stderr?.setEncoding("utf8");
			child.stdout?.on("data", (chunk: string) => {
				stdout += chunk;
			});
			child.stderr?.on("data", (chunk: string) => {
				stderr = (stderr + chunk).slice(-8192);
			});
			child.on("error", (err) => settle(new ProbeError(label, `could not start ${agyBin}: ${errorMessage(err)}`)));
			child.on("close", (code) => settle(undefined, code ?? -1));
		});
	};

	const acpHandshake = async (): Promise<AcpHandshake> => {
		const cwd = await ensureWorkspace();
		privateGeminiDir ??= await mkdtemp(join(tempRoot, "pi-agy-probe-gemini-"));
		const args = ["acp", "--gemini-dir", privateGeminiDir];
		const child = trackSpawnedIdentity(spawn(agyBin, args, { cwd, windowsHide: true, env }), agyBin);
		const session = new JsonRpcSession({
			send: (frame: string) => {
				child.stdin?.write(`${frame}\n`);
			},
			defaultTimeoutMs: handshakeTimeoutMs,
		});
		let stderr = "";
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => session.feed(chunk));
		child.stderr?.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-4096);
		});
		child.on("error", (err) => session.abortAll(`could not start ${agyBin}: ${errorMessage(err)}`));
		child.on("close", (code) => session.abortAll(`agy acp exited with code ${code ?? "?"} during the handshake${tail(stderr)}`));
		try {
			const initialize = await session.request("initialize", INITIALIZE_PARAMS, handshakeTimeoutMs);
			// One session so `session/new` reports configOptions/modes/models.
			// Deliberately no session/prompt: this probe must stay free.
			const sessionNew = await session.request("session/new", { cwd, mcpServers: [] }, handshakeTimeoutMs);
			return { initialize, sessionNew };
		} catch (err) {
			if (err instanceof ProbeError) throw err;
			throw new ProbeError("agy acp handshake", errorMessage(err));
		} finally {
			session.abortAll("probe finished");
			await terminateProcessTree(child);
		}
	};

	/** Start `agy acp` with SSH_CONNECTION on an empty private gemini dir and read agy's own log for the storage line.
	 *  agy resolves its token store lazily (measured on 1.5.14: the line appears while `session/new` runs), so one
	 *  `session/new` is sent; with no login in the empty dir it fails with "Authentication required", which is expected.
	 *  No prompt is sent and no existing login is touched. */
	const fileStorageTrigger = async (): Promise<string | undefined> => {
		const cwd = await ensureWorkspace();
		const geminiDir = await mkdtemp(join(tempRoot, "pi-agy-probe-storage-"));
		const logFile = join(geminiDir, "acp.log");
		const child = trackSpawnedIdentity(
			spawn(agyBin, ["acp", "--gemini-dir", geminiDir, "--log-file", logFile], {
				cwd,
				windowsHide: true,
				env: { ...env, SSH_CONNECTION: "pi-agy-probe 0 pi-agy-probe 0" },
			}),
			agyBin,
		);
		const session = new JsonRpcSession({
			send: (frame: string) => {
				child.stdin?.write(`${frame}\n`);
			},
			defaultTimeoutMs: handshakeTimeoutMs,
		});
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => session.feed(chunk));
		child.on("error", (err) => session.abortAll(`could not start ${agyBin}: ${errorMessage(err)}`));
		child.on("close", (code) => session.abortAll(`agy acp exited with code ${code ?? "?"} during the file-storage check`));
		try {
			await session.request("initialize", INITIALIZE_PARAMS, handshakeTimeoutMs);
			await session.request("session/new", { cwd, mcpServers: [] }, handshakeTimeoutMs).catch(() => undefined);
			const deadline = Date.now() + 10_000;
			while (Date.now() < deadline) {
				const text = await readFile(logFile, "utf8").catch(() => "");
				if (/Using file-based token storage/.test(text)) return "SSH_CONNECTION";
				if (/authenticated successfully as|Silent sign-in failed/.test(text)) return undefined;
				await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
			}
			return undefined;
		} finally {
			session.abortAll("probe finished");
			await terminateProcessTree(child);
			await rm(geminiDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
		}
	};

	return { agyBin, runCommand, acpHandshake, fileStorageTrigger, dispose };
}
