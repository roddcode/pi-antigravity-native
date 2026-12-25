// Antigravity accounts: a persisted registry (<home>/accounts.json) plus the paths, identity guard and login runner
// for each extra account.
//
// agy keeps ONE login per OS user in the keyring (Windows: Credential Manager entry `gemini:antigravity`). It switches
// to a per-folder token file (`<gemini-dir>/antigravity-cli/antigravity-oauth-token`) when it believes it runs in an
// SSH session, so an extra account is an agy process with its own `--gemini-dir` and the `SSH_CONNECTION` marker.
// Measured on agy 1.5.12 (.plan/agy-multi-account/evidence). The default account keeps the keyring, exactly as before.
//
// The bridge never reads a token. It reads only agy's own log line ("authenticated successfully as <email>") to tell
// which account a process serves, and refuses to use an extra-account process that is not the expected account.

import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { terminateProcessTree, trackSpawnedIdentity } from "./acp/process-tree.ts";
import { writeFileAtomic } from "./atomic-write.ts";

/** Folder name / registry key. Kept short and filesystem-safe. */
export const ACCOUNT_ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
export const DEFAULT_ACCOUNT = "default";
/** Provider id of the default (keyring) account; extra accounts are `agy-<alias ?? id>`. */
export const DEFAULT_PROVIDER = "agy";
/** The value is only a marker: agy checks that the variable exists. */
export const FILE_STORAGE_ENV = { SSH_CONNECTION: "pi-agy-bridge 0 pi-agy-bridge 0" } as const;

/** Variables agy would read as API-key credentials. */
const API_KEY_ENV = new Set(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);

/** A copy of `env` without any API-key variable, in any letter case (Windows environment names are case-insensitive,
 *  so `gemini_api_key` would reach agy as GEMINI_API_KEY). Applied to every agy spawn: a Google-login process must
 *  serve the account's own login, and an API-key process gets only the key stored for its account. */
export function withoutApiKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const copy: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(env)) if (!API_KEY_ENV.has(name.toUpperCase())) copy[name] = value;
	return copy;
}

/** How an account signs in. `google` (the default): the real agy CLI with the account's own signed-in Google login
 *  (keyring for the default account, its own token file for extras), exactly as before 0.4.0. `api-key`: agy's
 *  `gemini-api-key` ACP auth method. An account is in `api-key` mode exactly when a key is stored for it through the
 *  menu; the environment's GEMINI_API_KEY is never used. Derived from the key file, never persisted separately. */
export type AuthMode = "google" | "api-key";

export interface AccountRecord {
	id: string;
	alias?: string;
	/** Derived at load from the account's stored key (absent = `google`); not written to accounts.json. */
	auth?: AuthMode;
	/** The Google account this profile must serve; recorded at sign-in (or set by PI_AGY_ACCOUNT_<ID>_EMAIL). */
	email?: string;
	enabled: boolean;
	createdAt: number;
	/** Defined by PI_AGY_ACCOUNTS rather than the registry file (cannot be removed from the menu). */
	fromEnv?: boolean;
}

interface RegistryFile {
	version: 1;
	accounts: AccountRecord[];
}

const FILE = "accounts.json";

export function validateAccountName(value: string, kind: "id" | "alias"): string | undefined {
	if (!ACCOUNT_ID.test(value)) return `${kind} must be 1-32 characters of a-z, 0-9 and '-', starting and ending with a letter or digit`;
	// A purely numeric name ("429") would surface in error text as a bare number the fallback classifier reads as a status.
	if (!/[a-z]/.test(value)) return `${kind} must contain at least one letter`;
	if (value === DEFAULT_ACCOUNT || value === "agy") return `"${value}" is reserved`;
	return undefined;
}

/** `agy` for the default account, `agy-<alias ?? id>` otherwise. */
export function providerIdFor(account: Pick<AccountRecord, "id" | "alias">): string {
	return account.id === DEFAULT_ACCOUNT ? DEFAULT_PROVIDER : `agy-${account.alias ?? account.id}`;
}

