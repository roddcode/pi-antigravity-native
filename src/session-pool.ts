// Pool of ACP sessions on ONE shared `agy acp` process.
//
// Why one process: every pi session, subagent, advisor and side call that uses an agy model shares it, so a burst
// of callers never starts a burst of processes (the failure mode that spawned 26 Claude processes before).
// Why a pool: after a plain-text answer the agy session already holds the whole conversation, so the next turn can
// send only the new input. A session is reused only when the new context extends exactly what it has seen (prefix
// of the hash chain), the previous turn ended cleanly, and nobody invalidated it. Everything else replays history
// into a fresh session, which is always correct.

import { mkdir } from "node:fs/promises";
import path from "node:path";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { resolveAgyCommand } from "./acp/command.ts";
import { DEFAULT_ACCOUNT, type AuthMode } from "./accounts.ts";
import { AcpProcess } from "./acp/connection.ts";
import { JsonRpcResponseError } from "./acp/jsonrpc.ts";
import { ensureAgySettings, ensureStaging, type Staging } from "./acp/staging.ts";
import type { AcpConfigOption, AcpInitializeResult, AcpNewSessionResult } from "./acp/types.ts";
import type { AgyFeatures } from "./compat/features.ts";
import type { AgyConfig } from "./config.ts";
import { ConversationLocks } from "./conversation-lock.ts";
import { checkConversation, readConversationSteps, ResumeStore } from "./conversation-store.ts";
import {
	acquireDiscoveryLock,
	clearCachedDiscovery,
	discoveryStateDir,
	readCachedDiscoverySync,
	writeCachedDiscovery,
	type DiscoveryCacheKey,
	type DiscoveryLockHandle,
} from "./discovery-cache.ts";
import { AgyError, describeError, normalizeAgyError } from "./errors.ts";
import { registerHistoryRewriteHook } from "./pi-context-hook.ts";
import { isLinearContinuation } from "./transcript.ts";

export interface SessionRequest {
	/** pi session id from the stream options. Requests without one are never reused. */
	piSessionId: string | undefined;
	/** Hash chain of the context being sent: seed plus one hash per non-system message, newest input included. */
	chain: readonly string[];
	/** How many trailing messages of `chain` are new input the agy session has not seen. */
	latestCount: number;
	/** Value for the ACP `model` config option (base id, e.g. `gemini-3.8-flash`). */
	modelId: string;
	/** Value for the ACP `thought_level` config option; undefined leaves agy's default. */
	thoughtLevel: string | undefined;
	/** Text for `_meta.antigravity.systemPrompt.append` (pi system prompt plus the tool protocol). */
	systemAppend: string;
	/** Force the system text into the first prompt instead of the append hook (see AgyConfig.systemPrompt). */
	systemInline?: boolean;
}

export type LeaseOutcome =
	| {
			reusable: false;
			/** The turn sent agy content that differs from this request's transcript (a caller's `onPayload` hook rewrote
			 *  the prompt). The conversation no longer represents pi's history, so its resume record must not reattach it
			 *  later; other pooled sessions of that pi session are untouched. */
			dropRecord?: boolean;
	  }
	/** `awaitingTool`: the turn ended at a tool call, so pi is about to run a tool and come back with its result. */
	| { reusable: true; chain: readonly string[]; awaitingTool?: boolean };

export interface Lease {
	readonly process: AcpProcess;
	readonly acpSessionId: string;
	/** True when the agy session already holds the conversation prefix: send only the latest input. */
	readonly reused: boolean;
	/** True when a new session was copied from an idle session's prefix with `session/fork`. */
	readonly forked?: boolean;
	/** agy's data dir for this session (its conversation store lives below it); undefined before staging. */
	readonly geminiDir?: string;
	/** agy's session cwd (the bridge's private work dir). */
	readonly workDir?: string;
	/** True for a fresh session whose agy has no system-prompt hook: the caller must put the system text (pi's prompt
	 *  and the tool protocol) into this session's first prompt. Always false for a reused session. */
	readonly systemInline: boolean;
	/** True once agy completed a turn of this session in this process: only then does it cache the session's prompt. */
	readonly turnCompleted: boolean;
	markTurnCompleted(): void;
	/** Return the session (reusable) or discard it. Idempotent and never throws. */
	finish(outcome: LeaseOutcome): Promise<void>;
}

export interface Discovery {
	init: AcpInitializeResult;
	configOptions: AcpConfigOption[];
	models: AcpNewSessionResult["models"];
	meta: AcpNewSessionResult["_meta"];
	at: number;
}

/** Real use proved agy healthy, or proved it unusable in a way worth remembering (feeds the cheap availability check). */
export type HealthEvent = { ok: true; version?: string } | { ok: false; kind: "auth" | "compat"; message: string };

export interface PoolOptions {
	config: AgyConfig;
	/** Test seam: replace the argv passed to the agy executable. */
	buildArgs?: (staging: Staging) => string[];
	/** Reject an unusable agy (version/protocol) right after `initialize`. */
	validate?: (init: AcpInitializeResult) => void;
	/** Replace parts of the staging layout (an extra account's own `--gemini-dir` and work dir). The stage/carrier agent
	 *  stays shared. */
	stagingOverride?: Partial<Pick<Staging, "geminiDir" | "workDir">>;
	/** Arguments appended after the base argv (also after `buildArgs`), e.g. an account's `--log-file`. */
	extraArgs?: (staging: Staging) => string[];
	/** Runs before each process start, before the argv is built (e.g. choose this start's account log). */
	beforeStart?: () => Promise<void>;
	/** Runs when `beforeStart` succeeded but the process start failed before `onStarted`. */
	onStartFailed?: () => void;
	/** Runs once a started process passed the handshake, before it serves any session. */
	onStarted?: (proc: AcpProcess) => void;
	/** Identity guard. agy resolves its login lazily (measured on 1.5.14: the token-store and "authenticated as" lines
	 *  appear while the first `session/new` runs), so this is called once per process right after its first
	 *  `session/new` and before any model switch or prompt. A throw closes that session and stops the process.
	 *  `sessionFailure` is the error of that `session/new`, if it failed: the guard rethrows it unchanged when agy never
	 *  got as far as resolving its login (process stopped, timeout), so an ordinary reset is not reported as a guard
	 *  failure. */
	verifyProcess?: (proc: AcpProcess, sessionFailure: unknown) => Promise<void>;
	env?: NodeJS.ProcessEnv;
	/** Resolved right before each spawn (wins over `env`): an API-key account adds its key here, so a key changed in the
	 *  menu is used by the next process without rebuilding the pool. A throw fails the start with that error. */
	resolveEnv?: () => Promise<NodeJS.ProcessEnv | undefined>;
	/** ACP auth method to select right after `initialize` (API-key accounts: `gemini-api-key`). */
	authMethod?: string;
	/** Reattach continued pi sessions to agy's own stored conversation with `session/resume` (default true). */
	resume?: boolean;
	/** Account identity used to key and validate the persisted discovery cache. */
	discovery?: { accountId: string; authMode: AuthMode };
	log?: (message: string) => void;
	onHealth?: (event: HealthEvent) => void;
	/** Negotiated optional features, read when a session opens (after the handshake). Optional features that need
	 *  explicit negotiation (`sessionResume`, `sessionFork`) stay off when this callback is absent or does not say true. */
	features?: () => Pick<AgyFeatures, "systemPromptAppend" | "sessionClose"> &
		Partial<Pick<AgyFeatures, "sessionResume" | "sessionFork">>;
}

