// The per-extension runtime: configuration, the shared session pool, agy compatibility state and facts learned
// while running (observed context windows). One instance per extension load; tests build their own.

import path from "node:path";
import {
	accountPaths,
	accountProcessPaths,
	apiIdFor,
	apiKeyPathsFor,
	DEFAULT_ACCOUNT,
	FILE_STORAGE_ENV,
	maskEmail,
	nextAccountLog,
	providerIdFor,
	readApiKey,
	withoutApiKeys,
	releaseAccountLog,
	waitForIdentity,
	type AccountRecord,
	type AuthMode,
	type Identity,
} from "./accounts.ts";
import { inspectAgyCommand, type AgyCommandInspection } from "./acp/command.ts";
import type { AcpProcess } from "./acp/connection.ts";
import type { AcpInitializeResult } from "./acp/types.ts";
import { AgyCompatError, assertUsable, deriveFeatures, type AgyFeatures, type FeatureReport } from "./compat/features.ts";
import { getMatrix } from "./compat/matrix.ts";
import { loadConfig, type AgyConfig } from "./config.ts";
import { clearCachedDiscovery } from "./discovery-cache.ts";
import { AgyError, describeError, normalizeAgyError } from "./errors.ts";
import { DEFAULT_IDS, type ProviderIds } from "./model-catalog.ts";
import { SessionPool, type HealthEvent, type PoolOptions } from "./session-pool.ts";
import { readState, writeState, type BridgeState } from "./state.ts";
import { createTrace, type Trace } from "./trace.ts";

export interface RuntimeOptions {
	env?: Record<string, string | undefined>;
	/** Test seams for the pool (fake argv, custom validator). */
	pool?: Partial<Pick<PoolOptions, "buildArgs" | "validate" | "env">>;
	log?: (message: string) => void;
	/** The Antigravity account this runtime serves. Absent = the default (keyring) account, exactly as before. */
	account?: AccountRecord;
	/** Sign-in method of the default account (extra accounts carry theirs in `account.auth`). Absent = google. */
	defaultAuth?: AuthMode;
	/** How long an extra account waits for agy's log to name the signed-in account after its first `session/new`
	 *  (default 10 s; agy writes it during that call, so normally no wait at all). */
	identityTimeoutMs?: number;
	/** Test seam for proving two pi processes can use one account without sharing ACP logs. Defaults to process.pid. */
	accountLogOwner?: number;
}

/** What an extra-account process proved about itself at its last start. */
export interface AccountIdentityState {
	at: number;
	identity: Identity;
	ok: boolean;
	message?: string;
}

/** How long a recorded "logged out" or "too old" finding hides the models without re-checking. */
export const UNUSABLE_HINT_MS = 5 * 60_000;
const NOT_FOUND_RECHECK_MS = 30_000;

export class AgyRuntime {
	config: AgyConfig;
	readonly observedWindows = new Map<string, number>();
	readonly trace: Trace;
	#pool: SessionPool;
	#options: RuntimeOptions;
	#report: FeatureReport | undefined;
	#detach: (() => void) | undefined;
	/** Set by the extension entry to show a message in pi (first untested agy version seen, etc.). */
	onNotice: ((message: string, level: "info" | "warning") => void) | undefined;
	#noticed = new Set<string>();
	/** The agy log each extra-account process was started with (one file per start). */
	readonly #logOf = new WeakMap<AcpProcess, string>();
	#commandCheck: { command: string; at: number; result: Promise<AgyCommandInspection> } | undefined;
	#hintRecorded = false;
	#disposed = false;
	/** Disposals of pools replaced by applyEnv; dispose() waits for them so no old agy process outlives pi. */
	readonly #retiring = new Set<Promise<void>>();
	#writes = new Set<Promise<void>>();
	#account: AccountRecord | undefined;
	#identity: AccountIdentityState | undefined;
	#defaultAuth: AuthMode;