/** pi-ai's compat stream registry is keyed by api id, so every account gets its own. */
export function apiIdFor(account: Pick<AccountRecord, "id" | "alias">): string {
	return account.id === DEFAULT_ACCOUNT ? "agy-acp" : `agy-acp-${account.alias ?? account.id}`;
}

export function labelFor(account: Pick<AccountRecord, "id" | "alias">): string {
	return account.id === DEFAULT_ACCOUNT ? "default" : (account.alias ?? account.id);
}

/** `timm…2385@gmail.com`: enough to tell accounts apart in a status line, not a full address. */
export function maskEmail(email: string | undefined): string {
	if (!email) return "unknown";
	const at = email.indexOf("@");
	if (at <= 0) return "…";
	const local = email.slice(0, at);
	const shown = local.length <= 4 ? local.slice(0, 1) : `${local.slice(0, 4)}…${local.length > 8 ? local.slice(-4) : ""}`;
	return `${shown}@${email.slice(at + 1)}`;
}

export interface AccountPaths {
	root: string;
	geminiDir: string;
	/** agy data dir for API-key mode. Separate from `geminiDir` because agy caches the chosen auth method in its dir
	 *  (`antigravity-cli/cache/acp-auth-state.json`), so one dir must never serve both modes. */
	apiKeyGeminiDir: string;
	/** The stored Gemini API key (plain text, user-only permissions). Never logged. */
	apiKeyFile: string;
	logFile: string;
	/** The previous process's agy log, kept so a failure (a stall, a timeout) can be read after the restart. */
	prevLogFile: string;
	loginLog: string;
	tokenFile: string;
}

export function accountPaths(home: string, id: string): AccountPaths {
	const root = path.join(home, "accounts", id);
	const geminiDir = path.join(root, "gemini");
	return {
		root,
		geminiDir,
		apiKeyGeminiDir: path.join(root, "gemini-apikey"),
		apiKeyFile: path.join(root, "api-key"),
		logFile: path.join(root, "acp.log"),
		prevLogFile: path.join(root, "acp.prev.log"),
		loginLog: path.join(root, "login.log"),
		tokenFile: path.join(geminiDir, "antigravity-cli", "antigravity-oauth-token"),
	};
}

/** ACP logs are private to one pi process. Several pi agents can use the same account concurrently without rotating
 *  or deleting the log another process still has open. `owner` is a test seam; production uses pi's process id. */
export function accountProcessPaths(home: string, id: string, owner = process.pid): AccountPaths {
	const paths = accountPaths(home, id);
	return {
		...paths,
		logFile: path.join(paths.root, `acp-${owner}.log`),
		prevLogFile: path.join(paths.root, `acp-${owner}.prev.log`),
	};
}

let logSeq = 0;
/** Logs handed to agy processes of this pi process that have not exited yet: never deleted by a later start. */
const liveLogs = new Set<string>();

/** The agy process using `file` has exited: its log may be cleaned up by a later start. */
export function releaseAccountLog(file: string): void {
	liveLogs.delete(file);
}

/** Whether `file` is still tracked as belonging to a live agy process of this pi process. */
export function isAccountLogLive(file: string): boolean {
	return liveLogs.has(file);
}

/** A fresh agy log path for ONE process start: `acp-<owner>-<start id>.log` in the account folder. A path is never
 *  reused, so a process that is still exiting (Windows keeps its log open for a moment) or a second runtime of the same
 *  account in this pi process can no longer make the next start fail with EBUSY (seen in real traces on 2026-11-28).
 *  Older logs of this owner are deleted except the newest one, which stays readable as the previous run; a log that is
 *  still open is skipped and removed on a later start. Returns the new path; nothing is created. */
