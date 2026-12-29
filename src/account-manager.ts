// Owns one AgyRuntime per Antigravity account and keeps pi's provider list in step with the account registry.
//
// The default account (provider `agy`) always exists and behaves exactly as before this feature. Each enabled extra
// account gets its own runtime, `agy acp` process and pi provider `agy-<alias ?? id>`. Adding, renaming, enabling,
// disabling or removing an account registers/unregisters its provider immediately (pi applies these without /reload).

import { resolveAgyCommand } from "./acp/command.ts";
import {
	accountPaths,
	apiKeyPathsFor,
	authModeFor,
	DEFAULT_ACCOUNT,
	hasSavedLogin,
	maskApiKey,
	writeApiKey,
	labelFor,
	maskEmail,
	mergeEnvAccounts,
	nameConflict,
	providerIdFor,
	readRegistry,
	removeAccountFolder,
	startLogin,
	writeRegistry,
	type AccountRecord,
	type AuthMode,
	type LoginHandle,
	type LoginProgress,
	type LoginResult,
	type RequestLoginCode,
} from "./accounts.ts";
import { clearCachedDiscovery } from "./discovery-cache.ts";
import { describeError, normalizeAgyError, type AgyErrorKind } from "./errors.ts";
import { describeModels } from "./model-catalog.ts";
import { createAgyProvider } from "./provider.ts";
import { AgyRuntime, type RuntimeOptions } from "./runtime.ts";

type Provider = ReturnType<typeof createAgyProvider>;

/** `session/new` reports the subscription as `_meta.antigravity.tier.name` ("Google AI Pro"); absent on older agy. */
function tierName(meta: Record<string, unknown> | undefined): string | undefined {
	const antigravity = meta?.antigravity;
	if (!antigravity || typeof antigravity !== "object") return undefined;
	const tier = (antigravity as Record<string, unknown>).tier;
	if (!tier || typeof tier !== "object") return undefined;
	const name = (tier as Record<string, unknown>).name;
	return typeof name === "string" ? name : undefined;
}

/** The slice of pi's ExtensionAPI the manager needs (tests pass a recorder). */
export interface ProviderHost {
	registerProvider(provider: Provider): void;
	unregisterProvider(name: string): void;
}

export interface AccountView {
	account: AccountRecord;
	provider: string;
	label: string;
	isDefault: boolean;
	registered: boolean;
	/** A saved login exists in the account folder (extra accounts) — the token itself is never read. */
	savedLogin: boolean;
	running: boolean;
	pid?: number;
	sessions: { idle: number; busy: number };
	/** Models from the last discovery of this account's own process, if any. */
	models?: string[];
	tier?: string;
	/** Result of the identity guard at the last start (extra accounts). */
	identity?: { ok: boolean; email?: string; message?: string; at: number };
	agyVersion?: string;
	/** How the account signs in. */
	auth: AuthMode;
	/** API-key accounts: a masked preview of the stored key. */
	apiKey?: { masked: string };
	/** The account's agy Google login exists (default: agy's own; extra: its token file), whatever mode is active. */
	hasGoogleLogin: boolean;
}

export interface ManagerOptions {
	host: ProviderHost;
	/** Base runtime options (env, test seams); each account gets a copy with its `account`. */
	runtime?: Omit<RuntimeOptions, "account">;
	/** Pass a pre-built default runtime (keeps the existing extension entry and tests intact). */
	defaultRuntime?: AgyRuntime;
	/** Test seam: arguments placed before `acp --login` (a fake agy script run by node). */
	loginPrefixArgs?: readonly string[];
}