	constructor(options: RuntimeOptions = {}) {
		this.#options = options;
		this.#account = options.account && options.account.id !== DEFAULT_ACCOUNT ? { ...options.account } : undefined;
		this.#defaultAuth = options.defaultAuth ?? "google";
		this.config = loadConfig(options.env ?? process.env);
		const trace = options.log ?? createTrace(options.env ?? process.env, this.config.home);
		this.trace = this.#account ? (message) => trace(`[${this.accountLabel}] ${message}`) : trace;
		this.#pool = this.#createPool();
	}

	/** The extra account this runtime serves, or undefined for the default (keyring) account. */
	get account(): AccountRecord | undefined {
		return this.#account;
	}

	get accountLabel(): string {
		return this.#account ? (this.#account.alias ?? this.#account.id) : "default";
	}

	/** The pi provider and api ids this runtime registers and serves. Derived from the current account, so a model
	 *  registered under an alias that has since changed no longer matches this runtime. */
	get providerIds(): ProviderIds {
		const account = this.#account;
		return account ? { provider: providerIdFor(account), api: apiIdFor(account) } : DEFAULT_IDS;
	}

	/** What the last start of an extra-account process proved (email, storage); undefined before the first start. */
	get identity(): AccountIdentityState | undefined {
		return this.#identity;
	}

	/** Directory for this account's state hint (state.json): the shared home for the default account. */
	get stateDir(): string {
		return this.#account ? accountPaths(this.config.home, this.#account.id).root : this.config.home;
	}

	/** How this account signs in. */
	get authMode(): AuthMode {
		return this.#account ? (this.#account.auth ?? "google") : this.#defaultAuth;
	}