export async function nextAccountLog(
	paths: Pick<AccountPaths, "root">,
	owner = process.pid,
	io: { readdir: typeof readdir; stat: typeof stat; rm: typeof rm } = { readdir, stat, rm },
): Promise<string> {
	const prefix = `acp-${owner}-`;
	const names = (await io.readdir(paths.root).catch(() => [] as string[])).filter((name) => name.startsWith(prefix) && name.endsWith(".log"));
	const dated = await Promise.all(
		names.map(async (name) => ({ name, at: (await io.stat(path.join(paths.root, name)).catch(() => undefined))?.mtimeMs ?? 0 })),
	);
	dated.sort((a, b) => b.at - a.at);
	// Keep the newest finished log (the previous run) and every log a running process (another runtime of this account in
	// this pi process) still writes.
	const finished = dated.filter(({ name }) => !liveLogs.has(path.join(paths.root, name)));
	await Promise.all(finished.slice(1).map(({ name }) => io.rm(path.join(paths.root, name), { force: true }).catch(() => undefined)));
	logSeq += 1;
	const file = path.join(paths.root, `${prefix}${Date.now().toString(36)}${logSeq.toString(36)}.log`);
	liveLogs.add(file);
	return file;
}

/** Before an extra-account process starts: move its last log to the matching previous-log path (replacing the older
 *  one) so the new process starts with an empty log for the identity guard, while the previous run stays readable. */
export async function rotateAccountLog(
	paths: Pick<AccountPaths, "logFile" | "prevLogFile">,
	io: { rename: typeof rename; rm: typeof rm } = { rename, rm },
): Promise<void> {
	// On Windows a process that is still exiting can hold the log for a moment (EBUSY/EPERM/EACCES): retry briefly.
	for (let attempt = 0; attempt < 5; attempt += 1) {
		try {
			await io.rename(paths.logFile, paths.prevLogFile);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (code === "ENOENT") return;
			if (!["EBUSY", "EPERM", "EACCES"].includes(code)) break;
			await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
		}
	}
	// Still cannot move it: drop it (as before 0.3.0), the identity guard needs a fresh log.
	await io.rm(paths.logFile, { force: true, maxRetries: 5, retryDelay: 100 });
}

/** Where the default account keeps its API key and API-key agy dir: directly under the bridge home. */
export function defaultAccountPaths(home: string): Pick<AccountPaths, "root" | "apiKeyGeminiDir" | "apiKeyFile"> {
	return { root: home, apiKeyGeminiDir: path.join(home, "gemini-apikey"), apiKeyFile: path.join(home, "api-key") };
}

export function apiKeyPathsFor(home: string, id: string): Pick<AccountPaths, "root" | "apiKeyGeminiDir" | "apiKeyFile"> {
	return id === DEFAULT_ACCOUNT ? defaultAccountPaths(home) : accountPaths(home, id);
}

/** A Gemini API key: printable, no whitespace, a sane length. Rejects pasted prose or a whole env line. */
export function validateApiKey(value: string): string | undefined {
	if (!value) return "the API key is empty";
	if (/\s/.test(value)) return "the API key must not contain spaces or line breaks";
	if (value.length < 20 || value.length > 200) return "that does not look like a Gemini API key (expected 20-200 characters)";
	if (!/^[\x21-\x7e]+$/.test(value)) return "the API key contains characters an API key never has";
	return undefined;
}