interface Entry {
	process: AcpProcess;
	acpSessionId: string;
	piSessionId: string | undefined;
	chain: readonly string[];
	busy: boolean;
	/** Invalidated while busy: discard instead of retaining when the turn ends. */
	stale: boolean;
	/** The last turn ended at a tool call (longer TTL). */
	waitingForTool: boolean;
	/** `#invalidationSeq` when the current lease began. */
	leasedAtSeq: number;
	/** agy has no system-prompt hook, so the first prompt of this session carries the system text. */
	systemInline: boolean;
	lastUsed: number;
	timer: NodeJS.Timeout | undefined;
	/** Bumped on every lease: a resume record started for an earlier turn is dropped once the session moved on. */
	generation?: number;
	/** See Lease.turnCompleted. */
	turnCompleted?: boolean;
}

function firstDifference(a: readonly string[], b: readonly string[]): number {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) return i;
	return n;
}

/** Wait `ms` for a discovery lock holder, rejecting promptly when this caller aborts. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
	return new Promise<void>((resolve, reject) => {
		let timer: NodeJS.Timeout;
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(signal.reason ?? new Error("aborted"));
		};
		timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

const DISCOVERY_OK_MS = 60_000;
const DISCOVERY_FAIL_MS = 10_000;

export class SessionPool {
	#config: AgyConfig;
	readonly #options: PoolOptions;
	readonly #entries = new Set<Entry>();
	readonly #leaseCounts = new WeakMap<AcpProcess, number>();
	#process: AcpProcess | undefined;
	/** A process quarantined after a turn on it ignored its cancel (see drainProcess): nothing new is admitted to it,
	 *  and it is stopped once the turns already running there end. */
	#draining: { process: AcpProcess; done: Promise<void>; release: () => void; retiring: boolean } | undefined;
	#starting: Promise<AcpProcess> | undefined;
	#startingProc: AcpProcess | undefined;
	/** `#generation` when `#starting` began; a later bump means that start is being torn down. */
	#startingGeneration = -1;
	#staging: Staging | undefined;
	#init: AcpInitializeResult | undefined;
	#idleTimer: NodeJS.Timeout | undefined;
	#open = true;
	#discovery: { value?: Discovery; error?: Error; at: number } | undefined;
	#discovering: Promise<Discovery> | undefined;
	#discoveryAbort: AbortController | undefined;
	#discoveryWaiters = 0;
	#closing = new Set<Promise<void>>();
	/** Acquisitions and discoveries that are running right now. They hold no registered entry until `session/new`
	 *  returns, so without this count the idle timer could stop the process under them. */
	#inflight = 0;
	/** Bumped by reset()/dispose(); a start that began in an older generation must not install its process. */
	#generation = 0;
	/** Invalidation sequence. An acquisition records it before its first await; if an invalidation for its pi session
	 *  (or for everything) lands while `session/new` is still running there is no entry yet to mark, so the turn checks
	 *  the sequence when it finishes and discards the session instead of retaining a stale mirror. */
	#invalidationSeq = 0;
	#invalidatedAll = 0;
	readonly #invalidatedAt = new Map<string, number>();
	/** Processes whose identity check passed (see PoolOptions.verifyProcess). */
	readonly #verified = new WeakSet<AcpProcess>();
	readonly #verifying = new WeakMap<AcpProcess, Promise<void>>();
	#resumeStore: ResumeStore | undefined;
	#locks: ConversationLocks | undefined;
	/** agy conversations being reattached right now: a concurrent request for the same one replays instead. */
	readonly #resuming = new Set<string>();
	/** Record writes in flight (awaited by dispose/reset so a test or shutdown never races a half-written file). */
	readonly #recording = new Set<Promise<void>>();

	constructor(options: PoolOptions) {
		this.#options = options;
		this.#config = options.config;
	}

	/** Register the invalidation hooks that keep pooled sessions honest. Returns an unregister function.
	 *  - pi-ai `registerSessionResourceCleanup`: `/fresh`, session end (id undefined = every session).
	 *  - pi-context's process-wide rewrite registry: boundary compaction and rollover rewrite history without
	 *    `session_compact`. Shake currently emits no notification; the prefix-hash check remains the correctness
	 *    backstop there and whenever cleanup/rewrite notification is missed. */
	attachHooks(): () => void {
		const offCleanup = registerSessionResourceCleanup((sessionId) => this.invalidate(sessionId ?? null));
		// A rewrite changes history, so the recorded agy conversation is wrong for it too. pi's resource cleanup also runs
		// on every normal session dispose (pi exit), where the record is exactly what a later `pi -c` resumes: keep it.
		const offRewrite = registerHistoryRewriteHook((piSessionId) => this.invalidate(piSessionId, { dropRecord: true }));
		return () => {
			offCleanup();
			offRewrite();
		};
	}

	/** The last successful discovery, without starting anything (menus, status lines and warm provider models). */
	get cachedDiscovery(): Discovery | undefined {
		if (this.#discovery) return this.#discovery.value;
		const persisted = this.#readPersistedDiscovery();
		if (!persisted) return undefined;
		this.#discovery = { value: persisted, at: Date.now() };
		return persisted;
	}

	#discoveryCacheKey(): DiscoveryCacheKey {
		const identity = this.#options.discovery;
		return {
			accountId: identity?.accountId ?? DEFAULT_ACCOUNT,
			authMode: identity?.authMode ?? "google",
			command: this.#config.command,
		};
	}

	#readPersistedDiscovery(): Discovery | undefined {
		if (this.#discovery?.error) return undefined;
		try {
			return readCachedDiscoverySync(this.#config.home, this.#discoveryCacheKey());
		} catch {
			return undefined;
		}
	}

	#tryPersistedDiscovery(): Discovery | undefined {
		const persisted = this.#readPersistedDiscovery();
		if (!persisted) return undefined;
		this.#discovery = { value: persisted, at: Date.now() };
		return persisted;
	}

	get processAlive(): boolean {
		return this.#process?.alive === true;
	}

	status(): {
		alive: boolean;
		pid: number | undefined;
		idle: number;
		busy: number;
		init: AcpInitializeResult | undefined;
		stderrTail: string;
		lastError: string | undefined;
	} {
		let idle = 0;
		let busy = 0;
		for (const entry of this.#entries) entry.busy ? busy++ : idle++;
		return {
			alive: this.processAlive,
			pid: this.#process?.child.pid,
			idle,
			busy,
			init: this.#init,
			stderrTail: this.#process?.stderrTail ?? "",
			lastError: this.#process?.lastError,
		};
	}

	// ---- process -----------------------------------------------------------------------------------------------

	async #ensureProcess(): Promise<AcpProcess> {
		if (!this.#open) throw new AgyError("exited", "agy is unavailable: pi-antigravity-native is shut down");
		// A quarantined process takes no new work: wait for it to retire, then start its replacement. Waiting here instead
		// of running a second agy lasts as long as the turns already admitted to it: whatever deadline each of those already
		// carried (the silence guard, pi's request timeout) ends it. Idle retained sessions were dropped when the drain
		// began, so they cannot hold it.
		while (this.#draining) await this.#draining.done;
		if (!this.#open) throw new AgyError("exited", "agy is unavailable: pi-antigravity-native is shut down");
		if (this.#process?.alive) return this.#process;
		// A start whose generation was bumped (an aborted discovery tore it down, or a reset) is failing on its way out;
		// joining it would hand this caller "reset while agy was starting". Let it finish, then start afresh.
		if (this.#starting && this.#startingGeneration !== this.#generation) await this.#starting.catch(() => undefined);
		if (this.#process?.alive) return this.#process;
		if (!this.#starting) {
			const started = this.#startProcess().finally(() => {
				if (this.#starting === started) this.#starting = undefined;
			});
			this.#starting = started;
			this.#startingGeneration = this.#generation;
		}
		return this.#starting;
	}

	async #startProcess(): Promise<AcpProcess> {
		const generation = this.#generation;
		const staging = (this.#staging ??= await this.#stage());
		const command = await resolveAgyCommand(this.#config.command, this.#options.env);
		let beforeStartRan = false;
		let started = false;
		let proc: AcpProcess | undefined;
		try {
			// Before the argv is built: it may choose this start's log file, which `extraArgs` then names.
			await this.#options.beforeStart?.();
			beforeStartRan = true;
		} catch (error) {
			// A local file problem (for example a log still locked by the previous process) is a start failure, retryable
			// for fallback chains. Only the error code goes into the message: the OS text (`EACCES: permission denied`)
			// would be read as a sign-in problem by the classifiers. The full error stays in `cause` and the trace.
			const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown";
			this.#options.log?.(`beforeStart failed: ${describeError(error)}`);
			throw new AgyError("spawn", `agy spawn failed: could not prepare the account log (${code}); retry`, { cause: error });
		}
		try {
			const args = [
				...(this.#options.buildArgs
					? this.#options.buildArgs(staging)
					: // No --agent: a custom agent is billed at ~4x the quota (see acp/staging.ts).
						["acp", "--gemini-dir", staging.geminiDir]),
				...(this.#options.extraArgs?.(staging) ?? []),
			];
			let env = this.#options.env;
			try {
				env = (await this.#options.resolveEnv?.()) ?? env;
			} catch (error) {
				this.#reportFailure(error);
				throw error;
			}
			const childEnv = env ?? process.env;
			if (this.#config.autoCompact && !childEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE) {
				env = { ...childEnv, AGY_CLI_AUTO_COMPACT_OVERRIDE: this.#config.autoCompact };
			}
			proc = AcpProcess.start({
				command,
				args,
				cwd: staging.workDir,
				env,
				controlTimeoutMs: this.#config.controlTimeoutMs,
				onStderr: this.#options.log ? (chunk) => this.#options.log?.(`agy stderr: ${chunk.trimEnd()}`) : undefined,
			});
			this.#startingProc = proc;
			let init: AcpInitializeResult;
			try {
				init = await proc.initialize();
			} catch (error) {
				const detail = describeError(error);
				await proc.dispose();
				throw new AgyError("spawn", `agy spawn failed: ${detail}`, { cause: error });
			}
			try {
				this.#options.validate?.(init);
			} catch (error) {
				await proc.dispose();
				this.#reportFailure(error);
				throw error;
			}
			const method = this.#options.authMethod;
			if (method) {
				const offered = (init.authMethods ?? []).map((entry) => entry.id);
				try {
					if (!offered.includes(method)) {
						throw new AgyError("compat", `pi-antigravity-native is unavailable: agy does not offer the ${method} sign-in method (offers ${offered.join(", ") || "none"})`);
					}
					await proc.authenticate(method).catch((error: unknown) => {
						// Only agy's own answer is a verdict on the credentials. A timeout or a process that died is a start failure:
						// retryable, and it must not hide the account behind a five-minute "logged out" hint.
						if (!(error instanceof JsonRpcResponseError)) {
							throw new AgyError("spawn", `agy spawn failed: the ${method} sign-in did not complete: ${describeError(error)}`, { cause: error });
						}
						throw new AgyError("auth", `agy authentication required (not logged in): the ${method} sign-in was refused: ${describeError(error)}`, { cause: error });
					});
				} catch (error) {
					await proc.dispose();
					this.#reportFailure(error);
					throw error;
				}
			}
			if (!this.#open) {
				await proc.dispose();
				throw new AgyError("exited", "agy is unavailable: pi-antigravity-native is shut down");
			}
			if (generation !== this.#generation) {
				await proc.dispose();
				throw new AgyError("spawn", "agy spawn failed: pi-antigravity-native was reset while agy was starting; retry");
			}
			this.#options.onStarted?.(proc);
			started = true;
			this.#process = proc;
			this.#init = init;
			void proc.exited.then(() => this.#onProcessExit(proc!));
			this.#options.log?.(`agy acp started (pid ${proc.child.pid})`);
			return proc;
		} finally {
			if (proc && this.#startingProc === proc) this.#startingProc = undefined;
			if (beforeStartRan && !started) this.#options.onStartFailed?.();
		}
	}

	/** `session/new`, plus the one-time identity check of a process (see PoolOptions.verifyProcess). A process that
	 *  fails the check is stopped; a failed `session/new` on an unverified process is still checked, because agy reports
	 *  a missing login exactly that way and the guard words it for the user. */
	async #newSession(proc: AcpProcess, params: { cwd: string; systemPromptAppend?: string }): Promise<AcpNewSessionResult> {
		return this.#verifiedOpen(proc, () => proc.newSession(params));
	}

	/** Open a session (`session/new` or `session/resume`) on a process whose identity is checked once, before the first
	 *  session it serves. A resumed session must pass the same guard: after a restart it may be the process's first. */
	async #verifiedOpen(proc: AcpProcess, open: () => Promise<AcpNewSessionResult>): Promise<AcpNewSessionResult> {
		const verify = this.#options.verifyProcess;
		if (!verify || this.#verified.has(proc)) return open();
		// Single-flight: concurrent first callers wait for one verification instead of each racing their own.
		const pending = this.#verifying.get(proc);
		if (pending) {
			await pending;
			return open();
		}
		let release: () => void = () => undefined;
		let fail: (error: unknown) => void = () => undefined;
		const gate = new Promise<void>((resolve, reject) => {
			release = resolve;
			fail = reject;
		});
		gate.catch(() => undefined); // waiters observe the rejection; an unobserved one must not crash pi
		this.#verifying.set(proc, gate);
		try {
			let created: AcpNewSessionResult | undefined;
			let failure: unknown;
			try {
				created = await open();
			} catch (error) {
				failure = error;
			}
			try {
				await verify(proc, failure);
			} catch (error) {
				if (created?.sessionId && this.#canClose()) void this.#track(proc.closeSession(created.sessionId));
				if (error !== failure) await this.killProcess(proc, "identity check failed");
				throw error;
			}
			// The guard passed: the process is proven. Release the waiters even when this caller's own open failed (for
			// example a session/resume of a vanished conversation): that failure belongs to this caller alone.
			this.#verified.add(proc);
			release();
			if (failure !== undefined || !created) throw failure ?? new Error("agy acp: session open returned nothing");
			return created;
		} catch (error) {
			fail(error);
			throw error;
		} finally {
			this.#verifying.delete(proc);
		}
	}

	async #stage(): Promise<Staging> {
		const override0 = this.#options.stagingOverride;
		// The default account follows the agy CLI's own preferences; an extra account (own gemini dir) does not.
		const base = await ensureStaging(this.#config.home, override0?.geminiDir ? null : this.#config.followDir);
		const override = this.#options.stagingOverride;
		if (!override) return base;
		for (const dir of [override.geminiDir, override.workDir]) if (dir) await mkdir(dir, { recursive: true });
		if (override.geminiDir) await ensureAgySettings(override.geminiDir);
		return { ...base, ...override };
	}

	#onProcessExit(proc: AcpProcess): void {
		for (const entry of [...this.#entries]) if (entry.process === proc) this.#forget(entry);
		if (this.#process === proc) {
			this.#process = undefined;
			this.#init = undefined;
		}
	}

	async #stopProcess(reason: string): Promise<void> {
		const proc = this.#process;
		if (!proc) return;
		this.#process = undefined;
		// The handshake belongs to the process that answered it: a stopped process must not report one.
		this.#init = undefined;
		this.#options.log?.(`agy acp stopping (${reason})`);
		for (const entry of [...this.#entries]) if (entry.process === proc) this.#forget(entry);
		await proc.dispose();
	}

	/** Re-arm the idle timer: with no session activity for `idleExitMs` the process is stopped. */
	#touch(): void {
		if (this.#idleTimer) clearTimeout(this.#idleTimer);
		if (!this.#open || this.#config.idleExitMs <= 0) return;
		this.#idleTimer = setTimeout(() => {
			this.#idleTimer = undefined;
			// Running acquisitions/discoveries and retained sessions (for example one waiting for a long tool) keep the
			// process; their TTLs and timeouts bound that.
			if (this.#inflight > 0 || this.#entries.size > 0) return this.#touch();
			void this.#stopProcess("idle");
		}, this.#config.idleExitMs);
		this.#idleTimer.unref();
	}

	// ---- discovery (check / fetchModels) -----------------------------------------------------------------------

	/** One handshake plus a throwaway session, cached and single-flight. Failures are cached briefly so a burst of
	 *  `check` calls cannot become a burst of failing process starts. */
	async discover(force = false, signal?: AbortSignal): Promise<Discovery> {
		signal?.throwIfAborted();
		const cached = this.#discovery;
		if (!force && cached) {
			const ttl = cached.value ? DISCOVERY_OK_MS : DISCOVERY_FAIL_MS;
			if (Date.now() - cached.at < ttl) {
				if (cached.value) return cached.value;
				if (cached.error) throw cached.error;
			}
		}
		if (!force) {
			const persisted = this.#tryPersistedDiscovery();
			if (persisted) return persisted;
		}
		// A discovery whose last waiter already aborted it is on its way out: start a new one instead of joining it
		// (joining would fail this caller with the previous caller's abort).
		if (!this.#discovering || this.#discoveryAbort?.signal.aborted) {
			const controller = new AbortController();
			this.#discoveryAbort = controller;
			this.#discovering = this.#runDiscovery(controller.signal, force).finally(() => {
				this.#discovering = undefined;
				if (this.#discoveryAbort === controller) this.#discoveryAbort = undefined;
			});
			// Prevent unhandled rejection if every caller aborts before #runDiscovery settles.
			this.#discovering.catch(() => undefined);
		}
		const running = this.#discovering;
		const controller = this.#discoveryAbort;
		this.#discoveryWaiters += 1;
		let released = false;
		const releaseWaiter = (abortIfLast: boolean): void => {
			if (released) return;
			released = true;
			this.#discoveryWaiters = Math.max(0, this.#discoveryWaiters - 1);
			if (abortIfLast && this.#discoveryWaiters === 0 && controller && !controller.signal.aborted) {
				controller.abort(signal?.reason ?? new Error("aborted"));
			}
		};
		if (!signal) {
			try {
				return await running;
			} finally {
				releaseWaiter(false);
			}
		}
		return new Promise<Discovery>((resolve, reject) => {
			const onAbort = (): void => {
				releaseWaiter(true);
				reject(signal.reason ?? new Error("aborted"));
			};
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
			running.then(
				(value) => {
					signal.removeEventListener("abort", onAbort);
					releaseWaiter(false);
					resolve(value);
				},
				(error: unknown) => {
					signal.removeEventListener("abort", onAbort);
					releaseWaiter(false);
					reject(error);
				},
			);
		});
	}

	async #runDiscovery(abortSignal: AbortSignal, force: boolean): Promise<Discovery> {
		this.#inflight += 1;
		const onAbort = (): void => {
			// If discovery is the only caller waiting on a process startup/handshake, tear down that hung start at once.
			if (!this.#process && this.#starting && this.#inflight === 1 && this.#entries.size === 0) {
				this.#generation += 1;
				const starting = this.#startingProc;
				if (starting) void this.#track(starting.dispose());
			}
		};
		abortSignal.addEventListener("abort", onAbort, { once: true });
		const raceAbort = <T>(promise: Promise<T>): Promise<T> => {
			if (abortSignal.aborted) return Promise.reject(abortSignal.reason ?? new Error("aborted"));
			return new Promise<T>((resolve, reject) => {
				const handleAbort = (): void => reject(abortSignal.reason ?? new Error("aborted"));
				abortSignal.addEventListener("abort", handleAbort, { once: true });
				promise.then(
					(value) => {
						abortSignal.removeEventListener("abort", handleAbort);
						resolve(value);
					},
					(error: unknown) => {
						abortSignal.removeEventListener("abort", handleAbort);
						reject(error);
					},
				);
			});
		};
		let lock: DiscoveryLockHandle | undefined;
		try {
			abortSignal.throwIfAborted();
			if (!force) {
				const persisted = this.#tryPersistedDiscovery();
				if (persisted) return persisted;
			}
			const stateDir = discoveryStateDir(this.#config.home, this.#options.discovery?.accountId ?? DEFAULT_ACCOUNT);
			const waitDeadline = Date.now() + Math.max(1_000, this.#config.controlTimeoutMs);
			for (;;) {
				abortSignal.throwIfAborted();
				lock = await acquireDiscoveryLock(stateDir, { signal: abortSignal });
				if (lock) break;
				if (!force) {
					const persisted = this.#tryPersistedDiscovery();
					if (persisted) return persisted;
				}
				if (Date.now() >= waitDeadline) break; // bounded wait: never hang behind a stuck holder
				await abortableDelay(50, abortSignal);
			}
			if (lock && !force) {
				const persisted = this.#tryPersistedDiscovery();
				if (persisted) return persisted;
			}
			const proc = await raceAbort(this.#ensureProcess());
			abortSignal.throwIfAborted();
			const opening = this.#newSession(proc, { cwd: this.#staging?.workDir ?? this.#config.home });
			let created: AcpNewSessionResult;
			try {
				created = await raceAbort(opening);
			} catch (error) {
				if (abortSignal.aborted) {
					void opening.then(
						(late) => {
							if (late.sessionId && this.#canClose()) void this.#track(proc.closeSession(late.sessionId));
						},
						() => undefined,
					);
				}
				throw error;
			}
			if (created.sessionId && this.#canClose()) void this.#track(proc.closeSession(created.sessionId));
			abortSignal.throwIfAborted();
			const value: Discovery = {
				init: this.#init ?? {},
				configOptions: created.configOptions ?? [],
				models: created.models,
				meta: created._meta,
				at: Date.now(),
			};
			this.#discovery = { value, at: value.at };
			this.#touch();
			this.#options.onHealth?.({ ok: true, version: this.#init?.agentInfo?.version });
			try {
				await writeCachedDiscovery(this.#config.home, this.#discoveryCacheKey(), value);
			} catch (error) {
				this.#options.log?.(`discovery cache write failed: ${describeError(error)}`);
			}
			return value;
		} catch (error) {
			if (abortSignal.aborted) throw error;
			this.#reportFailure(error);
			const wrapped = normalizeAgyError(error);
			this.#discovery = { error: wrapped, at: Date.now() };
			throw wrapped;
		} finally {
			if (lock) {
				await lock.release().catch((error: unknown) => this.#options.log?.(`discovery lock release failed: ${describeError(error)}`));
			}
			abortSignal.removeEventListener("abort", onAbort);
			this.#inflight -= 1;
			this.#touch();
		}
	}

	/** Forget cached discovery (after logout/login or `/agy-native reset`). */
	resetDiscovery(): void {
		this.#discovery = undefined;
	}

	// ---- leases ------------------------------------------------------------------------------------------------

	async acquire(request: SessionRequest): Promise<Lease> {
		this.#inflight += 1;
		try {
			const lease = await this.#acquire(request);
			this.#options.onHealth?.({ ok: true });
			return lease;
		} catch (error) {
			this.#reportFailure(error);
			throw error;
		} finally {
			this.#inflight -= 1;
			this.#touch();
		}
	}

	/** Leases handed out on `proc` so far; combined with `otherBusy` this tells a stall whether agy's per-process log
	 *  lines belong to this turn alone. */
	leaseCount(proc: AcpProcess): number {
		return this.#leaseCounts.get(proc) ?? 0;
	}

	otherBusy(proc: AcpProcess, acpSessionId: string): boolean {
		for (const entry of this.#entries) {
			if (entry.process === proc && entry.acpSessionId !== acpSessionId && entry.busy) return true;
		}
		return false;
	}

	#reportFailure(error: unknown): void {
		const normalized = normalizeAgyError(error);
		if (normalized.kind === "auth" || normalized.kind === "compat") {
			this.#options.onHealth?.({ ok: false, kind: normalized.kind, message: normalized.message });
		}
	}

	async #acquire(request: SessionRequest): Promise<Lease> {
		const seq = this.#invalidationSeq;
		const proc = await this.#ensureProcess();
		this.#touch();
		const reusable = this.#findReusable(proc, request);
		if (reusable) {
			reusable.busy = true;
			reusable.leasedAtSeq = seq;
			if (reusable.timer) clearTimeout(reusable.timer);
			reusable.timer = undefined;
			return this.#lease(reusable, true);
		}
		const resumed = await this.#tryResume(proc, request);
		if (resumed) {
			resumed.leasedAtSeq = seq;
			return this.#lease(resumed, true);
		}
		const forked = await this.#tryFork(proc, request);
		if (forked) {
			forked.leasedAtSeq = seq;
			return this.#lease(forked, true, true);
		}
		const entry = await this.#openFresh(proc, request);
		entry.leasedAtSeq = seq;
		return this.#lease(entry, false);
	}

	// ---- resume across processes -------------------------------------------------------------------------------

	#resumeEnabled(): boolean {
		return this.#options.resume !== false && this.#config.resume !== false && this.#options.features?.().sessionResume === true;
	}

	/** The record file lives beside agy's dir (`<gemini-dir>.resume.json`): one per account and auth mode. */
	#store(): ResumeStore | undefined {
		const geminiDir = this.#staging?.geminiDir;
		if (!geminiDir) return undefined;
		this.#resumeStore ??= new ResumeStore(path.join(path.dirname(geminiDir), `${path.basename(geminiDir)}.resume.json`));
		return this.#resumeStore;
	}

	/** Cross-process ownership of recorded agy conversations (`<gemini-dir>.locks/`): a conversation that is pooled in
	 *  one pi process is never resumed by another, which would continue the same agy conversation twice. */
	#conversationLocks(): ConversationLocks | undefined {
		const geminiDir = this.#staging?.geminiDir;
		if (!geminiDir) return undefined;
		this.#locks ??= new ConversationLocks(path.join(path.dirname(geminiDir), `${path.basename(geminiDir)}.locks`));
		return this.#locks;
	}

	/** Forget an entry that leaves the pool, and give up its conversation lock. */
	#forget(entry: Entry): void {
		this.#entries.delete(entry);
		if (entry.timer) clearTimeout(entry.timer);
		entry.timer = undefined;
		const locks = this.#locks;
		if (locks) void this.#track(locks.release(entry.acpSessionId));
		// The last turn admitted to a quarantined process has just left: retire it.
		this.#checkDrain();
	}

	/** Reattach a continued pi session to the agy conversation that already holds its prefix (a previous process, a pi
	 *  restart). Only when the record matches the request's chain exactly and agy's own store shows no client prompt
	 *  since; everything else returns undefined and the caller replays into a fresh session, as before. */
	async #tryResume(proc: AcpProcess, request: SessionRequest): Promise<Entry | undefined> {
		const log = this.#options.log;
		if (!request.piSessionId || request.latestCount <= 0 || !this.#resumeEnabled()) return undefined;
		const store = this.#store();
		const geminiDir = this.#staging?.geminiDir;
		if (!store || !geminiDir) return undefined;
		const record = await store.get(request.piSessionId).catch(() => undefined);
		if (!record) return undefined;
		if (record.mode !== "default-agent") {
			// Recorded by 0.4.x: that agy conversation runs as a custom agent (~4x quota per token). Replay it once into a
			// default-agent session instead; the new record replaces this one.
			log?.("resume: skipped (conversation recorded by pi-agy-bridge < 0.5.0 runs as a custom agent; replaying at the standard rate)");
			return undefined;
		}
		const held = request.chain.length - request.latestCount;
		if (record.chainLength !== held || request.chain[held - 1] !== record.chainLast) {
			log?.(`resume: skipped (recorded conversation holds ${record.chainLength - 1} messages, request continues from ${held - 1}${record.chainLength === held ? "; context differs" : ""})`);
			return undefined;
		}
		if (this.#resuming.has(record.acpSessionId) || [...this.#entries].some((entry) => entry.acpSessionId === record.acpSessionId)) {
			log?.("resume: skipped (that agy conversation is open in this process)");
			return undefined;
		}
		const locks = this.#conversationLocks();
		this.#resuming.add(record.acpSessionId);
		try {
			if (locks && !(await locks.acquire(record.acpSessionId))) {
				log?.("resume: skipped (another pi process holds that agy conversation)");
				return undefined;
			}
			const entry = await this.#resume(proc, request, record, held, store, geminiDir);
			if (!entry) await locks?.release(record.acpSessionId);
			return entry;
		} catch (error) {
			await locks?.release(record.acpSessionId);
			throw error;
		} finally {
			this.#resuming.delete(record.acpSessionId);
		}
	}

	async #resume(
		proc: AcpProcess,
		request: SessionRequest,
		record: NonNullable<Awaited<ReturnType<ResumeStore["get"]>>>,
		held: number,
		store: ResumeStore,
		geminiDir: string,
	): Promise<Entry | undefined> {
		const log = this.#options.log;
		const piSessionId = request.piSessionId as string;
		const since = await checkConversation(geminiDir, record.acpSessionId, record.steps);
		if (since !== "continued") {
			log?.(`resume: skipped (agy conversation ${since === "prompted" ? "was prompted by another client or branch" : "is gone or unreadable"})`);
			await store.delete(piSessionId).catch(() => undefined);
			return undefined;
		}
		try {
			await this.#verifiedOpen(proc, () => proc.resumeSession({ sessionId: record.acpSessionId, cwd: this.#staging?.workDir ?? this.#config.home }));
			await this.#applySessionConfig(proc, record.acpSessionId, request);
		} catch (error) {
			log?.(`resume: failed, replaying instead (${describeError(error)})`);
			await store.delete(piSessionId).catch(() => undefined);
			if (this.#canClose()) void this.#track(proc.closeSession(record.acpSessionId));
			if (!proc.alive) throw error;
			return undefined;
		}
		log?.(`resume: reattached agy conversation ${record.acpSessionId.slice(0, 8)} (${held - 1} messages, no replay)`);
		const entry: Entry = {
			process: proc,
			acpSessionId: record.acpSessionId,
			piSessionId,
			chain: request.chain.slice(0, held),
			busy: true,
			stale: false,
			waitingForTool: false,
			leasedAtSeq: 0,
			systemInline: false,
			lastUsed: Date.now(),
			timer: undefined,
		};
		this.#entries.add(entry);
		return entry;
	}

	/** Remember which agy conversation holds this pi session's chain, with agy's current step count. */
	#record(entry: Entry): void {
		const piSessionId = entry.piSessionId;
		const geminiDir = this.#staging?.geminiDir;
		const store = this.#resumeEnabled() ? this.#store() : undefined;
		if (!piSessionId || !geminiDir || !store || entry.chain.length === 0) return;
		const chain = entry.chain;
		const generation = entry.generation ?? 0;
		// Only valid while the session is idle at this chain: once it is leased again agy's step count belongs to a later
		// turn (a record pairing this chain with those steps would hide that turn's prompt from the resume check).
		const current = (): boolean => !entry.busy && (entry.generation ?? 0) === generation && entry.chain === chain;
		const task = (async () => {
			const now = await readConversationSteps(geminiDir, entry.acpSessionId);
			if (!now) return; // agy has not written it (or the store is unreadable): nothing safe to record
			if (!current()) return;
			// Own the conversation while it is pooled here, so no other pi process resumes it at the same time. An entry
			// that already left the pool (process shutdown, pi exit) is still a valid resume target: record it unlocked.
			const locks = this.#conversationLocks();
			let locked = false;
			if (this.#entries.has(entry) && locks) {
				if (!(await locks.acquire(entry.acpSessionId))) return;
				locked = true;
			}
			try {
				if (!current() || this.#invalidatedSince(piSessionId, entry.leasedAtSeq)) return;
				await store.set(piSessionId, {
					acpSessionId: entry.acpSessionId,
					chainLength: chain.length,
					chainLast: chain[chain.length - 1] as string,
					steps: now.steps,
					savedAt: Date.now(),
					mode: "default-agent",
				});
			} finally {
				// Evicted while this ran (invalidation, TTL, shutdown): #forget found nothing to release yet.
				if (locked && !this.#entries.has(entry)) await locks?.release(entry.acpSessionId);
			}
		})().catch((error: unknown) => this.#options.log?.(`resume: record not written (${describeError(error)})`));
		const tracked = task.finally(() => this.#recording.delete(tracked));
		this.#recording.add(tracked);
	}

	/** Wait for resume records that are being written. */
	async flushRecords(): Promise<void> {
		await Promise.allSettled([...this.#recording]);
	}

	/** Forget a pi session's resume record because its agy conversation received content that differs from the transcript
	 *  it is reused under (see LeaseOutcome.dropRecord). Called while the lease still owns the conversation, and after the
	 *  record writes already in flight, so a write started before the divergence can neither land afterwards nor point a
	 *  later `session/resume` at that conversation. */
	async #dropRecord(piSessionId: string): Promise<void> {
		const store = this.#resumeEnabled() ? this.#store() : undefined;
		if (!store) return;
		await this.flushRecords();
		await store.delete(piSessionId);
	}

	/** Was this pi session (or everything) invalidated after `seq`? */
	#invalidatedSince(piSessionId: string | undefined, seq: number): boolean {
		if (this.#invalidatedAll > seq) return true;
		return piSessionId !== undefined && (this.#invalidatedAt.get(piSessionId) ?? 0) > seq;
	}

	#findReusable(proc: AcpProcess, request: SessionRequest): Entry | undefined {
		const log = this.#options.log;
		if (!request.piSessionId || request.latestCount <= 0) {
			log?.(`acquire: fresh session (${request.piSessionId ? "no new input" : "no pi session id"})`);
			return undefined;
		}
		let best: Entry | undefined;
		let candidates = 0;
		for (const entry of this.#entries) {
			if (entry.process !== proc || entry.piSessionId !== request.piSessionId) continue;
			candidates += 1;
			if (entry.busy || entry.stale) {
				log?.(`acquire: pooled session not usable (${entry.busy ? "busy" : "stale"})`);
				continue;
			}
			if (request.chain.length - entry.chain.length !== request.latestCount) {
				log?.(`acquire: pooled session skipped (it holds ${entry.chain.length - 1} messages, request has ${request.chain.length - 1} of which ${request.latestCount} new)`);
				continue;
			}
			if (!isLinearContinuation(entry.chain, request.chain)) {
				// index 0 = system prompt / tool set / model / thought level; index n = message n.
				log?.(`acquire: pooled session skipped (context diverges at hash index ${firstDifference(entry.chain, request.chain)}; 0 means system prompt, tools, model or thinking level changed)`);
				continue;
			}
			if (!best || entry.chain.length > best.chain.length) best = entry;
		}
		log?.(best ? `acquire: reusing pooled session (${best.chain.length - 1} messages already held)` : `acquire: fresh session (${candidates} pooled for this pi session, none usable)`);
		return best;
	}

	// ---- fork reuse across pi sessions -------------------------------------------------------------------------

	/** Copy an idle session whose chain is the exact prefix of a different Pi session into a new agy session, so a Pi
	 *  fork does not have to replay its whole history. Only when agy advertises `session/fork`; a failed fork falls back
	 *  to a fresh session. The source is reserved while the fork is in flight so a concurrent turn of its own Pi session
	 *  cannot lease or advance the conversation before agy copies it, then released idle again. */
	async #tryFork(proc: AcpProcess, request: SessionRequest): Promise<Entry | undefined> {
		const log = this.#options.log;
		if (this.#options.features?.().sessionFork !== true) return undefined;
		if (!request.piSessionId || request.latestCount <= 0) return undefined;
		let candidate: Entry | undefined;
		for (const entry of this.#entries) {
			if (entry.process !== proc || !entry.piSessionId || entry.piSessionId === request.piSessionId) continue;
			if (entry.busy || entry.stale || entry.waitingForTool) continue;
			if (entry.chain.length <= 1) continue;
			if (request.chain.length - entry.chain.length !== request.latestCount) continue;
			if (!isLinearContinuation(entry.chain, request.chain)) continue;
			// All surviving candidates have the same chain length (the request delta fixes it); the first match wins.
			if (!candidate) candidate = entry;
		}
		if (!candidate) return undefined;
		const source = candidate;
		// Reserve before the first await: another acquire for the source Pi session must neither lease this entry nor send
		// a prompt to it until session/fork has copied its latest position. Clear its idle timer and mark it busy so
		// #findReusable, #tryFork and #trim all skip it; #invalidate/#drainProcess mark it stale and the finally evicts it.
		source.busy = true;
		if (source.timer) clearTimeout(source.timer);
		source.timer = undefined;
		const workDir = this.#staging?.workDir ?? this.#config.home;
		try {
			let created: AcpNewSessionResult;
			try {
				created = await this.#verifiedOpen(proc, () => proc.forkSession({ sessionId: source.acpSessionId, cwd: workDir }));
			} catch (error) {
				log?.(`acquire: session/fork failed (${describeError(error)}); replaying history`);
				return undefined;
			}
			const acpSessionId = created.sessionId as string;
			try {
				await this.#applySessionConfig(proc, acpSessionId, request);
			} catch (error) {
				if (this.#canClose()) void this.#track(proc.closeSession(acpSessionId));
				throw error;
			}
			const entry: Entry = {
				process: proc,
				acpSessionId,
				piSessionId: request.piSessionId,
				chain: [],
				busy: true,
				stale: false,
				waitingForTool: false,
				leasedAtSeq: 0,
				systemInline: false,
				lastUsed: Date.now(),
				timer: undefined,
			};
			this.#entries.add(entry);
			log?.(`acquire: forked pooled session (${source.chain.length - 1} messages already held)`);
			return entry;
		} finally {
			if (this.#entries.has(source)) {
				source.busy = false;
				if (source.stale) this.#evict(source);
				else {
					source.lastUsed = Date.now();
					this.#armTtl(source);
				}
			}
		}
	}

	/** Apply model and thinking level to a session and verify the server reports the requested values when it returns
	 *  configOptions. A stale or ignored option would otherwise run the turn on the wrong route. */
	async #applySessionConfig(proc: AcpProcess, acpSessionId: string, request: SessionRequest): Promise<void> {
		const verify = (options: AcpConfigOption[] | undefined, id: string, value: string): void => {
			const current = options?.find((option) => option.id === id)?.currentValue;
			if (current !== undefined && current !== value) {
				throw new Error(`agy acp did not apply the requested ${id}: ${value} (reported ${String(current)})`);
			}
		};
		const modelOptions = await proc.setConfigOption(acpSessionId, "model", request.modelId);
		verify(modelOptions, "model", request.modelId);
		if (request.thoughtLevel) {
			const thoughtOptions = await proc.setConfigOption(acpSessionId, "thought_level", request.thoughtLevel);
			verify(thoughtOptions, "thought_level", request.thoughtLevel);
		}
	}

	async #openFresh(proc: AcpProcess, request: SessionRequest): Promise<Entry> {
		const workDir = this.#staging?.workDir ?? this.#config.home;
		// The system text always travels in the first prompt: agy's append hook (`_meta.antigravity.systemPrompt.append`)
		// turns the session into a custom-agent session billed at ~4x the quota (measured on 1.5.20: agentScript=true).
		const viaMeta = false;
		const created = await this.#newSession(proc, { cwd: workDir });
		const acpSessionId = created.sessionId as string;
		try {
			await this.#applySessionConfig(proc, acpSessionId, request);
		} catch (error) {
			if (this.#canClose()) void this.#track(proc.closeSession(acpSessionId));
			throw error;
		}
		const entry: Entry = {
			process: proc,
			acpSessionId,
			piSessionId: request.piSessionId,
			chain: [],
			busy: true,
			stale: false,
			waitingForTool: false,
			leasedAtSeq: 0,
			systemInline: !viaMeta,
			lastUsed: Date.now(),
			timer: undefined,
		};
		this.#entries.add(entry);
		return entry;
	}

	#lease(entry: Entry, reused: boolean, forked = false): Lease {
		entry.generation = (entry.generation ?? 0) + 1;
		this.#leaseCounts.set(entry.process, (this.#leaseCounts.get(entry.process) ?? 0) + 1);
		let finished = false;
		return {
			process: entry.process,
			acpSessionId: entry.acpSessionId,
			reused,
			...(forked ? { forked: true } : {}),
			geminiDir: this.#staging?.geminiDir,
			workDir: this.#staging?.workDir,
			systemInline: !reused && entry.systemInline,
			get turnCompleted() {
				return entry.turnCompleted === true;
			},
			markTurnCompleted: () => {
				entry.turnCompleted = true;
			},
			finish: async (outcome) => {
				if (finished) return;
				finished = true;
				// Drop the record while this pool still owns the conversation (the entry keeps its lock until #finish runs), so
				// no other pi process can reattach it in between.
				if (!outcome.reusable && outcome.dropRecord && entry.piSessionId) {
					try {
						await this.#dropRecord(entry.piSessionId);
					} catch (error) {
						this.#options.log?.(`resume record drop failed: ${describeError(error)}`);
					}
				}
				try {
					this.#finish(entry, outcome);
				} catch (error) {
					this.#options.log?.(`session finish failed: ${describeError(error)}`);
				}
			},
		};
	}

	#finish(entry: Entry, outcome: LeaseOutcome): void {
		entry.busy = false;
		// A quarantined process never retains a session, even one admitted just before the quarantine landed.
		const healthy = entry.process.alive && this.#process === entry.process && this.#open && this.#draining?.process !== entry.process;
		const stale = entry.stale || this.#invalidatedSince(entry.piSessionId, entry.leasedAtSeq);
		if (outcome.reusable && healthy && !stale && entry.piSessionId) {
			entry.chain = outcome.chain;
			entry.waitingForTool = outcome.awaitingTool === true;
			entry.lastUsed = Date.now();
			this.#record(entry);
			this.#armTtl(entry);
			this.#trim();
		} else {
			this.#evict(entry);
		}
		this.#touch();
	}

	#armTtl(entry: Entry): void {
		if (entry.timer) clearTimeout(entry.timer);
		entry.timer = setTimeout(() => this.#evict(entry), entry.waitingForTool ? this.#config.toolTtlMs : this.#config.sessionTtlMs);
		entry.timer.unref();
	}

	/** Keep at most `maxSessions` reusable sessions: drop the least recently used. */
	#trim(): void {
		const idle = [...this.#entries].filter((entry) => !entry.busy && !entry.stale);
		const excess = idle.length - this.#config.maxSessions;
		if (excess <= 0) return;
		idle.sort((a, b) => a.lastUsed - b.lastUsed);
		for (const entry of idle.slice(0, excess)) this.#evict(entry);
	}

	#evict(entry: Entry): void {
		if (!this.#entries.has(entry)) return;
		this.#forget(entry);
		if (entry.process.alive && this.#canClose()) void this.#track(entry.process.closeSession(entry.acpSessionId));
	}

	/** agy that does not advertise session/close would answer "method not found": leave those sessions to process exit. */
	#canClose(): boolean {
		return this.#options.features?.().sessionClose !== false;
	}

	#track(task: Promise<void>): Promise<void> {
		const tracked = task.catch(() => undefined).finally(() => this.#closing.delete(tracked));
		this.#closing.add(tracked);
		return tracked;
	}

	// ---- invalidation and shutdown -----------------------------------------------------------------------------

	/** Drop pooled sessions of one pi session (null/undefined = all). Busy sessions finish their turn and are then
	 *  discarded instead of retained. */
	invalidate(piSessionId: string | null | undefined, options: { dropRecord?: boolean } = {}): void {
		this.#invalidationSeq += 1;
		if (piSessionId) {
			// Map.set() alone preserves the original insertion position. Delete first so repeat invalidation is most-recent.
			this.#invalidatedAt.delete(piSessionId);
			this.#invalidatedAt.set(piSessionId, this.#invalidationSeq);
			if (this.#invalidatedAt.size > 256) this.#invalidatedAt.delete(this.#invalidatedAt.keys().next().value as string); // bounded: only in-flight acquisitions read it
		} else {
			this.#invalidatedAll = this.#invalidationSeq;
		}
		for (const entry of [...this.#entries]) {
			if (piSessionId && entry.piSessionId !== piSessionId) continue;
			if (entry.busy) entry.stale = true;
			else this.#evict(entry);
		}
		// The on-disk record must not bring the discarded conversation back through session/resume (a rewrite can leave
		// the same message prefix). Ordinary cleanup keeps records: that is what resume is for.
		if (piSessionId && options.dropRecord) {
			const store = this.#resumeEnabled() ? this.#store() : undefined;
			if (store) {
				// After in-flight writes, so a record started before the invalidation cannot land afterwards.
				const drop = Promise.allSettled([...this.#recording]).then(() => store.delete(piSessionId));
				void this.#track(drop);
			}
		}
	}

	/** Stop everything: sessions, timers and the process. Safe to call repeatedly. */
	async dispose(): Promise<void> {
		this.#open = false;
		this.#generation += 1;
		if (this.#idleTimer) clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
		this.#releaseDrain();
		for (const entry of [...this.#entries]) this.#forget(entry);
		const starting = this.#startingProc;
		if (starting) void this.#track(starting.dispose());
		await this.#stopProcess("dispose");
		if (this.#starting) await this.#starting.catch(() => undefined);
		await Promise.allSettled([...this.#closing, ...this.#recording]);
		await this.#locks?.releaseAll();
	}

	/** Quarantine a process whose turn ignored its cancel: no new work is admitted to it (`#ensureProcess` waits for its
	 *  replacement), the sessions already serving it finish under their own deadlines, and it is stopped once they end.
	 *  Killing it here would abort every healthy turn sharing the process. Idle retained sessions are dropped at once:
	 *  they cannot serve new work on a quarantined process and must not keep it alive. */
	drainProcess(proc: AcpProcess, reason: string): void {
		if (this.#draining || !proc.alive || this.#process !== proc) return;
		let release: () => void = () => undefined;
		const done = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.#draining = { process: proc, done, release, retiring: false };
		this.#options.log?.(`agy acp draining (${reason})`);
		for (const entry of [...this.#entries]) {
			if (entry.process !== proc) continue;
			if (entry.busy) entry.stale = true;
			else this.#evict(entry);
		}
		this.#checkDrain();
		this.#touch();
	}

	/** Stop a quarantined process once its already-admitted turns are gone. Idle retained sessions were dropped when the
	 *  drain began, so they cannot hold it open. */
	#checkDrain(): void {
		const drain = this.#draining;
		if (!drain || drain.retiring) return;
		for (const entry of this.#entries) if (entry.process === drain.process && entry.busy) return;
		drain.retiring = true;
		const stopped =
			this.#process === drain.process
				? this.#track(this.#stopProcess("a turn ignored its cancel"))
				: this.#track(drain.process.dispose());
		void stopped.then(() => {
			if (this.#draining === drain) this.#draining = undefined;
			drain.release();
			this.#touch();
		});
	}

	/** Drop the quarantine state: admissions waiting for the retired process continue (start its replacement or refuse). */
	#releaseDrain(): void {
		const drain = this.#draining;
		if (!drain) return;
		this.#draining = undefined;
		drain.release();
	}

	/** Kill one specific agy process that stopped answering (a turn ignored its cancel). Other turns on it fail with
	 *  `agy exited with status ...`, which fallback chains and subagents treat as transient. */
	async killProcess(proc: AcpProcess, reason: string): Promise<void> {
		if (this.#process === proc) await this.#stopProcess(reason);
		else await proc.dispose();
	}

	/** Stop the process and forget sessions but stay usable (`/agy-native reset`). */
	async reset(): Promise<void> {
		this.#generation += 1; // a start in progress will notice and dispose its own process
		if (this.#idleTimer) clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
		this.#releaseDrain();
		this.resetDiscovery();
		for (const entry of [...this.#entries]) this.#forget(entry);
		await this.#stopProcess("reset");
		if (this.#starting) await this.#starting.catch(() => undefined);
		for (const entry of [...this.#entries]) this.#forget(entry);
		if (this.#idleTimer) clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
		await Promise.allSettled([...this.#closing, ...this.#recording]);
		await this.#locks?.releaseAll();
		await clearCachedDiscovery(this.#config.home, this.#options.discovery?.accountId ?? DEFAULT_ACCOUNT).catch((error: unknown) =>
			this.#options.log?.(`discovery cache clear failed: ${describeError(error)}`),
		);
	}

	/** Apply changed settings that need no restart (limits, timeouts). New timers use them; running ones finish as armed. */
	updateConfig(config: AgyConfig): void {
		this.#config = config;
	}
}
