// agy's own conversation store, read-only, plus the bridge's record of which agy conversation holds which pi session.
//
// agy keeps every conversation in `<gemini-dir>/antigravity-cli/conversations/<sessionId>.db` (SQLite) and can reopen
// it in a new process with ACP `session/resume` without replaying it (verified on agy 1.5.17: a codeword told in one
// process was recalled in the next, input served from cache). The bridge records, per pi session, the agy session id,
// the hash chain it holds and agy's step count; a continued pi session can then reattach instead of replaying history.
//
// Resuming is only safe when agy's conversation is exactly what the bridge left behind. The check reads agy's database
// read-only and sends nothing: any client prompt (USER_INPUT step) after the recorded step count means another client
// or branch continued it, and a missing or shorter conversation means it is gone. Both fall back to a full replay.
// Idea and step type taken from patlux/pi-antigravity-thin-client (src/session/agy-resume.ts, MIT).

import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { writeFileAtomic } from "./atomic-write.ts";

/** agy's `steps.step_type` for a prompt sent by a client. Measured on 1.5.17: 14 USER_INPUT, 15 PLANNER_RESPONSE,
 *  101 SYSTEM_MESSAGE (resume marker), 17 on failed attempts. */
export const USER_INPUT_STEP_TYPE = 14;

/** agy's `steps.step_type` for a failed backend attempt it is about to retry (an ERROR_MESSAGE step). Measured on
 *  agy 1.5.17/1.5.18: the payload holds "API error (attempt N): Error 503, Message: …, Status: UNAVAILABLE". agy 1.5.18
 *  no longer streams these as message chunks, so this store is the only per-session place they appear. */
export const ERROR_STEP_TYPE = 17;

export type ConversationSinceRecord = "continued" | "prompted" | "lost";

export interface BackendAttempt {
	idx: number;
	attempt: number;
	/** The backend error after the colon, e.g. `Error 503, Message: This model is …, Status: UNAVAILABLE`. */
	detail: string;
}

/** The text run ends at the next protobuf control byte (a field tag/length is a byte below 0x20 or a mangled one). */
const ATTEMPT_TEXT = /API error \(attempt (\d+)\):\s*([^\x00-\x1f\x7f\uFFFD]{1,600})/;
/** agy 1.5.25 can finish immediately with a terminal type-17 payload instead of retrying. Its status is a plain UTF-8
 *  run in the protobuf, with no `API error (attempt N)` wrapper (recorded: Claude AI credits exhausted). */
const TERMINAL_STATUS_TEXT =
	/((?:RESOURCE_EXHAUSTED|UNAVAILABLE|UNAUTHENTICATED|PERMISSION_DENIED|INVALID_ARGUMENT|NOT_FOUND|DEADLINE_EXCEEDED|INTERNAL|UNKNOWN)(?: \(code \d+\))?: [^\x00-\x1f\x7f\uFFFD]{1,600})/;
const TERMINAL_CREDITS_TEXT = "Your AI credits balance is too low to continue.";

/** Pull agy's retry or terminal backend error out of a step payload (a protobuf blob with plain UTF-8 runs inside). */
export function parseAttemptPayload(payload: unknown): { attempt: number; detail: string } | undefined {
	const text =
		typeof payload === "string" ? payload : payload instanceof Uint8Array ? Buffer.from(payload).toString("utf8") : undefined;
	if (!text) return undefined;
	const match = ATTEMPT_TEXT.exec(text);
	if (match) {
		// "..., Status: UNAVAILABLE, Details: []" may run straight into the next field's printable bytes; cut there.
		const detail = (match[2] as string).replace(/(Details: \[[^\]]*\]).*$/s, "$1").trim();
		return { attempt: Number(match[1]), detail };
	}
	const terminal = TERMINAL_STATUS_TEXT.exec(text);
	if (!terminal) return undefined;
	const credits = text.includes(TERMINAL_CREDITS_TEXT) ? `${TERMINAL_CREDITS_TEXT} ` : "";
	return { attempt: 1, detail: `${credits}${terminal[1].trim()}` };
}

/** Step count of a conversation (the number of recorded steps), or undefined when it cannot be read. */
export async function stepCount(geminiDir: string, sessionId: string): Promise<number | undefined> {
	return (await readConversationSteps(geminiDir, sessionId))?.steps;
}

/** agy's `steps.step_type` for a summary it made of the conversation on its own (seen in agy 1.6.4 stores). */
const COMPACTION_STEP_TYPE = 23;

