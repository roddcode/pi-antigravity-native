// Runtime configuration: environment variables only (no file reads on the hot path).
// Every value has a documented default; invalid values fall back to the default instead of throwing.

import os from "node:os";
import path from "node:path";

function agentDir(env: Record<string, string | undefined>): string {
	return env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

export interface AgyConfig {
	/** The agy executable (PATH lookup when bare). */
	command: string;
	/** Root for everything this package owns on disk: staged carrier agent, private gemini dir, traces. */
	home: string;
	/** Kill the shared `agy acp` process after this long with no sessions and no requests. */
	idleExitMs: number;
	/** Close a pooled session after this long unused. */
	sessionTtlMs: number;
	/** Same, for a session whose last turn ended at a tool call: pi is running the tool and may take long
	 *  (a test suite, a user dialog), so the session is kept longer. */
	toolTtlMs: number;
	/** Maximum pooled (reusable) sessions. */
	maxSessions: number;
	/** No ACP traffic for this long during a turn => cancel, then kill. 0 disables. */
	silenceMs: number;
	/** After a cancel, wait this long for the prompt to settle before killing the process. */
	cancelGraceMs: number;
	/** Largest conversation resource we will send (bytes of UTF-8). */
	replayMaxBytes: number;
	/** Per-request timeout for ACP control calls (initialize, session/new, set_config_option). */
	controlTimeoutMs: number;
	/** Reattach continued pi sessions to agy's stored conversation with ACP `session/resume` instead of replaying
	 *  history (PI_AGY_RESUME=0 turns it off). */
	resume: boolean;
	/** Stop a turn that has produced no model output after agy's backend failed this many retried attempts in a row
	 *  (agy 1.5.18 retries 503/429 silently for minutes). 0 disables and leaves it to the silence guard. */
	backendRetries: number;
	/** Delete this package's own agy conversations (and their brain/annotation files) and stale account logs older than
	 *  this, except conversations a resume record still points to. agy stopped pruning on its own in 1.5.15. 0 keeps all. */
	keepMs: number;
	/** A visible answer right after a tool result that made no tool call yet hid at least this many reasoning/output
	 *  tokens is a phantom completion (it reports work no tool did); the bridge nudges it once. 0 disables. */
	phantomTokens: number;
	/** How long a session that has not completed a turn yet may take to end its own turn after a tool call, instead of
	 *  being cancelled at once. agy caches a session's prompt only after one completed turn. 0 cancels at once. */
	settleMs: number;
	/** How long a reply that already holds a complete tool call may take to add another before its turn is ended. */
	parallelMs: number;
	/** Passed to agy as `AGY_CLI_AUTO_COMPACT_OVERRIDE`, so Pi compacts a long conversation before agy summarizes it on
	 *  its own. A value already set in the environment wins; undefined ("off") keeps agy's default. */
	autoCompact: string | undefined;
	/** The agy config root whose user preferences (AI credits) the default account follows: `~/.gemini`, the one the
	 *  agy CLI itself uses. PI_AGY_FOLLOW_DIR overrides it; "off" disables following. */
	followDir: string | null;
	/** Total timeout for one `google_search` call, including discovery, pool admission and the ACP turn. */
	searchTimeoutMs: number;
	/** Total timeout for one `generate_image` call, including discovery, pool admission and the ACP turn. */
	imageTimeoutMs: number;
}

export const DEFAULT_CONFIG: Readonly<AgyConfig> = Object.freeze({
	command: "agy",
	home: path.join(agentDir(process.env), "pi-agy-bridge"),
	idleExitMs: 10 * 60_000,
	sessionTtlMs: 5 * 60_000,
	toolTtlMs: 30 * 60_000,
	// Per account process. Subagent fan-out runs many pi sessions on one account; an LRU-evicted session must replay its
	// history into a fresh agy session, which agy cannot serve from cache (measured: 44% misses at 6+ concurrent sessions
	// with 2). Idle sessions only cost memory in the agy process and still expire after their TTL.
	maxSessions: 8,
	silenceMs: 120_000,
	cancelGraceMs: 3_000,
	// Total replay budget; oversized replay is split into bounded sequential turns in stream.ts.
	replayMaxBytes: 8 * 1024 * 1024,
	controlTimeoutMs: 60_000,
	resume: true,
	backendRetries: 3,
	// Recorded 2026-12-11..17: phantom completions hid 54k-217k reasoning tokens; real post-tool answers hide <5.4k at p90.
	phantomTokens: 32_000,
	// Measured on agy 1.6.4: the turn ends about 145 ms after the call.
	settleMs: 2_000,
	parallelMs: 250,
	autoCompact: "95%",
	keepMs: 7 * 24 * 60 * 60_000,
	followDir: path.join(os.homedir(), ".gemini"),
	searchTimeoutMs: 90_000,
	imageTimeoutMs: 180_000,
});

/** Every environment variable loadConfig reads. pi resolves provider-scoped settings only through auth hooks, so the
 *  provider forwards these from `ctx.env()` to the runtime. */
export const CONFIG_ENV_NAMES = [
	"PI_AGY_COMMAND",
	"AGY_BIN",
	"PI_AGY_HOME",
	"PI_AGY_IDLE_MIN",
	"PI_AGY_SESSION_TTL_MIN",
	"PI_AGY_TOOL_TTL_MIN",
	"PI_AGY_MAX_SESSIONS",
	"PI_AGY_SILENCE_SEC",
	"PI_AGY_CANCEL_GRACE_MS",
	"PI_AGY_MAX_REPLAY_KB",
	"PI_AGY_CONTROL_TIMEOUT_SEC",
	"PI_AGY_RESUME",
	"PI_AGY_BACKEND_RETRIES",
	"PI_AGY_PHANTOM_TOKENS",
	"PI_AGY_SETTLE_MS",
	"PI_AGY_PARALLEL_MS",
	"PI_AGY_AUTO_COMPACT",
	"PI_AGY_KEEP_DAYS",
	"PI_AGY_FOLLOW_DIR",
	"PI_AGY_SEARCH_TIMEOUT_SEC",
	"PI_AGY_IMAGE_TIMEOUT_SEC",
] as const;

function positiveInt(value: string | undefined, fallback: number, scale = 1): number {
	if (value === undefined || value.trim() === "") return fallback;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed * scale) : fallback;
}