export class AccountManager {
	readonly default: AgyRuntime;
	readonly #host: ProviderHost;
	readonly #options: ManagerOptions;
	/** Extra-account runtimes by account id. */
	readonly #runtimes = new Map<string, AgyRuntime>();
	/** Provider id currently registered for each account id. */
	readonly #registered = new Map<string, string>();
	#accounts: AccountRecord[] = [];
	#warnings: string[] = [];
	#loaded: Promise<void> | undefined;
	/** A load was requested while one was running: run one more pass after it, so a write that raced an in-flight
	 *  read is always picked up. */
	#reloadAgain = false;
	#logins = new Map<string, LoginHandle>();
	onNotice: ((message: string, level: "info" | "warning" | "error") => void) | undefined;
	/** Called after a mutation that changes which providers exist or how an account signs in. The menu and the commands
	 *  call the same functions below, so this one hook keeps the extension's quota sources and status chip in step with
	 *  the account, whichever path made the change. */
	onAccountsChanged: (() => void) | undefined;

	constructor(options: ManagerOptions) {
		this.#options = options;
		this.#host = options.host;
		this.default = options.defaultRuntime ?? new AgyRuntime(options.runtime);
	}

	get home(): string {
		return this.default.config.home;
	}

	get warnings(): readonly string[] {
		return this.#warnings;
	}

	/** Register the default provider synchronously (pi queues it during load); extra accounts follow from disk. */
	registerDefault(): void {
		this.#host.registerProvider(createAgyProvider(this.default));
		this.#registered.set(DEFAULT_ACCOUNT, "agy");
	}