/** True when agy summarized this conversation on its own after the first `fromStep` recorded steps. Read-only. */
export async function compactedSince(geminiDir: string, sessionId: string, fromStep: number): Promise<boolean> {
	if (!SESSION_ID.test(sessionId)) return false;
	const file = conversationDbPath(geminiDir, sessionId);
	if (!(await fileExists(file))) return false;
	const read = await runSqliteQuery<{ steps: number; promptsSince: number }>({ op: "steps", file, fromStep, stepType: COMPACTION_STEP_TYPE, busyTimeoutMs: STEPS_BUSY_TIMEOUT_MS });
	return (read?.promptsSince ?? 0) > 0;
}

/** agy's failed backend attempts in this conversation after the first `fromStep` recorded steps, oldest first. Read-only. */
async function readErrorRows(
	geminiDir: string,
	sessionId: string,
	fromStep: number,
	busyTimeoutMs = ATTEMPTS_BUSY_TIMEOUT_MS,
): Promise<Array<{ idx: unknown; payload: unknown }> | undefined> {
	if (!SESSION_ID.test(sessionId)) return undefined;
	const file = conversationDbPath(geminiDir, sessionId);
	if (!(await fileExists(file))) return undefined;
	return runSqliteQuery<Array<{ idx: unknown; payload: unknown }>>({
		op: "attempts",
		file,
		fromStep,
		stepType: ERROR_STEP_TYPE,
		busyTimeoutMs,
	});
}

export async function readBackendAttempts(geminiDir: string, sessionId: string, fromStep: number): Promise<BackendAttempt[] | undefined> {
	const rows = await readErrorRows(geminiDir, sessionId, fromStep);
	if (!rows) return undefined;
	const out: BackendAttempt[] = [];
	for (const row of rows) {
		const parsed = parseAttemptPayload(row.payload);
		if (parsed) out.push({ idx: Number(row.idx), ...parsed });
	}
	return out;
}

/** What one ERROR_MESSAGE step says. agy stores empty-reply discards and executor give-up as type-17 steps too. */
export type ErrorStepKind = "backend" | "emptyOutput" | "executor" | "other";

export interface ErrorStep {
	idx: number;
	kind: ErrorStepKind;
	/** Short, printable excerpt for traces (never used in error text as is). */
	detail: string;
}

const EMPTY_OUTPUT_TEXT = "Model produced invalid output";
const EXECUTOR_TEXT = /agent executor error:[^\x00-\x1f\x7f\uFFFD]{0,200}/;

export function classifyErrorPayload(payload: unknown): { kind: ErrorStepKind; detail: string } {
	const text = typeof payload === "string" ? payload : payload instanceof Uint8Array ? Buffer.from(payload).toString("utf8") : "";
	// First: its stack trace could contain a status word the generic terminal-status pattern would take as a backend error.
	if (text.includes(EMPTY_OUTPUT_TEXT)) return { kind: "emptyOutput", detail: EMPTY_OUTPUT_TEXT };
	const backend = parseAttemptPayload(payload);
	if (backend) return { kind: "backend", detail: `attempt ${backend.attempt}: ${backend.detail}` };
	const executor = EXECUTOR_TEXT.exec(text);
	if (executor) return { kind: "executor", detail: executor[0].trim() };
	const run = /[^\x00-\x1f\x7f\uFFFD]{12,}/.exec(text);
	return { kind: "other", detail: (run?.[0] ?? "").slice(0, 160) };
}

/** Every ERROR_MESSAGE step of this conversation after the first `fromStep` recorded steps, classified. Read-only. */
export async function readErrorSteps(geminiDir: string, sessionId: string, fromStep: number): Promise<ErrorStep[] | undefined> {
	const rows = await readErrorRows(geminiDir, sessionId, fromStep, STEPS_BUSY_TIMEOUT_MS);
	if (!rows) return undefined;
	return rows.map((row) => ({ idx: Number(row.idx), ...classifyErrorPayload(row.payload) }));
}

export function conversationDbPath(geminiDir: string, sessionId: string): string {
	return path.join(geminiDir, "antigravity-cli", "conversations", `${sessionId}.db`);
}

/** agy session ids are UUIDs; anything else is never used in a path. */
const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;
/** Low busy timeout for the 1s poll: a contended tick skips cleanly instead of piling up locks. */
const ATTEMPTS_BUSY_TIMEOUT_MS = 25;
const STEPS_BUSY_TIMEOUT_MS = 1_500;
const WORKER_IDLE_MS = 30_000;