/** The stored key, or undefined. A read problem counts as "no key" (the caller falls back to GEMINI_API_KEY). */
export async function readApiKey(file: string): Promise<string | undefined> {
	try {
		const value = (await readFile(file, "utf8")).trim();
		return value && !validateApiKey(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** Store (or with undefined, delete) an account's API key. Written atomically and readable by the user only. */
export async function writeApiKey(file: string, value: string | undefined): Promise<void> {
	if (value === undefined) {
		await rm(file, { force: true });
		return;
	}
	const problem = validateApiKey(value);
	if (problem) throw new Error(problem);
	await mkdir(path.dirname(file), { recursive: true });
	await writeFileAtomic(file, `${value}\n`);
	// POSIX: owner read/write only. Windows ignores the mode; the file lives in the user's own profile.
	await chmod(file, 0o600).catch(() => undefined);
}

/** Mask a key for display: the first four and last four characters only. */
export function maskApiKey(value: string): string {
	return value.length <= 8 ? "…" : `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/** Is a saved login present for this extra account (existence only; the file is never read)? */
export async function hasSavedLogin(home: string, id: string): Promise<boolean> {
	try {
		return (await stat(accountPaths(home, id).tokenFile)).isFile();
	} catch {
		return false;
	}
}

// ---- registry ----------------------------------------------------------------------------------------------------

export async function readRegistry(home: string): Promise<AccountRecord[]> {
	let text: string;
	try {
		text = await readFile(path.join(home, FILE), "utf8");
	} catch {
		return [];
	}
	try {
		const parsed = JSON.parse(text) as Partial<RegistryFile>;
		if (!Array.isArray(parsed.accounts)) return [];
		const seen = new Set<string>();
		const out: AccountRecord[] = [];
		for (const raw of parsed.accounts) {
			if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || validateAccountName(raw.id, "id")) continue;
			if (seen.has(raw.id)) continue;
			seen.add(raw.id);
			const alias = typeof raw.alias === "string" && !validateAccountName(raw.alias, "alias") ? raw.alias : undefined;
			out.push({
				id: raw.id,
				...(alias ? { alias } : {}),
				...(typeof raw.email === "string" && raw.email.includes("@") ? { email: raw.email } : {}),
				enabled: raw.enabled !== false,
				createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
			});
		}
		return out;
	} catch {
		return [];
	}
}

/** An account's sign-in method: `api-key` exactly when a valid key is stored for it. */
export async function authModeFor(home: string, id: string): Promise<AuthMode> {
	return (await readApiKey(apiKeyPathsFor(home, id).apiKeyFile)) ? "api-key" : "google";
}

export async function writeRegistry(home: string, accounts: readonly AccountRecord[]): Promise<void> {
	await mkdir(home, { recursive: true });
	const file: RegistryFile = {
		version: 1,
		accounts: accounts
			.filter((account) => !account.fromEnv && account.id !== DEFAULT_ACCOUNT)
			.map(({ id, alias, email, enabled, createdAt }) => ({ id, ...(alias ? { alias } : {}), ...(email ? { email } : {}), enabled, createdAt })),
	};
	await writeFileAtomic(path.join(home, FILE), `${JSON.stringify(file, null, 2)}\n`);
}

/** Registry accounts plus PI_AGY_ACCOUNTS (comma list) and PI_AGY_ACCOUNT_<ID>_EMAIL overrides. Invalid env ids are
 *  reported, not thrown. */
export function mergeEnvAccounts(
	registry: readonly AccountRecord[],
	env: Record<string, string | undefined>,
): { accounts: AccountRecord[]; warnings: string[] } {
	const warnings: string[] = [];
	const accounts = registry.map((account) => ({ ...account }));
	const listed = new Set<string>();
	for (const raw of (env.PI_AGY_ACCOUNTS ?? "").split(",")) {
		const id = raw.trim().toLowerCase();
		if (!id) continue;
		if (listed.has(id)) {
			warnings.push(`PI_AGY_ACCOUNTS: "${id}" is listed twice; the duplicate is ignored`);
			continue;
		}
		listed.add(id);
		const problem = validateAccountName(id, "id");
		if (problem) {
			warnings.push(`PI_AGY_ACCOUNTS: "${id}" ignored (${problem})`);
			continue;
		}
		if (!accounts.some((account) => account.id === id)) accounts.push({ id, enabled: true, createdAt: 0, fromEnv: true });
	}
	for (const account of accounts) {
		const email = env[`PI_AGY_ACCOUNT_${account.id.toUpperCase().replace(/-/g, "_")}_EMAIL`]?.trim();
		if (email?.includes("@")) account.email = email;
	}
	const providers = new Map<string, string>();
	for (const account of accounts) {
		const provider = providerIdFor(account);
		const clash = providers.get(provider);
		if (clash) {
			warnings.push(`account "${account.id}" ignored: provider ${provider} is already used by "${clash}"`);
			account.enabled = false;
			continue;
		}
		providers.set(provider, account.id);
	}
	return { accounts, warnings };
}

/** Why a new id/alias cannot be used, or undefined when it can. */
export function nameConflict(accounts: readonly AccountRecord[], value: string, kind: "id" | "alias", self?: string): string | undefined {
	const problem = validateAccountName(value, kind);
	if (problem) return problem;
	for (const account of accounts) {
		if (account.id === self) continue;
		if (account.id === value || account.alias === value) return `"${value}" is already used by account "${account.id}"`;
	}
	return undefined;
}

export async function removeAccountFolder(home: string, id: string): Promise<void> {
	if (validateAccountName(id, "id")) throw new Error(`refusing to delete folder for invalid account id "${id}"`);
	const target = accountPaths(home, id).root;
	// Defence in depth: only ever a direct child of <home>/accounts.
	if (path.dirname(target) !== path.join(home, "accounts")) throw new Error(`refusing to delete ${target}`);
	// Windows can hold a just-killed agy's files for a moment (EBUSY/EPERM).
	await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

// ---- identity ----------------------------------------------------------------------------------------------------

export interface Identity {
	/** agy said it uses the per-folder token file (the SSH trigger worked). */
	fileStorage: boolean;
	email?: string;
	/** agy found no saved login for this folder. */
	signedOut: boolean;
}

const AUTHENTICATED = /authenticated successfully as (\S+@\S+)/g;

/** Parse agy's own log text. The LAST authenticated email wins (a log file may hold several runs). */
export function parseIdentity(logText: string): Identity {
	const emails = [...logText.matchAll(AUTHENTICATED)].map((match) => match[1].replace(/[.,;]+$/, ""));
	return {
		fileStorage: /Using file-based token storage/.test(logText),
		email: emails.at(-1),
		signedOut: /Silent sign-in failed|You are not logged into Antigravity|Authentication required/.test(logText) && emails.length === 0,
	};
}

export async function readIdentity(logFile: string): Promise<Identity> {
	try {
		return parseIdentity(await readFile(logFile, "utf8"));
	} catch {
		return { fileStorage: false, signedOut: false };
	}
}

/** Poll agy's log until it states which account it serves (or gives up). agy resolves its login lazily: on 1.5.14 the
 *  token-store and "authenticated as" lines are written while the first `session/new` runs, so after that call the
 *  answer is normally already there. */
export async function waitForIdentity(logFile: string, timeoutMs: number, signal?: AbortSignal): Promise<Identity> {
	const deadline = Date.now() + timeoutMs;
	let last: Identity = { fileStorage: false, signedOut: false };
	while (Date.now() < deadline && !signal?.aborted) {
		last = await readIdentity(logFile);
		if (last.email || last.signedOut) return last;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return last;
}

// ---- login -------------------------------------------------------------------------------------------------------

export interface LoginProgress {
	/** A URL agy printed for a manual sign-in (shown when the browser could not open). */
	url?: string;
	line?: string;
}

/** agy >= 1.5.14 with file token storage does not catch the OAuth redirect itself: it prints the sign-in link and
 *  waits on stdin for the authorization code (or the full URL of the page the browser lands on). */
const CODE_PROMPT = /paste the authorization code/i;

/** Asked once agy waits for the authorization code. Resolve with the code / landing URL, or undefined to cancel. */
export type RequestLoginCode = (url: string | undefined, signal: AbortSignal) => Promise<string | undefined>;

export interface LoginResult {
	ok: boolean;
	email?: string;
	message: string;
}

export interface LoginHandle {
	result: Promise<LoginResult>;
	cancel(): void;
}

/** Run `agy acp --login` for one extra account. agy opens the system browser itself; the bridge only waits, reads the
 *  log for the resulting email and never touches the token. */
export function startLogin(options: {
	command: string;
	home: string;
	id: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	onProgress?: (progress: LoginProgress) => void;
	/** Supplies the authorization code when agy asks for it. Without it agy's stdin is closed (sign-in fails). */
	requestCode?: RequestLoginCode;
	/** Test seam: arguments placed before agy's own (e.g. a fake script run by node). */
	prefixArgs?: readonly string[];
}): LoginHandle {
	const paths = accountPaths(options.home, options.id);
	let child: ChildProcess | undefined;
	let cancelled = false;
	let stopping: Promise<void> | undefined;
	const stopChild = (target: ChildProcess | undefined): void => {
		if (!target || stopping) return;
		stopping = terminateProcessTree(target, { posixGroup: true });
	};
	const result = (async (): Promise<LoginResult> => {
		await mkdir(paths.geminiDir, { recursive: true });
		await rm(paths.loginLog, { force: true });
		if (cancelled) return { ok: false, message: "sign-in cancelled" };
		const args = [...(options.prefixArgs ?? []), "acp", "--login", "--gemini-dir", paths.geminiDir, "--log-file", paths.loginLog];
		child = trackSpawnedIdentity(
			spawn(options.command, args, {
				cwd: paths.root,
				env: { ...withoutApiKeys(options.env ?? process.env), ...FILE_STORAGE_ENV },
				stdio: ["pipe", "pipe", "pipe"],
				// POSIX: own process group, so cancelling the sign-in also reaches agy's helpers (see terminateProcessTree).
				detached: process.platform !== "win32",
				windowsHide: true,
			}),
			options.command,
		);
		const stdin = child.stdin;
		stdin?.on("error", () => undefined); // agy may exit before the code is written (EPIPE)
		if (!options.requestCode) stdin?.end();
		const asking = new AbortController();
		let loginUrl: string | undefined;
		let prompted = false;
		let transcript = "";
		const askForCode = async (): Promise<void> => {
			if (!options.requestCode || !stdin) return;
			let code: string | undefined;
			try {
				code = await options.requestCode(loginUrl, asking.signal);
			} catch {
				code = undefined;
			}
			if (asking.signal.aborted) return;
			const value = code?.trim();
			if (!value) {
				cancelled = true;
				stopChild(child);
				return;
			}
			stdin.end(`${value}\n`);
		};
		const onText = (chunk: Buffer | string): void => {
			const text = String(chunk).replace(/\x1b\[[0-9;]*m/g, "");
			for (const line of text.split(/\r?\n/)) {
				const clean = line.trim();
				if (!clean) continue;
				const url = /https:\/\/\S+/.exec(clean)?.[0];
				if (url && !loginUrl) loginUrl = url;
				options.onProgress?.(url ? { url, line: clean } : { line: clean });
			}
			// The prompt has no trailing newline and may arrive split across chunks.
			transcript = (transcript + text).slice(-4096);
			if (!prompted && CODE_PROMPT.test(transcript)) {
				prompted = true;
				void askForCode();
			}
		};
		child.stdout?.on("data", onText);
		child.stderr?.on("data", onText);
		const timeoutMs = options.timeoutMs ?? 5 * 60_000;
		const running = child;
		let timedOut = false;
		const exit = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
			// On timeout the process is killed and the promise still resolves on its "exit", so the caller may delete
			// the folder as soon as the result is in.
			const timer = setTimeout(() => {
				timedOut = true;
				stopChild(running);
			}, timeoutMs);
			timer.unref();
			running.once("error", (error) => {
				clearTimeout(timer);
				resolve({ code: null, error });
			});
			running.once("exit", (code) => {
				clearTimeout(timer);
				resolve({ code });
			});
		});
		if (stopping) await stopping;
		asking.abort(); // dismiss a still-open code dialog when agy has already exited
		const identity = await readIdentity(paths.loginLog);
		if (cancelled) return { ok: false, message: "sign-in cancelled" };
		if (exit.error) return { ok: false, message: `could not start agy: ${exit.error.message}` };
		if (timedOut) {
			const limit = timeoutMs >= 60_000 ? `${Math.round(timeoutMs / 60_000)} min` : `${Math.round(timeoutMs / 1000)} s`;
			return { ok: false, message: `sign-in did not finish within ${limit}` };
		}
		if (!identity.fileStorage) {
			return { ok: false, message: "agy did not switch to per-account token storage; the account was not isolated (see ARCHITECTURE.md, \"Upgrading agy baselines\")" };
		}
		if (!identity.email) {
			const reason = /(?:Error|couldn't log in):?\s*(.+)$/im.exec(transcript)?.[1]?.trim();
			return { ok: false, message: `sign-in did not complete (agy exit code ${exit.code ?? "?"}${reason ? `: ${reason}` : ""})` };
		}
		return { ok: true, email: identity.email, message: `signed in as ${maskEmail(identity.email)}` };
	})();
	return {
		result,
		cancel() {
			cancelled = true;
			stopChild(child);
		},
	};
}