	/** Change alias/email/enabled/auth of the bound account. A changed email or sign-in method stops the process (and,
	 *  for the method, rebuilds the pool on its own agy dir) so the next use starts with the new identity. */
	updateAccount(next: AccountRecord): void {
		if (!this.#account || next.id !== this.#account.id) return;
		const emailChanged = next.email !== this.#account.email;
		const authChanged = (next.auth ?? "google") !== (this.#account.auth ?? "google");
		this.#account = { ...next };
		if (authChanged) {
			this.#identity = undefined;
			this.#clearPersistedDiscovery();
			this.#rebuildPool("sign-in method changed");
		} else if (emailChanged) {
			this.#identity = undefined;
			void this.#pool.reset().catch((error: unknown) => this.trace(`reset after account change failed: ${describeError(error)}`));
			this.#pool.resetDiscovery();
		}
	}

	/** Switch the default account's sign-in method (extra accounts go through updateAccount). */
	setDefaultAuth(mode: AuthMode): void {
		if (this.#account || mode === this.#defaultAuth) return;
		this.#defaultAuth = mode;
		this.#rebuildPool("sign-in method changed");
	}

	/** The stored API key was replaced (same mode): the next process must start with the new key. */
	async apiKeyChanged(): Promise<void> {
		if (this.authMode !== "api-key") return;
		await this.clearUnusable();
		await this.#pool.reset();
		this.#pool.resetDiscovery();
	}

	/** Where this account's API key and API-key agy dir live. */
	get apiKeyPaths(): { root: string; apiKeyGeminiDir: string; apiKeyFile: string } {
		return apiKeyPathsFor(this.config.home, this.#account?.id ?? DEFAULT_ACCOUNT);
	}

	/** The key an API-key process uses: only the one stored through the menu. The environment is never consulted, so a
	 *  GEMINI_API_KEY exported for other tools cannot silently move an account off its subscription login. */
	async resolveApiKey(): Promise<string | undefined> {
		return readApiKey(this.apiKeyPaths.apiKeyFile);
	}

	#clearPersistedDiscovery(): void {
		const accountId = this.#account?.id ?? DEFAULT_ACCOUNT;
		const task = clearCachedDiscovery(this.config.home, accountId).catch((error: unknown) =>
			this.trace(`discovery cache clear failed: ${describeError(error)}`),
		);
		this.#writes.add(task);
		void task.finally(() => this.#writes.delete(task));
	}

	#rebuildPool(reason: string): void {
		const old = this.#pool;
		this.#pool = this.#createPool();
		this.trace(`pool rebuilt (${reason}); auth=${this.authMode}`);
		const retired: Promise<void> = old.dispose().then(
			() => undefined,
			(error: unknown) => this.#options.log?.(`retired agy pool failed to stop: ${describeError(error)}`),
		);
		this.#retiring.add(retired);
		void retired.finally(() => this.#retiring.delete(retired));
	}

	/** Forget a recorded "unusable" hint (after a successful sign-in) so the provider is offered again at once. */
	async clearUnusable(): Promise<void> {
		this.#hintRecorded = false;
		const state = await readState(this.stateDir);
		if (!state.unusable) return;
		const { unusable: _dropped, ...rest } = state;
		await writeState(this.stateDir, rest);
	}

	get pool(): SessionPool {
		return this.#pool;
	}

	/** Compatibility report from the last successful handshake. */
	get report(): FeatureReport | undefined {
		return this.#report;
	}

	/** Negotiated optional features; permissive defaults before the first handshake. */
	get features(): AgyFeatures {
		return (
			this.#report?.features ?? {
				systemPromptAppend: true,
				embeddedContext: true,
				images: true,
				audio: false,
				sessionClose: true,
				sessionLoad: false,
				sessionResume: false,
				sessionList: false,
				sessionFork: false,
			}
		);
	}

	#createPool(): SessionPool {
		const account = this.#account;
		const paths = account ? accountProcessPaths(this.config.home, account.id, this.#options.accountLogOwner) : undefined;
		// The log of the process being started. Each start gets its own file (see nextAccountLog), chosen in beforeStart.
		let logFile = paths?.logFile ?? "";
		let pendingLogFile: string | undefined;
		const prepareLog = paths
			? async () => {
					logFile = await nextAccountLog(paths, this.#options.accountLogOwner);
					pendingLogFile = logFile;
				}
			: undefined;
		const releasePendingLog = paths
			? () => {
					if (!pendingLogFile) return;
					releaseAccountLog(pendingLogFile);
					pendingLogFile = undefined;
				}
			: undefined;
		const attachAccountLog = paths
			? (proc: AcpProcess) => {
					const file = pendingLogFile ?? logFile;
					pendingLogFile = undefined;
					this.#logOf.set(proc, file);
					void proc.exited.then(() => releaseAccountLog(file));
				}
			: undefined;
		const baseEnv = this.#options.pool?.env;
		const apiKey = this.authMode === "api-key";
		const keyPaths = this.apiKeyPaths;
		// API-key mode: agy's own `gemini-api-key` method in a dir of its own (agy caches the method per dir), the key in
		// the child's GEMINI_API_KEY only, no SSH marker and no email guard (an API key has no Google identity).
		const googleAccount = account && !apiKey ? paths : undefined;
		const workDir = paths ? path.join(paths.root, "work") : undefined;
		// Google mode never sees an API key from the environment: agy must serve the account's own signed-in login.
		const googleEnv = withoutApiKeys(baseEnv ?? process.env);
		const pool = new SessionPool({
			config: this.config,
			discovery: { accountId: this.#account?.id ?? DEFAULT_ACCOUNT, authMode: this.authMode },
			buildArgs: this.#options.pool?.buildArgs,
			env: apiKey ? googleEnv : googleAccount ? { ...googleEnv, ...FILE_STORAGE_ENV } : googleEnv,
			...(apiKey
				? {
						authMethod: "gemini-api-key",
						stagingOverride: { geminiDir: keyPaths.apiKeyGeminiDir, ...(workDir ? { workDir } : {}) },
						resolveEnv: async () => {
							const key = await this.resolveApiKey();
							if (!key) {
								throw new AgyError(
									"auth",
									`agy authentication required (not logged in): the stored Gemini API key for ${this.#account ? `account ${this.#account.id}` : "the default account"} is gone; set it again in /agy-native menu or remove it to use the Google login`,
								);
							}
							return { ...googleEnv, GEMINI_API_KEY: key };
						},
						...(paths || this.#options.pool?.buildArgs
							? {
									extraArgs: (staging: { geminiDir: string }) => [
										...(this.#options.pool?.buildArgs ? ["--gemini-dir", staging.geminiDir] : []),
										...(paths ? ["--log-file", logFile] : []),
									],
								}
							: {}),
						...(paths
							? {
									beforeStart: prepareLog,
									onStartFailed: releasePendingLog,
									onStarted: attachAccountLog,
								}
							: {}),
					}
				: {}),
			...(googleAccount
				? {
						stagingOverride: { geminiDir: googleAccount.geminiDir, workDir: path.join(googleAccount.root, "work") },
						extraArgs: (staging) =>
							// The real argv already names the gemini dir through the staging override; a test argv may not.
							this.#options.pool?.buildArgs
								? ["--gemini-dir", staging.geminiDir, "--log-file", logFile]
								: ["--log-file", logFile],
						beforeStart: prepareLog,
						onStartFailed: releasePendingLog,
						// The log file is fixed per process: read the one this process was started with.
						verifyProcess: (proc, sessionFailure) => this.#checkIdentity(this.#logOf.get(proc) ?? logFile, proc, sessionFailure),
						onStarted: attachAccountLog,
					}
				: {}),
			log: this.trace,
			onHealth: (event) => this.#onHealth(event),
			features: () => this.features,
			validate:
				this.#options.pool?.validate ??
				((init: AcpInitializeResult) => {
					const report = deriveFeatures(init, getMatrix());
					this.#report = report;
					this.#maybeNotify(report);
					try {
						assertUsable(report);
					} catch (error) {
						if (error instanceof AgyCompatError) {
							throw new AgyError("compat", `pi-antigravity-native is unavailable: ${error.message}`, { cause: error });
						}
						throw error;
					}
				}),
		});
		this.#detach?.();
		this.#detach = pool.attachHooks();
		return pool;
	}

	/** Error text as pi sees it: default account unchanged; an extra account's message names the account so a fallback
	 *  notice says which one failed. An account id is always prefixed by "account ", so it cannot form a bare
	 *  three-digit number that the classifier would read as an HTTP status; agy's own text is left untouched. */
	decorateError(message: string): string {
		if (!this.#account) return message;
		const id = this.#account.id;
		return message.includes(`account ${id}`) ? message : `${message} (account ${id})`;
	}

	/** Identity guard for an extra account: agy must use the account's own token file and be signed in as the expected
	 *  email. Anything else (keyring fallback, signed out, another account) stops the process before it serves a turn. */
	async #checkIdentity(logFile: string, proc: AcpProcess, sessionFailure: unknown): Promise<void> {
		const account = this.#account;
		if (!account) return;
		// Stop waiting as soon as the process is gone: it will never write the line.
		const gone = new AbortController();
		void proc.exited.then(() => gone.abort());
		const identity = await waitForIdentity(logFile, this.#options.identityTimeoutMs ?? 10_000, gone.signal);
		// session/new failed before agy resolved any login (we stopped the process, it crashed, the call timed out): that
		// is not evidence about the account. Report the original failure instead of a guard verdict, so no 5-minute
		// "unusable" hint is recorded for an ordinary reset.
		const resolved = identity.fileStorage || identity.email !== undefined || identity.signedOut;
		if (sessionFailure !== undefined && !resolved) throw sessionFailure;
		const login = `run /agy-native login ${account.id}`;
		const fail = (kind: "auth" | "compat", message: string): never => {
			this.#identity = { at: Date.now(), identity, ok: false, message };
			this.trace(`identity: FAILED ${message}`);
			throw new AgyError(kind, message);
		};
		// agy wrote no token-storage marker, no email and no signed-out notice: this guard observed nothing about which
		// account the process would serve. That is an unknown, not the keyring fallback it cannot see, so say so and fail
		// retryably; a compat verdict would hide the account for UNUSABLE_HINT_MS over a log this guard never read.
		if (!resolved) {
			this.trace(`identity: UNRESOLVED account ${account.id}: agy's log stated neither token storage, an email nor a signed-out result`);
			throw new AgyError(
				"spawn",
				`agy spawn failed: could not confirm which account agy serves for account ${account.id}: its log reported neither per-account token storage, an authenticated email nor a signed-out result, so whether it would use the account's own login or the default keyring is unknown; retry, and run /agy-native login ${account.id} if this repeats`,
			);
		}
		if (!identity.fileStorage) {
			fail("compat", `pi-antigravity-native is unavailable: agy did not switch to per-account token storage for account ${account.id}, so it would use the default login (see ARCHITECTURE.md, "Upgrading agy baselines")`);
		}
		if (!identity.email) {
			fail("auth", `agy authentication required (not logged in) for account ${account.id}; ${login}`);
		}
		if (account.email && identity.email?.toLowerCase() !== account.email.toLowerCase()) {
			fail(
				"auth",
				`agy authentication required (not logged in) for account ${account.id}: agy is signed in as ${maskEmail(identity.email)}, expected ${maskEmail(account.email)}; ${login}`,
			);
		}
		this.#identity = { at: Date.now(), identity, ok: true };
		this.trace(`identity: ok ${maskEmail(identity.email)} (file storage)`);
	}

	/** Cheap, process-free answer to "should agy models be offered?": the executable exists and the last real use did
	 *  not find agy logged out or too old (within UNUSABLE_HINT_MS). pi waits for this during startup, so it must not
	 *  start agy; the handshake happens on first real use and records the outcome. */
	async availability(): Promise<{ available: boolean; reason?: string }> {
		const inspection = await this.inspectCommand();
		if (!inspection.resolvedPath) {
			return { available: false, reason: `agy was not found (command "${this.config.command}"); install the Antigravity CLI or set PI_AGY_COMMAND` };
		}
		if (this.authMode === "api-key" && !(await this.resolveApiKey())) {
			return { available: false, reason: "the stored Gemini API key is gone: set it again in /agy-native menu" };
		}
		const state = await readState(this.stateDir);
		const bad = state.unusable;
		if (bad && Date.now() - bad.at < UNUSABLE_HINT_MS) {
			this.#hintRecorded = true;
			return { available: false, reason: bad.message };
		}
		return { available: true };
	}

	/** Tell the user once per agy version when it runs untested or a fallback is in use. */
	#maybeNotify(report: FeatureReport): void {
		if (report.problems.length > 0 || (report.versionStatus === "tested" && report.warnings.length === 0)) return;
		const key = `${report.agyVersion}:${report.versionStatus}`;
		if (this.#noticed.has(key)) return;
		this.#noticed.add(key);
		const lines = [`pi-antigravity-native: agy ${report.agyVersion || "(unknown version)"} is ${report.versionStatus}.`, ...report.warnings];
		lines.push("Run /agy-native doctor for details; see ARCHITECTURE.md, \"Upgrading agy baselines\", to refresh the compatibility baseline.");
		this.onNotice?.(lines.join(" "), "warning");
	}

	/** Filesystem-only resolution of the configured agy command (no process); cached with availability and a short
	 *  negative re-check so installing agy later is noticed. */
	async inspectCommand(): Promise<AgyCommandInspection> {
		const cached = this.#commandCheck;
		const fresh = cached && cached.command === this.config.command;
		if (fresh) {
			const inspection = await cached.result;
			if (inspection.resolvedPath || Date.now() - cached.at < NOT_FOUND_RECHECK_MS) return inspection;
			return this.#startCommandCheck();
		}
		return this.#startCommandCheck();
	}

	#startCommandCheck(): Promise<AgyCommandInspection> {
		const result = inspectAgyCommand(this.config.command, this.#options.env ?? process.env);
		this.#commandCheck = { command: this.config.command, at: Date.now(), result };
		return result;
	}

	#onHealth(event: HealthEvent): void {
		if (this.#disposed) return; // a disposed runtime must not write into a directory that may be going away
		let update: Promise<void> | undefined;
		if (!event.ok) {
			this.#hintRecorded = true;
			const unusable = { at: Date.now(), kind: event.kind, message: event.message };
			update = readState(this.stateDir).then((state: BridgeState) => writeState(this.stateDir, { ...state, unusable }));
		} else if (this.#hintRecorded) {
			this.#hintRecorded = false;
			update = readState(this.stateDir).then((state: BridgeState) =>
				writeState(this.stateDir, {
					lastOkAt: Date.now(),
					agyVersion: event.version ?? state.agyVersion,
				}),
			);
		}
		if (!update) return;
		const tracked: Promise<void> = update
			.catch((error: unknown) => this.trace(`state write failed: ${describeError(error)}`))
			.finally(() => this.#writes.delete(tracked));
		this.#writes.add(tracked);
	}

	/** Record a failure that happened mid-turn (for example an expired login) so the models stop being offered. */
	noteFailure(error: unknown): void {
		const normalized = normalizeAgyError(error);
		if (normalized.kind === "auth" || normalized.kind === "compat") {
			this.#onHealth({ ok: false, kind: normalized.kind, message: normalized.message });
		}
	}

	/** Apply provider-scoped settings that pi hands over through auth hooks (PI_AGY_COMMAND, PI_AGY_HOME, ...).
	 *  A changed command or home directory restarts the shared process on its next use. */
	applyEnv(providerEnv: Record<string, string | undefined> | undefined): void {
		if (!providerEnv || Object.keys(providerEnv).length === 0) return;
		const next = loadConfig({ ...(this.#options.env ?? process.env), ...providerEnv });
		const changed = next.command !== this.config.command || next.home !== this.config.home;
		this.config = next;
		if (!changed) {
			this.#pool.updateConfig(next); // limits and timeouts need no restart
			return;
		}
		const old = this.#pool;
		this.#pool = this.#createPool();
		const retired: Promise<void> = old.dispose().then(
			() => undefined,
			(error: unknown) => this.#options.log?.(`retired agy pool failed to stop: ${describeError(error)}`),
		);
		this.#retiring.add(retired);
		void retired.finally(() => this.#retiring.delete(retired));
	}

	/** Wait until pools replaced by `applyEnv` have stopped their processes. */
	async settleRetired(): Promise<void> {
		await Promise.allSettled([...this.#retiring]);
	}

	/** Remember a context window reported by agy (`usage_update.size`) for the next model refresh. */
	observeWindow(modelId: string, size: number): void {
		if (Number.isFinite(size) && size > 0) this.observedWindows.set(modelId, Math.floor(size));
	}

	/** agy's own log file for a process, when this runtime started it with one. */
	logFileOf(proc: AcpProcess): string | undefined {
		return this.#logOf.get(proc);
	}

	/** Wait for state-file writes that have already started. */
	async flushWrites(): Promise<void> {
		await Promise.allSettled([...this.#writes]);
	}

	/** Retire this extension instance without latching its pool shut. Pi replaces the extension runtime on every
	 *  session_shutdown, but a background caller on the outgoing ModelRuntime can still finish or retry after the
	 *  event. Stop the current process and detach global hooks; such a late caller gets a fresh process, bounded by
	 *  the normal idle reaper. Use dispose() for terminal cleanup. */
	async recycle(): Promise<void> {
		await this.#retire(() => this.#pool.reset());
	}

	async dispose(): Promise<void> {
		await this.#retire(() => this.#pool.dispose());
	}

	async #retire(stopPool: () => Promise<void>): Promise<void> {
		this.#disposed = true;
		this.#detach?.();
		this.#detach = undefined;
		await Promise.allSettled([stopPool(), this.settleRetired()]);
		await this.flushWrites();
	}
}