async function fileExists(file: string): Promise<boolean> {
	try {
		await access(file);
		return true;
	} catch {
		return false;
	}
}

interface SqliteQueryRequest {
	op: "attempts" | "steps";
	file: string;
	fromStep: number;
	stepType: number;
	busyTimeoutMs: number;
}

// Step reads take a recorded step count, not an `idx` value: ORDER BY idx defines the conversation order and the first
// `fromStep` rows are the recorded prefix, so gapped or non-zero-based `idx` values still select exactly the steps
// added after it. When no row remains at that offset the scalar subquery is NULL and `idx >= NULL` matches nothing.
const TOTAL_STEPS_SQL = "SELECT COUNT(*) AS n FROM steps";
const ATTEMPTS_SQL =
	"SELECT idx, step_payload AS payload FROM steps " +
	"WHERE step_type = ? AND idx >= (SELECT idx FROM steps ORDER BY idx LIMIT 1 OFFSET ?) ORDER BY idx";
const PROMPTS_SINCE_SQL =
	"SELECT COUNT(*) AS n FROM steps WHERE step_type = ? AND idx >= (SELECT idx FROM steps ORDER BY idx LIMIT 1 OFFSET ?)";

// pi silences warnings by patching process.emitWarning on the main thread only; a worker has its own process object,
// so without this line Node's "SQLite is an experimental feature" warning would print into pi's terminal.
const SQLITE_WORKER_SOURCE = `
process.emitWarning = () => {};
const { parentPort } = require("node:worker_threads");
let sqlitePromise;
function getSqlite() {
	return (sqlitePromise ??= import("node:sqlite").catch(() => undefined));
}
parentPort.on("message", async (msg) => {
	const sqlite = await getSqlite();
	if (!sqlite) {
		parentPort.postMessage({ id: msg.id, value: undefined });
		return;
	}
	let db;
	let value;
	try {
		db = new sqlite.DatabaseSync(msg.file, { readOnly: true });
		db.exec("PRAGMA busy_timeout = " + Math.max(0, Math.floor(msg.busyTimeoutMs)));
		if (msg.op === "attempts") {
			value = db.prepare(${JSON.stringify(ATTEMPTS_SQL)}).all(msg.stepType, msg.fromStep);
		} else if (msg.op === "steps") {
			const total = db.prepare(${JSON.stringify(TOTAL_STEPS_SQL)}).get();
			const since = db.prepare(${JSON.stringify(PROMPTS_SINCE_SQL)}).get(msg.stepType, msg.fromStep);
			const steps = Number(total?.n);
			const promptsSince = Number(since?.n);
			value = Number.isFinite(steps) && Number.isFinite(promptsSince) ? { steps, promptsSince } : undefined;
		}
	} catch {
		value = undefined;
	} finally {
		try {
			db?.close();
		} catch {
			// already read
		}
	}
	// Post only after the read-only handle is closed so Windows callers never race unlink/cleanup with EBUSY.
	parentPort.postMessage({ id: msg.id, value });
});
`;

interface PendingQuery {
	resolve: (value: unknown) => void;
	timer: NodeJS.Timeout;
}

let sqliteWorker: Worker | undefined;
let sqliteWorkerUnavailable = false;
let sqliteWorkerIdleTimer: NodeJS.Timeout | undefined;
let sqliteQuerySeq = 0;
const pendingSqliteQueries = new Map<number, PendingQuery>();

function clearSqliteIdleTimer(): void {
	if (sqliteWorkerIdleTimer) {
		clearTimeout(sqliteWorkerIdleTimer);
		sqliteWorkerIdleTimer = undefined;
	}
}

function scheduleSqliteIdleShutdown(): void {
	clearSqliteIdleTimer();
	if (!sqliteWorker || pendingSqliteQueries.size > 0) return;
	sqliteWorkerIdleTimer = setTimeout(() => {
		sqliteWorkerIdleTimer = undefined;
		if (pendingSqliteQueries.size > 0) return;
		const worker = sqliteWorker;
		sqliteWorker = undefined;
		void worker?.terminate().catch(() => undefined);
	}, WORKER_IDLE_MS);
	sqliteWorkerIdleTimer.unref();
}

function dropSqliteWorker(target: Worker): void {
	if (sqliteWorker !== target) return;
	sqliteWorker = undefined;
	clearSqliteIdleTimer();
	for (const [id, entry] of pendingSqliteQueries) {
		clearTimeout(entry.timer);
		pendingSqliteQueries.delete(id);
		entry.resolve(undefined);
	}
}