	/** Read the registry and register every enabled extra account. Idempotent; safe to call again after edits. */
	load(): Promise<void> {
		if (this.#loaded) {
			this.#reloadAgain = true;
			return this.#loaded;
		}
		const run = async (): Promise<void> => {
			do {
				this.#reloadAgain = false;
				await this.#reload();
			} while (this.#reloadAgain);
		};
		this.#loaded = run().finally(() => {
			this.#loaded = undefined;
		});
		return this.#loaded;
	}

	async #reload(): Promise<void> {
		// The sign-in method follows the stored key: a key set in the menu means API key, none means the account's own
		// Google login through agy (the environment's GEMINI_API_KEY is never used).
		const defaultAuth = await authModeFor(this.home, DEFAULT_ACCOUNT);
		if (defaultAuth !== this.default.authMode) {
			this.default.setDefaultAuth(defaultAuth);
			// pi replaces a provider registered again under the same id: the name and subscription flag follow the method.
			if (this.#registered.has(DEFAULT_ACCOUNT)) this.#host.registerProvider(createAgyProvider(this.default));
		}
		const registry = await readRegistry(this.home);
		const { accounts, warnings } = mergeEnvAccounts(registry, this.#options.runtime?.env ?? process.env);
		for (const account of accounts) {
			if ((await authModeFor(this.home, account.id)) === "api-key") account.auth = "api-key";
			else delete account.auth;
		}
		this.#accounts = accounts;
		this.#warnings = warnings;
		for (const warning of warnings) this.default.trace(`accounts: ${warning}`);
		const wanted = new Set(accounts.filter((account) => account.enabled).map((account) => account.id));
		for (const id of [...this.#runtimes.keys()]) if (!wanted.has(id)) await this.#drop(id);
		for (const account of accounts) if (account.enabled) this.#ensure(account);
	}

	#ensure(account: AccountRecord): void {
		let runtime = this.#runtimes.get(account.id);
		const provider = providerIdFor(account);
		if (!runtime) {
			runtime = new AgyRuntime({ ...this.#options.runtime, account });
			runtime.onNotice = (message, level) => this.onNotice?.(message, level);
			this.#runtimes.set(account.id, runtime);
		} else {
			runtime.updateAccount(account);
		}
		// pi replaces a provider registered again under the same id (display name, email). A renamed provider (alias
		// change) is unregistered under its old id first so its models disappear from /model.
		const current = this.#registered.get(account.id);
		if (current && current !== provider) this.#host.unregisterProvider(current);
		this.#host.registerProvider(createAgyProvider(runtime));
		this.#registered.set(account.id, provider);
	}

	async #drop(id: string): Promise<void> {
		const provider = this.#registered.get(id);
		if (provider) this.#host.unregisterProvider(provider);
		this.#registered.delete(id);
		const runtime = this.#runtimes.get(id);
		this.#runtimes.delete(id);
		if (runtime) await runtime.dispose();
	}

	runtimeFor(id: string): AgyRuntime | undefined {
		return id === DEFAULT_ACCOUNT ? this.default : this.#runtimes.get(id);
	}

	/** Resolve a user-typed name (id, alias or provider id) to an account id. */
	resolve(name: string | undefined): string | undefined {
		const value = (name ?? "").trim().toLowerCase();
		if (!value || value === DEFAULT_ACCOUNT || value === "agy") return value ? DEFAULT_ACCOUNT : undefined;
		const stripped = value.startsWith("agy-") ? value.slice(4) : value;
		return this.#accounts.find((account) => account.id === stripped || account.alias === stripped || account.id === value)?.id;
	}

	get accounts(): readonly AccountRecord[] {
		return this.#accounts;
	}

	/** Every account, default first, with what is known without starting a process. */
	async views(): Promise<AccountView[]> {
		const defaultAccount: AccountRecord = { id: DEFAULT_ACCOUNT, enabled: true, createdAt: 0 };
		const all = [defaultAccount, ...this.#accounts];
		return Promise.all(
			all.map(async (account): Promise<AccountView> => {
				const isDefault = account.id === DEFAULT_ACCOUNT;
				const runtime = this.runtimeFor(account.id);
				const status = runtime?.pool.status();
				const discovery = runtime?.pool.cachedDiscovery;
				const models = discovery ? describeModels(discovery).map((descriptor) => descriptor.id) : undefined;
				const identity = runtime?.identity;
				const auth: AuthMode = isDefault ? this.default.authMode : (account.auth ?? "google");
				const key = auth === "api-key" ? await runtime?.resolveApiKey() : undefined;
				const hasGoogleLogin = isDefault || (await hasSavedLogin(this.home, account.id));
				return {
					auth,
					hasGoogleLogin,
					...(key ? { apiKey: { masked: maskApiKey(key) } } : {}),
					account,
					provider: providerIdFor(account),
					label: labelFor(account),
					isDefault,
					registered: this.#registered.has(account.id),
					// Google: the default account uses agy's own login; an extra one needs its token file. API key: a key exists.
					savedLogin: auth === "api-key" ? key !== undefined : hasGoogleLogin,
					running: status?.alive === true,
					...(status?.pid !== undefined && status.alive ? { pid: status.pid } : {}),
					sessions: { idle: status?.idle ?? 0, busy: status?.busy ?? 0 },
					...(models ? { models } : {}),
					...(tierName(discovery?.meta) ? { tier: tierName(discovery?.meta) } : {}),
					...(identity
						? { identity: { ok: identity.ok, email: identity.identity.email, message: identity.message, at: identity.at } }
						: {}),
					...(runtime?.report?.agyVersion ? { agyVersion: runtime.report.agyVersion } : {}),
				};
			}),
		);
	}

	// ---- mutations (shared by commands and the menu) -------------------------------------------------------------

	async #save(next: AccountRecord[]): Promise<void> {
		await writeRegistry(this.home, next);
		await this.load();
		this.onAccountsChanged?.();
	}

	#find(id: string): AccountRecord {
		const account = this.#accounts.find((entry) => entry.id === id);
		if (!account) throw new Error(`no account "${id}"`);
		return account;
	}

	/** Create a new (not yet signed in) account. Returns its id. */
	async add(id: string, alias?: string): Promise<AccountRecord> {
		await this.load();
		const clean = id.trim().toLowerCase();
		const problem = nameConflict(this.#accounts, clean, "id");
		if (problem) throw new Error(problem);
		if (alias) {
			const aliasProblem = nameConflict(this.#accounts, alias, "alias");
			if (aliasProblem) throw new Error(aliasProblem);
			if (alias === clean) alias = undefined;
		}
		const account: AccountRecord = { id: clean, ...(alias ? { alias } : {}), enabled: true, createdAt: Date.now() };
		await this.#save([...this.#accounts, account]);
		return account;
	}

	/** Set (or clear with an empty value) an account's alias; the provider is renamed to `agy-<alias>`. */
	async setAlias(id: string, alias: string | undefined): Promise<AccountRecord> {
		await this.load();
		const account = this.#find(id);
		const value = alias?.trim().toLowerCase() || undefined;
		if (value && value !== account.id) {
			const problem = nameConflict(this.#accounts, value, "alias", account.id);
			if (problem) throw new Error(problem);
		}
		const next = { ...account };
		if (value && value !== account.id) next.alias = value;
		else delete next.alias;
		await this.#save(this.#accounts.map((entry) => (entry.id === id ? next : entry)));
		return next;
	}

	async setEnabled(id: string, enabled: boolean): Promise<void> {
		await this.load();
		const account = this.#find(id);
		if (account.fromEnv && !enabled) throw new Error(`account "${id}" comes from PI_AGY_ACCOUNTS; remove it there to disable it`);
		await this.#save(this.#accounts.map((entry) => (entry.id === id ? { ...entry, enabled } : entry)));
	}

	/** Forget the account; with `deleteLogin` also delete its folder (saved login, agy data). */
	async remove(id: string, deleteLogin: boolean): Promise<void> {
		await this.load();
		const account = this.#find(id);
		if (account.fromEnv) throw new Error(`account "${id}" comes from PI_AGY_ACCOUNTS; remove it there`);
		const login = this.#logins.get(id);
		if (login) {
			login.cancel();
			await login.result.catch(() => undefined); // the agy login process must be gone before its folder is deleted
		}
		await this.#save(this.#accounts.filter((entry) => entry.id !== id));
		if (deleteLogin) await removeAccountFolder(this.home, id);
	}

	/** Store an account's Gemini API key (the account then signs in with it), or with an empty value remove it (the
	 *  account goes back to its own Google login through agy, whose folder was never touched). Never logged. */
	async setApiKey(id: string, value: string | undefined): Promise<void> {
		await this.load();
		if (id !== DEFAULT_ACCOUNT) this.#find(id);
		const runtime = this.runtimeFor(id);
		const before = runtime?.authMode;
		await writeApiKey(apiKeyPathsFor(this.home, id).apiKeyFile, value?.trim() || undefined);
		await this.load(); // re-derives the method; a changed method rebuilds the pool and re-registers the provider
		// A sign-in mode switch or a replaced key invalidates this account's last-good discovery. The persisted entry is
		// also rejected by its own authMode/command key, so a failed delete can never leak across modes.
		await clearCachedDiscovery(this.home, id).catch((error: unknown) => this.default.trace(`discovery cache clear failed: ${describeError(error)}`));
		const after = this.runtimeFor(id);
		// A changed method retired the old process; let it exit before the next start reuses the account's log file.
		if (after && before !== after.authMode) await after.settleRetired();
		await after?.clearUnusable();
		if (after && before === after.authMode) await after.apiKeyChanged(); // same method, new key: restart its process
		this.onAccountsChanged?.();
	}

	/** Set the expected email by hand (normally recorded by sign-in). Empty clears it. */
	async setEmail(id: string, email: string | undefined): Promise<void> {
		await this.load();
		const account = this.#find(id);
		const value = email?.trim() || undefined;
		if (value && !/^[^@\s]+@[^@\s]+$/.test(value)) throw new Error(`"${value}" is not an email address`);
		const next = { ...account };
		if (value) next.email = value;
		else delete next.email;
		await this.#save(this.#accounts.map((entry) => (entry.id === id ? next : entry)));
		// A corrected expectation must not stay hidden behind the hint the old mismatch recorded.
		if (value !== account.email) await this.#runtimes.get(id)?.clearUnusable();
	}

	loginRunning(id: string): boolean {
		return this.#logins.has(id);
	}

	/** Sign an extra account in through `agy acp --login` (browser). On success the email is recorded as the
	 *  account's expected identity and its provider is refreshed. */
	async login(id: string, onProgress?: (progress: LoginProgress) => void, requestCode?: RequestLoginCode): Promise<LoginResult> {
		await this.load();
		if (id === DEFAULT_ACCOUNT) {
			return { ok: false, message: "the default account uses agy's own login: run `agy` in a terminal and sign in there" };
		}
		const account = this.#find(id);
		if (account.auth === "api-key") return { ok: false, message: `account "${id}" signs in with an API key; switch its sign-in method to Google first` };
		if (this.#logins.has(id)) return { ok: false, message: `a sign-in for "${id}" is already running` };
		const command = await resolveAgyCommand(this.default.config.command, this.#options.runtime?.env ?? process.env);
		// The process of this account must not run with the old login while the folder changes.
		await this.#runtimes.get(id)?.pool.reset();
		const handle = startLogin({
			command,
			home: this.home,
			id,
			env: this.#options.runtime?.pool?.env ?? process.env,
			onProgress,
			...(requestCode ? { requestCode } : {}),
			...(this.#options.loginPrefixArgs ? { prefixArgs: this.#options.loginPrefixArgs } : {}),
		});
		this.#logins.set(id, handle);
		try {
			const result = await handle.result;
			if (!result.ok || !result.email) return result;
			const previous = account.email;
			await this.#save(this.#accounts.map((entry) => (entry.id === id ? { ...entry, email: result.email } : entry)));
			const runtime = this.#runtimes.get(id);
			await runtime?.clearUnusable();
			runtime?.pool.resetDiscovery();
			await clearCachedDiscovery(this.home, id).catch((error: unknown) => this.default.trace(`discovery cache clear failed: ${describeError(error)}`));
			const changed = previous && previous.toLowerCase() !== result.email.toLowerCase();
			return {
				...result,
				message: changed ? `${result.message} (was ${maskEmail(previous)}; expected account updated)` : result.message,
			};
		} finally {
			this.#logins.delete(id);
		}
	}

	cancelLogin(id: string): void {
		this.#logins.get(id)?.cancel();
	}

	/** Stop an account's process and forget its pooled sessions (next use starts fresh). */
	async reset(id: string): Promise<void> {
		const runtime = this.runtimeFor(id);
		if (!runtime) throw new Error(`account "${id}" is not active`);
		await runtime.pool.reset();
		runtime.pool.resetDiscovery();
	}

	async resetAll(): Promise<void> {
		await Promise.allSettled([this.default, ...this.#runtimes.values()].map(async (runtime) => {
			await runtime.pool.reset();
			runtime.pool.resetDiscovery();
		}));
	}

	/** Start the account's process and list its models (one handshake, no prompt, no quota). */
	async check(id: string): Promise<{ ok: boolean; message: string; models?: string[]; kind?: AgyErrorKind }> {
		const runtime = this.runtimeFor(id);
		if (!runtime) return { ok: false, message: `account "${id}" is not active (disabled?)` };
		try {
			const discovery = await runtime.pool.discover(true);
			const descriptors = describeModels(discovery);
			const models = descriptors.map((descriptor) => descriptor.id);
			const email = runtime.identity?.identity.email;
			const how = runtime.authMode === "api-key" ? " with the Gemini API key" : email ? ` as ${maskEmail(email)}` : "";
			return { ok: true, message: `${labelFor(runtime.account ?? { id: DEFAULT_ACCOUNT })}: ok${how}, ${models.length} models`, models };
		} catch (error) {
			return { ok: false, message: describeError(error), kind: normalizeAgyError(error).kind };
		}
	}

	folderOf(id: string): string {
		return id === DEFAULT_ACCOUNT ? this.home : accountPaths(this.home, id).root;
	}

	allRuntimes(): AgyRuntime[] {
		return [this.default, ...this.#runtimes.values()];
	}

	set notice(fn: ((message: string, level: "info" | "warning") => void) | undefined) {
		for (const runtime of this.allRuntimes()) runtime.onNotice = fn;
	}

	async recycle(): Promise<void> {
		for (const handle of this.#logins.values()) handle.cancel();
		await Promise.allSettled(this.allRuntimes().map((runtime) => runtime.recycle()));
	}

	async dispose(): Promise<void> {
		for (const handle of this.#logins.values()) handle.cancel();
		await Promise.allSettled(this.allRuntimes().map((runtime) => runtime.dispose()));
	}
}
