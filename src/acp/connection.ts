// One `agy acp` child process speaking newline-delimited JSON-RPC (ACP) over stdio.
//
// Responsibilities: spawn and tear down the child (our PID only, identity-checked), run the handshake and
// session calls, route `session/update` notifications to the listener of their session, answer the agent's
// requests with a deny-everything policy (this provider exposes no native tool; any permission request means
// something unexpected tried to act), and turn process death into rejected requests with a useful message.
// Nothing here knows about pi; stream.ts and session-pool.ts build on it.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JsonRpcSession, NO_REPLY } from "./jsonrpc.ts";
import { terminateProcessTree, trackSpawnedIdentity } from "./process-tree.ts";
import type {
	AcpConfigOption,
	AcpContentBlock,
	AcpInitializeResult,
	AcpNewSessionResult,
	AcpPermissionOption,
	AcpPromptResult,
	AcpUpdate,
} from "./types.ts";

export interface AcpProcessOptions {
	command: string;
	args: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
	/** Default timeout for control calls (initialize, session/new, set_config_option, session/close). */
	controlTimeoutMs: number;
	/** Called for stderr chunks (bounded tail is kept regardless). */
	onStderr?: (chunk: string) => void;
}

export type UpdateListener = (update: AcpUpdate) => void;

export interface ExitInfo {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: string;
}

/** Synthetic update emitted when the agent asks for a permission (we always refuse). */
export const PERMISSION_DENIED_UPDATE = "pi_agy_permission_denied";

const STDERR_TAIL_BYTES = 8 * 1024;
/** Bounds for updates that arrive for a session before its listener is attached (see #buffer). */
const MAX_PENDING_SESSIONS = 16;
const MAX_PENDING_UPDATES_PER_SESSION = 64;
/** Bound on sessions whose session/cancel is in flight (see #cancelling). */
const MAX_CANCELLING_SESSIONS = 256;

let packageVersion: string | undefined;

/** Read package.json lazily on the first handshake: importing this module must not touch disk. */
function clientVersion(): string {
	if (packageVersion !== undefined) return packageVersion;
	packageVersion = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
	return packageVersion;
}

/** This package's identity in the ACP handshake. The version is read from package.json (npm always publishes it next
 *  to `src/`), so the handshake cannot advertise a version this package is not. */
export const CLIENT_INFO = {
	name: "pi-agy-bridge",
	title: "pi-agy-bridge",
	get version(): string {
		return clientVersion();
	},
};

// Safety net for an abrupt pi exit: children still alive when this process exits are killed synchronously (the
// async tree kill cannot finish inside an `exit` handler). Normal shutdown goes through dispose().
const liveChildren = new Set<ChildProcess>();
let exitHookInstalled = false;

function getTaskkillPath(): string {
	return join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
}

function killLiveChildrenSync(): void {
	for (const child of liveChildren) {
		if (child.pid === undefined) continue;
		if (process.platform !== "win32" && (child.exitCode !== null || child.signalCode !== null)) continue;
		try {
			if (process.platform === "win32") {
				spawnSync(getTaskkillPath(), ["/PID", String(child.pid), "/T", "/F"], {
					stdio: "ignore",
					windowsHide: true,
					timeout: 3_000,
				});
			} else {
				child.kill("SIGKILL");
			}
		} catch {
			// Nothing more can be done while exiting.
		}
	}
}

function trackLive(child: ChildProcess): void {
	liveChildren.add(child);
	child.once("close", () => liveChildren.delete(child));
	child.once("error", () => liveChildren.delete(child));
	if (!exitHookInstalled) {
		exitHookInstalled = true;
		process.once("exit", killLiveChildrenSync);
	}
}

export class AcpProcess {
	readonly child: ChildProcess;
	readonly exited: Promise<ExitInfo>;
	#rpc: JsonRpcSession;
	#options: AcpProcessOptions;
	#listeners = new Map<string, UpdateListener>();
	/** Ordered updates seen for a session whose listener is not attached yet (setup response + notifications in one chunk). */
	#pending = new Map<string, AcpUpdate[]>();
	/** Sessions whose session/close was requested; late updates for them are ignored instead of buffered forever. */
	#closedSessions = new Set<string>();
	/** Sessions whose session/cancel is in flight: a permission request arriving in this window belongs to the
	 *  cancelled turn, so its reply is withheld and agy's cancel abandons it cleanly. */
	#cancelling = new Set<string>();
	#stderrTail = "";
	#exit: ExitInfo | undefined;
	#lastError: string | undefined;