function keepWindow(value: string | undefined): number {
	const ms = positiveInt(value, DEFAULT_CONFIG.keepMs, 24 * 60 * 60_000);
	return ms === 0 && (value?.trim() ?? "") !== "" && Number(value) === 0 ? 0 : Math.max(ms, 24 * 60 * 60_000);
}

function autoCompact(value: string | undefined): string | undefined {
	const v = value?.trim();
	if (!v) return DEFAULT_CONFIG.autoCompact;
	return /^(off|0|false|no|none)$/i.test(v) ? undefined : v;
}

function followDir(value: string | undefined): string | null {
	const v = value?.trim();
	if (!v) return DEFAULT_CONFIG.followDir;
	return /^(off|0|false|no|none)$/i.test(v) ? null : v;
}

/** Resolve configuration from an environment. Pure: pass `process.env` or a test double. */
export function loadConfig(env: Record<string, string | undefined> = process.env): AgyConfig {
	const command = env.PI_AGY_COMMAND?.trim() || env.AGY_BIN?.trim() || DEFAULT_CONFIG.command;
	const home = env.PI_AGY_HOME?.trim() || path.join(agentDir(env), "pi-agy-bridge");
	return {
		command,
		home,
		idleExitMs: positiveInt(env.PI_AGY_IDLE_MIN, DEFAULT_CONFIG.idleExitMs, 60_000),
		sessionTtlMs: positiveInt(env.PI_AGY_SESSION_TTL_MIN, DEFAULT_CONFIG.sessionTtlMs, 60_000),
		toolTtlMs: positiveInt(env.PI_AGY_TOOL_TTL_MIN, DEFAULT_CONFIG.toolTtlMs, 60_000),
		maxSessions: Math.max(1, positiveInt(env.PI_AGY_MAX_SESSIONS, DEFAULT_CONFIG.maxSessions)),
		silenceMs: positiveInt(env.PI_AGY_SILENCE_SEC, DEFAULT_CONFIG.silenceMs, 1000),
		cancelGraceMs: positiveInt(env.PI_AGY_CANCEL_GRACE_MS, DEFAULT_CONFIG.cancelGraceMs),
		replayMaxBytes: Math.max(1024, positiveInt(env.PI_AGY_MAX_REPLAY_KB, DEFAULT_CONFIG.replayMaxBytes, 1024)),
		controlTimeoutMs: positiveInt(env.PI_AGY_CONTROL_TIMEOUT_SEC, DEFAULT_CONFIG.controlTimeoutMs, 1000),
		resume: !/^(0|false|off|no)$/i.test(env.PI_AGY_RESUME?.trim() ?? ""),
		backendRetries: positiveInt(env.PI_AGY_BACKEND_RETRIES, DEFAULT_CONFIG.backendRetries),
		phantomTokens: positiveInt(env.PI_AGY_PHANTOM_TOKENS, DEFAULT_CONFIG.phantomTokens),
		settleMs: positiveInt(env.PI_AGY_SETTLE_MS, DEFAULT_CONFIG.settleMs),
		parallelMs: positiveInt(env.PI_AGY_PARALLEL_MS, DEFAULT_CONFIG.parallelMs),
		autoCompact: autoCompact(env.PI_AGY_AUTO_COMPACT),
		// At least one day when enabled: shorter would race sessions still pooled (tool TTL 30 min) on POSIX.
		keepMs: keepWindow(env.PI_AGY_KEEP_DAYS),
		// Under node:test (NODE_TEST_CONTEXT) nothing is read from the user's real ~/.gemini unless a test asks for it.
		followDir: env.PI_AGY_FOLLOW_DIR === undefined && env.NODE_TEST_CONTEXT ? null : followDir(env.PI_AGY_FOLLOW_DIR),
		searchTimeoutMs: positiveInt(env.PI_AGY_SEARCH_TIMEOUT_SEC, DEFAULT_CONFIG.searchTimeoutMs, 1000),
		imageTimeoutMs: positiveInt(env.PI_AGY_IMAGE_TIMEOUT_SEC, DEFAULT_CONFIG.imageTimeoutMs, 1000),
	};
}
