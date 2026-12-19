// Why did agy go silent? Read-only evidence gathered when the silence guard fires.
//
// Recorded stalls (2026-12-06 … 2026-12-11, agy 1.5.27–1.5.29) had three causes, none visible on the ACP stream:
//   - a backend transport retry that only agy's server log shows (`retry.go] CallWithRetry: attempt 1 failed
//     (transport error (Unavailable, HTTP 503): …)`, 83 s after the prompt, no conversation step at all);
//   - agy discarding empty model replies and retrying on its own (ERROR_MESSAGE steps "Model produced invalid output"),
//     then giving up ("agent executor error: … Output retries exhausted");
//   - a generate request whose stream never answered (nothing recorded anywhere).
// The conversation store belongs to this session alone, so its steps may shape the error text. agy's server log is per
// process and a process serves several sessions at once, so a log line only names the cause when no other session of
// that process was busy; otherwise it is traced but not reported.

import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { readErrorSteps, type ErrorStep } from "./conversation-store.ts";

const LOG_TAIL_BYTES = 512 * 1024;
const MAX_EXCERPTS = 4;

export interface AgyLogLine {
	at: number;
	level: "I" | "W" | "E" | "F";
	source: string;
	text: string;
}

/** glog line: `I1211 14:10:18.918632   12122 retry.go:64] text` in local time, without a year. */
const GLOG = /^([IWEF])(\d\d)(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{1,6})\s+\d+ ([^\]]+)\] ?(.*)$/;

export function parseAgyLogLine(line: string, now = Date.now()): AgyLogLine | undefined {
	const m = GLOG.exec(line);
	if (!m) return undefined;
	const year = new Date(now).getFullYear();
	const parts = [Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), Math.floor(Number(m[7].padEnd(6, "0")) / 1000)] as const;
	let at = new Date(year, ...parts).getTime();
	// A December line read in January belongs to last year.
	if (at > now + 86_400_000) at = new Date(year - 1, ...parts).getTime();
	return { at, level: m[1] as AgyLogLine["level"], source: m[8] as string, text: m[9] as string };
}

/** agy's own noise: signed-out caches of the keyring account, refused permission RPCs, telemetry. */
const NOISE = /not logged into Antigravity|request_permission RPC failed|cs path|Clearcut|play\.googleapis\.com|token source|Not reloading plugin/;

/** Lines that can explain a silent turn. */
export function isTelling(line: AgyLogLine): boolean {
	if (NOISE.test(line.text)) return false;
	if (/^retry\.go/.test(line.source)) return true;
	if (/Model produced invalid output|agent executor error|Output retries exhausted|HTTP [45]\d\d/.test(line.text)) return true;
	return line.level !== "I";
}

/** agy's server log of one process: the account's `--log-file`, else `<gemini-dir>/antigravity-cli/log/*-<pid>.log`. */
export async function findAgyLog(geminiDir: string | undefined, pid: number | undefined): Promise<string | undefined> {
	if (!geminiDir || pid === undefined) return undefined;
	const dir = path.join(geminiDir, "antigravity-cli", "log");
	const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith(`-${pid}.log`));
	let best: { file: string; mtime: number } | undefined;
	for (const name of names) {
		const file = path.join(dir, name);
		const mtime = await stat(file).then((s) => s.mtimeMs).catch(() => -1);
		if (mtime >= 0 && (!best || mtime > best.mtime)) best = { file, mtime };
	}
	return best?.file;
}