	private constructor(options: AcpProcessOptions) {
		this.#options = options;
		this.child = spawn(options.command, options.args, {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: ["pipe", "pipe", "pipe"],
			// POSIX: its own process group, so teardown can reach agy's descendants (see terminateProcessTree). Windows
			// tears down the tree with taskkill /T and `detached` there would only separate the console.
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		trackSpawnedIdentity(this.child, options.command);
		trackLive(this.child);
		this.#rpc = new JsonRpcSession({
			send: (frame) => this.#write(frame),
			defaultTimeoutMs: options.controlTimeoutMs,
			onRequest: (method, params) => this.#onRequest(method, params),
			onNotification: (method, params) => this.#onNotification(method, params),
			onParseError: (line) => {
				this.#lastError = `unparseable ACP line: ${line}`;
			},
			onHandlerError: (error) => {
				this.#lastError = `stdout processing failed: ${error instanceof Error ? error.message : String(error)}`;
			},
			onOverflow: (detail) => {
				this.#lastError = detail;
				void this.dispose();
			},
		});
		this.exited = new Promise<ExitInfo>((resolve) => {
			const finish = (info: ExitInfo): void => {
				if (this.#exit) return;
				this.#exit = info;
				this.#rpc.abortAll(this.#describeExit(info));
				resolve(info);
			};
			this.child.once("exit", (code, signal) => finish({ code, signal }));
			this.child.once("error", (error) => finish({ code: null, signal: null, spawnError: error.message }));
		});
		this.child.stdout?.setEncoding("utf8");
		this.child.stdout?.on("data", (chunk: string) => {
			try {
				this.#rpc.feed(chunk);
			} catch (error) {
				this.#lastError = `stdout processing failed: ${error instanceof Error ? error.message : String(error)}`;
			}
		});
		this.child.stderr?.setEncoding("utf8");
		this.child.stderr?.on("data", (chunk: string) => {
			this.#stderrTail = (this.#stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
			options.onStderr?.(chunk);
		});
		// A write after the child died raises EPIPE on stdin; the exit handler already reports the real cause.
		this.child.stdin?.on("error", (error) => {
			this.#lastError = `agy stdin: ${error.message}`;
		});
	}

	static start(options: AcpProcessOptions): AcpProcess {
		return new AcpProcess(options);
	}

	get alive(): boolean {
		return this.#exit === undefined;
	}

	get stderrTail(): string {
		return this.#stderrTail;
	}

	get lastError(): string | undefined {
		return this.#lastError;
	}

	#describeExit(info: ExitInfo): string {
		if (info.spawnError) return `could not start agy: ${info.spawnError}`;
		const tail = this.#stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ");
		const how = info.signal ? `signal ${info.signal}` : `code ${info.code}`;
		return `agy acp exited (${how})${tail ? `: ${tail}` : ""}`;
	}

