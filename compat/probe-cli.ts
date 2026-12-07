// `npm run compat:probe` — report drift between the installed agy and a
// committed baseline. Zero cost: no prompt is sent (see compat/probe.ts).
//
// Exit codes (same scheme as the SDK canary):
//   0  identical to the baseline
//   1  additive changes only, or no baseline recorded yet (review, then re-record)
//   2  breaking changes (stop; see UPGRADING.md)
//   3  the probe itself failed (agy not runnable, handshake failed, bad usage)
//
// The logic lives in runProbeCli() so the test suite drives exit codes through
// the library instead of spawning a process.

import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_BASELINE_DIR,
	PROBE_SCHEMA,
	baselinePathFor,
	collectSnapshot,
	createAgyRunner,
	diffSnapshots,
	exitCodeForStatus,
	findBaseline,
	formatProbeReport,
	readSnapshot,
	statusOf,
	writeSnapshot,
	type AgyProbeRunner,
	type ProbeRunner,
	type ProbeSnapshot,
} from "./probe.ts";

const USAGE = [
	"usage: npm run compat:probe -- [--record] [--json] [--baselines <dir>]",
	"",
	"  free drift probe: agy --version/--help, agy acp --help, agy models and one",
	"  ACP initialize + session/new handshake. No prompt, no model call, no quota.",
	"",
	"  --record        write compat/baselines/agy-<version>.json from the installed agy",
	"  --json          machine-readable result on stdout",
	"  --baselines     baseline directory (default compat/baselines)",
	"",
	"  exit 0 identical, 1 additive only (or no baseline), 2 breaking, 3 probe failure",
].join("\n");

export interface ProbeCliDeps {
	/** Injected runner (tests replay fixtures); omitted = spawn the real agy. */
	runner?: ProbeRunner;
	baselinesDir?: string;
	out?: (line: string) => void;
	err?: (line: string) => void;
	now?: () => Date;
}

interface ParsedArgs {
	record: boolean;
	json: boolean;
	help: boolean;
	baselinesDir?: string;
	error?: string;
}

export function parseProbeArgs(argv: string[]): ParsedArgs {
	const parsed: ParsedArgs = { record: false, json: false, help: false };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--record") parsed.record = true;
		else if (arg === "--json") parsed.json = true;
		else if (arg === "--help" || arg === "-h") parsed.help = true;
		else if (arg === "--baselines") {
			const value = argv[index + 1];
			if (value === undefined || value.startsWith("--")) parsed.error = "--baselines needs a directory";
			else {
				parsed.baselinesDir = value;
				index += 1;
			}
		} else parsed.error = `unknown argument: ${arg}`;
	}
	return parsed;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const isAgyRunner = (runner: ProbeRunner): runner is AgyProbeRunner =>
	typeof (runner as AgyProbeRunner).dispose === "function";

export async function runProbeCli(argv: string[], deps: ProbeCliDeps = {}): Promise<number> {
	const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`));
	const err = deps.err ?? ((line: string) => process.stderr.write(`${line}\n`));
	const parsed = parseProbeArgs(argv);
	if (parsed.help) {
		out(USAGE);
		return 0;
	}
	if (parsed.error !== undefined) {
		err(parsed.error);
		err(USAGE);
		return 3;
	}

	const baselinesDir = parsed.baselinesDir ?? deps.baselinesDir ?? DEFAULT_BASELINE_DIR;
	const runner = deps.runner ?? createAgyRunner();
	const ownsRunner = deps.runner === undefined;

	try {
		let snapshot: ProbeSnapshot;
		try {
			snapshot = await collectSnapshot(runner, { now: deps.now });
		} catch (cause) {
			err(`compat probe failed: ${message(cause)}`);
			err(
				"Nothing was recorded. Check `agy --version` first (and AGY_BIN if agy is not on PATH). " +
					"This probe never sends a prompt, so a failure here is never a quota problem.",
			);
			return 3;
		}

		if (parsed.record) {
			const target = baselinePathFor(baselinesDir, snapshot.agyVersion);
			try {
				await mkdir(dirname(target), { recursive: true });
				await writeSnapshot(target, snapshot);
			} catch (cause) {
				err(`compat probe: cannot write ${target}: ${message(cause)}`);
				return 3;
			}
			if (parsed.json) {
				out(JSON.stringify({ schema: PROBE_SCHEMA, status: "recorded", agyVersion: snapshot.agyVersion, baseline: target }, null, "\t"));
			} else {
				out(`recorded ${target}`);
				out(
					`  ${snapshot.helpFlags.length} agy flags, ${snapshot.acpHelpFlags.length} agy acp flags, ${snapshot.models.length} models, ` +
						`${snapshot.session.configOptions.length} config options, ${snapshot.session.modelIds.length} session models`,
				);
				out("  review the diff before committing the baseline (see UPGRADING.md).");
			}
			return 0;
		}

		const found = await findBaseline(baselinesDir, snapshot.agyVersion);
		if (found === undefined) {
			if (parsed.json) {
				out(
					JSON.stringify(
						{ schema: PROBE_SCHEMA, status: "no-baseline", agyVersion: snapshot.agyVersion, breaking: [], additive: [] },
						null,
						"\t",
					),
				);
			} else {
				out(formatProbeReport({ current: snapshot, status: "no-baseline" }));
			}
			return 1;
		}

		const baseline = await readSnapshot(found.path);
		const diff = diffSnapshots(baseline, snapshot);
		const status = statusOf(diff);
		if (parsed.json) {
			out(
				JSON.stringify(
					{
						schema: PROBE_SCHEMA,
						status,
						agyVersion: snapshot.agyVersion,
						baseline: { version: baseline.agyVersion, path: found.path, exact: found.exact },
						breaking: diff.breaking,
						additive: diff.additive,
					},
					null,
					"\t",
				),
			);
		} else {
			out(formatProbeReport({ current: snapshot, baseline, baselinePath: found.path, diff, status }));
			if (!found.exact) out(`  (compared with the nearest older baseline ${baseline.agyVersion})`);
			if (diff.breaking.length > 0) err("compat probe: breaking drift — see the report above and UPGRADING.md.");
			else if (diff.additive.length > 0) err("compat probe: additive drift — review, then re-record the baseline.");
		}
		return exitCodeForStatus(status);
	} catch (cause) {
		err(`compat probe failed: ${message(cause)}`);
		return 3;
	} finally {
		if (ownsRunner && isAgyRunner(runner)) await runner.dispose();
	}
}

const invokedDirectly = (): boolean => {
	const entry = process.argv[1];
	if (entry === undefined) return false;
	const self = fileURLToPath(import.meta.url);
	const normalize = (path: string): string => {
		const slashed = resolve(path).replace(/\\/g, "/");
		return process.platform === "win32" ? slashed.toLowerCase() : slashed;
	};
	return normalize(entry) === normalize(self);
};

if (invokedDirectly()) {
	process.exitCode = await runProbeCli(process.argv.slice(2));
}