function getSqliteWorker(): Worker | undefined {
	if (sqliteWorkerUnavailable) return undefined;
	if (sqliteWorker) return sqliteWorker;
	try {
		const worker = new Worker(SQLITE_WORKER_SOURCE, { eval: true });
		worker.on("message", (reply: { id?: number; value?: unknown }) => {
			if (typeof reply?.id !== "number") return;
			const entry = pendingSqliteQueries.get(reply.id);
			if (!entry) return;
			pendingSqliteQueries.delete(reply.id);
			clearTimeout(entry.timer);
			entry.resolve(reply.value);
			// Nothing outstanding: let the host exit instead of holding the loop for an idle worker.
			if (pendingSqliteQueries.size === 0) worker.unref();
			scheduleSqliteIdleShutdown();
		});
		worker.on("error", () => dropSqliteWorker(worker));
		worker.on("exit", () => dropSqliteWorker(worker));
		// Unref AFTER the listeners: attaching a `message` listener references the worker's port, so an unref taken before
		// it does not hold. This is what keeps a finished read from delaying the host's exit until the idle shutdown.
		worker.unref();
		sqliteWorker = worker;
		return worker;
	} catch {
		sqliteWorkerUnavailable = true;
		return undefined;
	}
}

type Sqlite = typeof import("node:sqlite");
let sqliteModule: Promise<Sqlite | undefined> | undefined;

/** Fallback when worker_threads is unavailable: run node:sqlite in-process. */
function loadSqlite(): Promise<Sqlite | undefined> {
	sqliteModule ??= import("node:sqlite").then(
		(module) => module,
		() => undefined,
	);
	return sqliteModule;
}