	#write(frame: string): void {
		const stdin = this.child.stdin;
		if (!stdin || stdin.destroyed || !stdin.writable) return;
		stdin.write(`${frame}\n`);
	}

	#notify(method: string, params: unknown): void {
		this.#write(JSON.stringify({ jsonrpc: "2.0", method, params }));
	}

	#onNotification(method: string, params: unknown): void {
		if (method !== "session/update" || typeof params !== "object" || params === null) return;
		const { sessionId, update } = params as { sessionId?: unknown; update?: unknown };
		if (typeof sessionId !== "string" || typeof update !== "object" || update === null) return;
		const listener = this.#listeners.get(sessionId);
		if (listener) {
			this.#deliver(listener, update as AcpUpdate);
			return;
		}
		this.#buffer(sessionId, update as AcpUpdate);
	}

	#deliver(listener: UpdateListener, update: AcpUpdate): void {
		try {
			listener(update);
		} catch (error) {
			this.#lastError = `update listener failed: ${error instanceof Error ? error.message : String(error)}`;
		}
	}

	/** A setup result (`session/new`, `session/resume`, `session/fork`) and the notifications that follow it can arrive in
	 *  one read chunk, before the caller has the session id to attach a listener. Keep the first bounded updates per
	 *  session (later ones are dropped) so `listen` flushes those updates instead of dropping them. */
	#buffer(sessionId: string, update: AcpUpdate): void {
		if (this.#closedSessions.has(sessionId)) return;
		let queued = this.#pending.get(sessionId);
		if (!queued) {
			if (this.#pending.size >= MAX_PENDING_SESSIONS) return;
			queued = [];
			this.#pending.set(sessionId, queued);
		}
		if (queued.length < MAX_PENDING_UPDATES_PER_SESSION) queued.push(update);
	}

	async #onRequest(method: string, params: unknown): Promise<unknown> {
		if (method !== "session/request_permission") {
			throw new Error(`pi-antigravity-native does not implement ${method}`);
		}
		const p = (params ?? {}) as { sessionId?: unknown; toolCall?: unknown; options?: AcpPermissionOption[] };
		const cancelling = typeof p.sessionId === "string" && this.#cancelling.has(p.sessionId);
		const options = Array.isArray(p.options) ? p.options : [];
		const reject = options.find((o) => o.kind === "reject_once") ?? options.find((o) => String(o.kind).startsWith("reject"));
		if (typeof p.sessionId === "string") {
			this.#onNotification("session/update", {
				sessionId: p.sessionId,
				update: { sessionUpdate: PERMISSION_DENIED_UPDATE, toolCall: p.toolCall, ...(cancelling ? { cancelled: true } : {}) },
			});
		}
		if (cancelling) return NO_REPLY;
		return { outcome: reject?.optionId ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" } };
	}

	async initialize(): Promise<AcpInitializeResult> {
		const result = await this.#rpc.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: CLIENT_INFO,
		});
		return (result ?? {}) as AcpInitializeResult;
	}

	/** Select an advertised auth method (`gemini-api-key` reads GEMINI_API_KEY from agy's environment; verified on agy
	 *  1.5.17). agy caches the method in its gemini dir, so a dir must only ever serve one method. */
	async authenticate(methodId: string): Promise<void> {
		await this.#rpc.request("authenticate", { methodId });
	}

	/** Reopen a conversation agy already holds (its own store) without replaying it. Verified on agy 1.5.17: works in a
	 *  new process, after session/close, and keeps the session's appended system prompt; an unknown id fails with
	 *  "Failed to read session". The result has the same shape as session/new. */
	async resumeSession(params: { sessionId: string; cwd: string }): Promise<AcpNewSessionResult> {
		// A persisted session can be resumed in the same process after session/close; notifications buffered with this
		// response must be accepted again before the caller has a listener for the id.
		this.#closedSessions.delete(params.sessionId);
		const result = (await this.#rpc.request("session/resume", { sessionId: params.sessionId, cwd: params.cwd, mcpServers: [] })) as
			| AcpNewSessionResult
			| undefined;
		return { ...(result ?? {}), sessionId: params.sessionId };
	}

	/** Copy an existing conversation into a new active session (agy 1.6.1 `sessionCapabilities.fork`). Without a cursorId
	 *  the server copies its latest position; the source session stays unchanged. */
	async forkSession(params: { sessionId: string; cwd: string; systemPromptAppend?: string }): Promise<AcpNewSessionResult> {
		const body: Record<string, unknown> = { sessionId: params.sessionId, cwd: params.cwd, mcpServers: [] };
		if (params.systemPromptAppend) body._meta = { antigravity: { systemPrompt: { append: params.systemPromptAppend } } };
		const result = (await this.#rpc.request("session/fork", body)) as AcpNewSessionResult | undefined;
		if (!result || typeof result.sessionId !== "string") throw new Error("agy acp: session/fork returned no sessionId");
		return result;
	}

	/** Create a session. `systemPromptAppend` rides `_meta.antigravity.systemPrompt.append` (verified on agy 1.5.3 and 1.5.8).
	 *  (0.4.6 also sent `disableBuiltInTools`; no measurable effect on 1.5.19/1.5.20, dropped in 0.5.0.) */
	async newSession(params: { cwd: string; systemPromptAppend?: string }): Promise<AcpNewSessionResult> {
		const body: Record<string, unknown> = { cwd: params.cwd, mcpServers: [] };
		if (params.systemPromptAppend) body._meta = { antigravity: { systemPrompt: { append: params.systemPromptAppend } } };
		const result = (await this.#rpc.request("session/new", body)) as AcpNewSessionResult | undefined;
		if (!result || typeof result.sessionId !== "string") throw new Error("agy acp: session/new returned no sessionId");
		return result;
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<AcpConfigOption[] | undefined> {
		const result = (await this.#rpc.request("session/set_config_option", { sessionId, configId, value })) as
			| { configOptions?: AcpConfigOption[] }
			| undefined;
		return Array.isArray(result?.configOptions) ? result.configOptions : undefined;
	}

	/** Route this session's `session/update` notifications to `listener` until the returned disposer is called. */
	listen(sessionId: string, listener: UpdateListener): () => void {
		this.#listeners.set(sessionId, listener);
		this.#closedSessions.delete(sessionId);
		const queued = this.#pending.get(sessionId);
		if (queued) {
			this.#pending.delete(sessionId);
			for (const update of queued) this.#deliver(listener, update);
		}
		return () => {
			if (this.#listeners.get(sessionId) === listener) this.#listeners.delete(sessionId);
		};
	}

	/** Send one prompt turn. No timeout here: the caller owns the silence guard and cancellation. */
	async prompt(sessionId: string, prompt: AcpContentBlock[]): Promise<AcpPromptResult> {
		this.#cancelling.delete(sessionId);
		try {
			const result = (await this.#rpc.request("session/prompt", { sessionId, prompt }, 0)) as AcpPromptResult | undefined;
			if (!result || typeof result.stopReason !== "string") throw new Error("agy acp: session/prompt returned no stopReason");
			return result;
		} catch (error) {
			// Turn-level failures belong here too: handshake-only diagnostics would miss a failed prompt on a healthy process.
			this.#lastError = `session/prompt: ${error instanceof Error ? error.message : String(error)}`;
			throw error;
		} finally {
			// Only withhold permission replies while session/cancel is actively in flight for an unsettled prompt.
			this.#cancelling.delete(sessionId);
		}
	}

	cancel(sessionId: string): void {
		this.#cancelling.delete(sessionId);
		this.#cancelling.add(sessionId);
		if (this.#cancelling.size > MAX_CANCELLING_SESSIONS) {
			this.#cancelling.delete(this.#cancelling.values().next().value as string);
		}
		this.#notify("session/cancel", { sessionId });
	}

	async closeSession(sessionId: string): Promise<void> {
		this.#listeners.delete(sessionId);
		this.#pending.delete(sessionId);
		this.#cancelling.delete(sessionId);
		this.#closedSessions.add(sessionId);
		if (this.#closedSessions.size > 256) this.#closedSessions.delete(this.#closedSessions.values().next().value as string);
		try {
			await this.#rpc.request("session/close", { sessionId });
		} catch (error) {
			// session/close is optional (capability); a dead process also lands here.
			this.#lastError = `session/close: ${error instanceof Error ? error.message : String(error)}`;
		} finally {
			this.#pending.delete(sessionId);
		}
	}

	/** Tear the process down (our PID only). Safe to call repeatedly. */
	async dispose(): Promise<void> {
		this.#rpc.abortAll("pi-agy-bridge disposed the agy process");
		this.#listeners.clear();
		this.#pending.clear();
		this.#closedSessions.clear();
		this.#cancelling.clear();
		try {
			if (this.alive) await terminateProcessTree(this.child, { posixGroup: true });
		} finally {
			this.child.stdin?.destroy();
			this.child.stdout?.destroy();
			this.child.stderr?.destroy();
		}
		await Promise.race([this.exited, new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref())]);
	}
}