/** Telling lines of `file` logged between `since` and `now` (read from the last 512 KB only). */
export async function readAgyLogSince(file: string, since: number, now = Date.now()): Promise<AgyLogLine[] | undefined> {
	let handle;
	try {
		handle = await open(file, "r");
		const { size } = await handle.stat();
		const length = Math.min(size, LOG_TAIL_BYTES);
		const buffer = Buffer.alloc(length);
		await handle.read(buffer, 0, length, size - length);
		const lines = buffer.toString("utf8").split(/\r?\n/);
		if (size > length) lines.shift(); // the first line is cut
		const out: AgyLogLine[] = [];
		for (const raw of lines) {
			const line = parseAgyLogLine(raw, now);
			if (line && line.at >= since - 1000 && line.at <= now + 1000 && isTelling(line)) out.push(line);
		}
		return out;
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

const STATUS_NAME = /\b(UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|INTERNAL|UNKNOWN|NOT_FOUND)\b/;
/** gRPC CamelCase spelling (`transport error (Unavailable, HTTP 503)`), used when no upper-case name is present. */
const STATUS_CAMEL = /\b(Unavailable|ResourceExhausted|DeadlineExceeded|Internal)\b/;

/** "503 UNAVAILABLE" from a backend error text, or undefined. Only 429 and 5xx codes are kept: the text ends up in an
 *  error message, and the fallback classifier would read a quoted 401/403 as a sign-in failure that never rotates. */
export function statusOf(text: string): string | undefined {
	const raw = /\b(?:Error|code|HTTP)\s*(\d{3})\b/i.exec(text)?.[1];
	const code = raw && /^(?:429|5\d\d)$/.test(raw) ? raw : undefined;
	const name = STATUS_NAME.exec(text)?.[1] ?? STATUS_CAMEL.exec(text)?.[1]?.replace(/(?<=[a-z])(?=[A-Z])/g, "_").toUpperCase();
	if (!code && !name) return undefined;
	return [code, name].filter(Boolean).join(" ");
}

/** A count in error text. The fallback classifier reads any bare 100–599 as an HTTP status. */
function count(n: number): string {
	return n >= 100 ? "over 99" : String(n);
}

export interface StallDiagnosis {
	/** Appended to the stall error, e.g. ` (agy discarded 9 empty model replies)`; undefined when nothing is known. */
	suffix: string | undefined;
	/** One trace line with everything found, attributable or not. */
	trace: string;
}

export interface StallInput {
	geminiDir: string | undefined;
	acpSessionId: string;
	/** Conversation step count before the prompt; undefined when unreadable. */
	fromStep: number | undefined;
	startedAt: number;
	/** When the silence guard fired: log lines after it (cancel noise, other requests) are not part of the stall. */
	stalledAt?: number;
	pid: number | undefined;
	/** agy's server log of the process, when the caller knows it (extra accounts). */
	logFile?: string;
	/** No other session of this process was busy during the turn: its log lines belong to this turn. */
	exclusive: boolean;
	/** The model had streamed visible output for this long before the silence; undefined when it had sent none. */
	replyMs?: number;
	now?: number;
}

/** "40s" or "6 min": never a bare 100–599, which the fallback classifier reads as an HTTP status. */
function duration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	return seconds < 60 ? `${seconds}s` : `${count(Math.round(seconds / 60))} min`;
}

export async function diagnoseStall(input: StallInput): Promise<StallDiagnosis> {
	const steps: ErrorStep[] =
		input.geminiDir && input.fromStep !== undefined
			? ((await readErrorSteps(input.geminiDir, input.acpSessionId, input.fromStep).catch(() => undefined)) ?? [])
			: [];
	const logFile = input.logFile ?? (await findAgyLog(input.geminiDir, input.pid));
	const lines = logFile ? ((await readAgyLogSince(logFile, input.startedAt, input.stalledAt ?? input.now)) ?? []) : [];

	const backend = steps.filter((s) => s.kind === "backend");
	const empty = steps.filter((s) => s.kind === "emptyOutput");
	const executor = steps.filter((s) => s.kind === "executor");
	const parts: string[] = [];
	if (backend.length > 0) {
		const status = statusOf(backend[backend.length - 1]?.detail ?? "");
		parts.push(`agy recorded ${count(backend.length)} failed backend attempt${backend.length === 1 ? "" : "s"}${status ? `, last ${status}` : ""}`);
	}
	if (empty.length > 0) parts.push(`agy discarded ${count(empty.length)} empty model repl${empty.length === 1 ? "y" : "ies"}`);
	if (executor.length > 0) parts.push("agy's agent executor gave up");
	if (parts.length === 0 && input.exclusive) {
		const failure = [...lines]
			.reverse()
			.find((line) => (/^retry\.go/.test(line.source) || /HTTP [45]\d\d/.test(line.text)) && statusOf(line.text) !== undefined);
		const status = failure ? statusOf(failure.text) : undefined;
		// Only retry.go means agy was still trying; an executor error line is agy's final word.
		if (failure && status) parts.push(`agy log: backend ${status}${/^retry\.go/.test(failure.source) ? ", still retrying" : ""}`);
	}
	// The answer was streaming when agy went quiet. "Recorded no error" only when the store and the log have nothing at
	// all: an unclassified step, or a telling log line that may be another session's, is not "no error".
	if (parts.length === 0 && input.replyMs !== undefined) {
		const recorded = steps.length > 0 || lines.length > 0;
		parts.push(
			`the model's reply stream went silent mid-answer after ${duration(input.replyMs)} of output; ${recorded ? "no attributable cause found" : "agy recorded no error"}`,
		);
	}

	const kinds = steps.reduce<Record<string, number>>((acc, s) => ((acc[s.kind] = (acc[s.kind] ?? 0) + 1), acc), {});
	const excerpts = lines.slice(-MAX_EXCERPTS).map((line) => `${line.level} ${line.source}] ${line.text.slice(0, 160)}`);
	const trace =
		`stall-diagnosis: session=${input.acpSessionId} agyPid=${input.pid ?? "?"} fromStep=${input.fromStep ?? "?"} ` +
		`errorSteps=${JSON.stringify(kinds)} exclusive=${input.exclusive} replyMs=${input.replyMs ?? "none"} log=${logFile ? path.basename(logFile) : "none"}` +
		(excerpts.length ? ` agyLog: ${excerpts.join(" | ")}` : " agyLog: nothing telling since the prompt");
	return { suffix: parts.length ? ` (${parts.join("; ")})` : undefined, trace };
}