async function runSqliteInProcess<T>(request: SqliteQueryRequest): Promise<T | undefined> {
	const sqlite = await loadSqlite();
	if (!sqlite) return undefined;
	let db: import("node:sqlite").DatabaseSync | undefined;
	try {
		db = new sqlite.DatabaseSync(request.file, { readOnly: true });
		db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(request.busyTimeoutMs))}`);
		if (request.op === "attempts") {
			return db.prepare(ATTEMPTS_SQL).all(request.stepType, request.fromStep) as T;
		}
		const total = db.prepare(TOTAL_STEPS_SQL).get() as { n?: unknown } | undefined;
		const since = db.prepare(PROMPTS_SINCE_SQL).get(request.stepType, request.fromStep) as { n?: unknown } | undefined;
		const steps = Number(total?.n);
		const promptsSince = Number(since?.n);
		return (Number.isFinite(steps) && Number.isFinite(promptsSince) ? { steps, promptsSince } : undefined) as T | undefined;
	} catch {
		return undefined;
	} finally {
		try {
			db?.close();
		} catch {
			// already read; nothing to release
		}
	}
}

/** Offload synchronous DatabaseSync + PRAGMA busy_timeout queries to an unref'd worker thread so the main event loop
 *  never freezes while agy holds a write lock on the conversation DB. */
function runSqliteQuery<T>(request: SqliteQueryRequest): Promise<T | undefined> {
	const worker = getSqliteWorker();
	if (!worker) return runSqliteInProcess<T>(request);
	// The query is outstanding: hold the loop until it settles, then release it in the reply handler.
	worker.ref();
	clearSqliteIdleTimer();
	const id = ++sqliteQuerySeq;
	return new Promise<T | undefined>((resolve) => {
		const timer = setTimeout(() => {
			if (!pendingSqliteQueries.delete(id)) return;
			resolve(undefined);
			// A timed-out worker is likely wedged on a lock: retire it so subsequent reads get a fresh worker.
			const stuck = sqliteWorker;
			if (stuck === worker) {
				dropSqliteWorker(worker);
				void worker.terminate().catch(() => undefined);
			} else if (pendingSqliteQueries.size === 0) {
				worker.unref();
			}
		}, request.busyTimeoutMs + 2_000);
		timer.unref();
		pendingSqliteQueries.set(id, {
			resolve: (value) => resolve(value as T | undefined),
			timer,
		});
		try {
			worker.postMessage({ id, ...request });
		} catch {
			if (pendingSqliteQueries.delete(id)) {
				clearTimeout(timer);
				resolve(undefined);
			}
			dropSqliteWorker(worker);
		}
	});
}

/** Read `{steps, userInputs after the first fromStep recorded steps}` from agy's conversation db, or undefined when it cannot be read. */
export async function readConversationSteps(
	geminiDir: string,
	sessionId: string,
	fromStep = 0,
): Promise<{ steps: number; promptsSince: number } | undefined> {
	if (!SESSION_ID.test(sessionId)) return undefined;
	const file = conversationDbPath(geminiDir, sessionId);
	if (!(await fileExists(file))) return undefined;
	return runSqliteQuery<{ steps: number; promptsSince: number }>({
		op: "steps",
		file,
		fromStep,
		stepType: USER_INPUT_STEP_TYPE,
		busyTimeoutMs: STEPS_BUSY_TIMEOUT_MS,
	});
}

/** What happened to agy's conversation since the bridge recorded `steps`. Read-only; sends nothing to agy. */
export async function checkConversation(geminiDir: string, sessionId: string, steps: number): Promise<ConversationSinceRecord> {
	const now = await readConversationSteps(geminiDir, sessionId, steps);
	if (!now || now.steps < steps) return "lost";
	return now.promptsSince > 0 ? "prompted" : "continued";
}

// ---- resume records ----------------------------------------------------------------------------------------------

export interface ResumeRecord {
	acpSessionId: string;
	/** Length of the hash chain agy holds (seed + one link per message). */
	chainLength: number;
	/** Last link of that chain. Each link hashes its predecessor, so equal last links at equal length prove the whole
	 *  prefix (system prompt, tools, model, thinking level and every message) is identical. */
	chainLast: string;
	/** agy's step count when the record was written; the check looks for client prompts after it. */
	steps: number;
	savedAt: number;
	/** How agy ran the conversation. "default-agent" (0.5.0+): standard quota rate. Records without it come from
	 *  0.4.x, whose conversations were custom-agent sessions (~4x quota per token): those are never resumed. */
	mode?: "default-agent";
}

interface ResumeFile {
	version: 1;
	sessions: Record<string, ResumeRecord>;
}

const MAX_RECORDS = 200;

function isRecord(value: unknown): value is ResumeRecord {
	if (!value || typeof value !== "object") return false;
	const r = value as Record<string, unknown>;
	return (
		typeof r.acpSessionId === "string" &&
		SESSION_ID.test(r.acpSessionId) &&
		typeof r.chainLength === "number" &&
		typeof r.chainLast === "string" &&
		typeof r.steps === "number" &&
		typeof r.savedAt === "number"
	);
}

/** pi session id -> record, persisted next to an account's agy dir. No long-lived cache: every read goes to disk and
 *  every change is a read-modify-write of one key, serialized within this process, so records written by another pi
 *  process (a subagent, a second window) survive. Two processes writing in the same instant can still lose one record,
 *  which only costs that session one replay. */
export class ResumeStore {
	readonly file: string;
	#writing: Promise<void> = Promise.resolve();

	constructor(file: string) {
		this.file = file;
	}

	async #read(): Promise<Map<string, ResumeRecord>> {
		const map = new Map<string, ResumeRecord>();
		try {
			const parsed = JSON.parse(await readFile(this.file, "utf8")) as Partial<ResumeFile>;
			for (const [key, value] of Object.entries(parsed.sessions ?? {})) if (isRecord(value)) map.set(key, value);
		} catch {
			// missing or unreadable: empty
		}
		return map;
	}

	async get(piSessionId: string): Promise<ResumeRecord | undefined> {
		await this.#writing.catch(() => undefined);
		return (await this.#read()).get(piSessionId);
	}

	set(piSessionId: string, record: ResumeRecord): Promise<void> {
		return this.#update((map) => {
			map.delete(piSessionId); // re-insert: most recent last
			map.set(piSessionId, record);
			while (map.size > MAX_RECORDS) map.delete(map.keys().next().value as string);
			return true;
		});
	}

	delete(piSessionId: string): Promise<void> {
		return this.#update((map) => map.delete(piSessionId));
	}

	#update(change: (map: Map<string, ResumeRecord>) => boolean): Promise<void> {
		const run = async (): Promise<void> => {
			const map = await this.#read();
			if (!change(map)) return;
			const body: ResumeFile = { version: 1, sessions: Object.fromEntries(map) };
			await writeFileAtomic(this.file, `${JSON.stringify(body)}\n`);
		};
		this.#writing = this.#writing.then(run, run);
		return this.#writing;
	}
}