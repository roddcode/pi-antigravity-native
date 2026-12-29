import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { AccountManager } from "./account-manager.ts";
import { quotaOptionsFor } from "./account-usage.ts";
import { DEFAULT_ACCOUNT, maskEmail, providerIdFor } from "./accounts.ts";
import type { UsageSourceHealth } from "./doctor.ts";
import { describeError } from "./errors.ts";
import { isGentleShellHost, lazyStreamAgy, savedDefaultModel } from "./extension-runtime.ts";
import {
	createGentleUsageSource,
	fetchQuota,
	formatQuotaReport,
	formatQuotaStatus,
	GENTLE_USAGE_SOURCE_EVENT,
	GENTLE_USAGE_SOURCE_SCHEMA,
	getCachedQuota,
	QuotaAlertTracker,
	quotaUnavailableReason,
	sameQuotaIdentity,
	toGentleUsage,
	type QuotaReport,
} from "./quota.ts";
import { preferredStartupModel, recoverStartupModel } from "./model-recovery.ts";
import { pruneIfDue } from "./prune.ts";
import { AgyRuntime } from "./runtime.ts";
import { OptionalToolController, readToolEnabled, writeToolEnabled, type OptionalToolSpec } from "./optional-tool.ts";
import type { SetupDeps } from "./setup.ts";
import type { Notify } from "./ui/menu.ts";

const SEARCH_SETTING_FILE = "search.json";
const IMAGE_SETTING_FILE = "image.json";

const COMMANDS: readonly AutocompleteItem[] = [
	{ value: "menu", label: "menu", description: "Open the accounts & settings overlay" },
	{ value: "setup", label: "setup", description: "Guided first run for the default account: agy, sign-in, models, quota (no model turn)" },
	{ value: "search", label: "search [on|off]", description: "Optional google_search tool (off by default; each search spends Antigravity quota)" },
	{ value: "images", label: "images [on|off]", description: "Optional generate_image tool (off by default; each image spends Antigravity quota)" },
	{ value: "status", label: "status", description: "One line per account: process, sessions, sign-in state" },
	{ value: "accounts", label: "accounts", description: "List accounts, providers and recorded emails" },
	{ value: "add", label: "add <id> [alias]", description: "Add an Antigravity account and sign it in" },
	{ value: "login", label: "login <id>", description: "Sign an extra account in (or switch its Google account)" },
	{ value: "apikey", label: "apikey <id>", description: "Set an account's Gemini API key (used instead of its Google login), or clear it" },
	{ value: "use-agy-login", label: "use-agy-login <id>", description: "Remove an account's API key and go back to its agy Google login" },
	{ value: "alias", label: "alias <id> [alias]", description: "Set or clear an account's alias (provider agy-<alias>)" },
	{ value: "email", label: "email <id> [email]", description: "Set or clear the expected Google account by hand" },
	{ value: "enable", label: "enable <id>", description: "Register a disabled account's provider again" },
	{ value: "disable", label: "disable <id>", description: "Hide an account's models and stop its process" },
	{ value: "remove", label: "remove <id>", description: "Forget an account (asks before deleting its saved login)" },
	{ value: "check", label: "check [id]", description: "Start an account once and list its models (no quota)" },
	{ value: "models", label: "models [id]", description: "List the models an account offers" },
	{ value: "reset", label: "reset [id|all]", description: "Stop agy process(es) and forget pooled sessions" },
	{ value: "doctor", label: "doctor [id]", description: "Sanitized handshake, host, compatibility and model report" },
	{ value: "quota", label: "quota [id|all]", description: "Show live subscription quota for an account or every enabled account (5h and weekly limits, 0 model tokens)" },
	{ value: "help", label: "help", description: "Show the command list" },
];

const USAGE = `Usage: /agy-native [${COMMANDS.map((command) => command.label).join(" | ")}]`;
const QUOTA_STATUS_KEY = "agy-quota";

type ModelRef = { provider?: string; id?: string } | undefined;

function resolveAccountForModel(
	manager: AccountManager,
	model: ModelRef,
): { accountId: string; runtime: AgyRuntime; prefix: string } | undefined {
	const provider = model?.provider;
	if (!provider || (provider !== "agy" && !provider.startsWith("agy-"))) return undefined;
	const accountId = manager.resolve(provider);
	if (!accountId) return undefined;
	const runtime = manager.runtimeFor(accountId);
	if (!runtime) return undefined;
	// An API-key account has no subscription quota: no chip and no reader.
	if (quotaUnavailableReason(quotaOptionsFor(runtime))) return undefined;
	const prefix = accountId === DEFAULT_ACCOUNT ? "agy" : `agy(${runtime.account?.alias ?? accountId})`;
	return { accountId, runtime, prefix };
}

export default async function agyBridgeExtension(pi: ExtensionAPI): Promise<void> {
	// Subagent child sessions share the parent's process-wide ModelRuntime and already inherit its `agy*` providers.
	// Registering again in a child would overwrite the parent's provider with a child-owned runtime whose shutdown
	// then resets and kills the parent's active `agy acp` process mid-turn.
	if (process.env.PI_SUBAGENT_CHILD === "1") return;

	// Nothing is started here: each account's `agy acp` process is created on first use, so loading this extension
	// costs no processes. Register default provider, command and handlers synchronously, then await disk load so
	// extra accounts (`agy-<alias>`) and default API-key mode are ready before pi flushes providers or lists models.
	const runtime = new AgyRuntime();
	const manager = new AccountManager({ host: pi, defaultRuntime: runtime });
	manager.registerDefault();

	// The optional tools load only when their tiny setting file says on or `/agy-native search|images` runs.
	let searchModule: typeof import("./search.ts") | undefined;
	let searchSpec: OptionalToolSpec | undefined;
	let imagesModule: typeof import("./image.ts") | undefined;
	let imagesSpec: OptionalToolSpec | undefined;
	const ensureSearchLoaded = async (): Promise<void> => {
		searchModule ??= await import("./search.ts");
		searchSpec ??= searchModule.searchToolSpec(runtime);
	};
	const ensureImagesLoaded = async (): Promise<void> => {
		imagesModule ??= await import("./image.ts");
		imagesSpec ??= imagesModule.imageToolSpec(runtime);
	};
	const lazySpec = (
		name: string,
		file: string,
		command: string,
		loaded: () => OptionalToolSpec | undefined,
	): OptionalToolSpec => ({
		name,
		file,
		command,
		get parameters() {
			const spec = loaded();
			if (!spec) throw new Error(`${name} was not loaded before use`);
			return spec.parameters;
		},
		create(assertEnabled) {
			const spec = loaded();
			if (!spec) throw new Error(`${name} was not loaded before use`);
			return spec.create(assertEnabled);
		},
	});
	const search = new OptionalToolController(
		pi,
		() => runtime.config.home,
		lazySpec("google_search", SEARCH_SETTING_FILE, "search", () => searchSpec),
	);
	const images = new OptionalToolController(
		pi,
		() => runtime.config.home,
		lazySpec("generate_image", IMAGE_SETTING_FILE, "images", () => imagesSpec),
	);

	let notify: Notify = (message) => runtime.trace(`notice: ${message}`);
	const quotaAlerts = new QuotaAlertTracker();
	const isGentle = isGentleShellHost();
	let statusSeq = 0;
	let activeUi: ExtensionContext["ui"] | undefined;
	let activeModel: ModelRef;

	/** The descriptor this extension instance last emitted for each provider. Gentle Shell keeps a source it received and
	 *  the host contract has no withdrawal, so every descriptor re-checks at fetch time that it is still current. */
	const activeSources = new Map<string, number>();
	let sourceToken = 0;
	/** Set once the persisted sign-in mode has been read. Nothing is emitted before that: a descriptor built from the
	 *  default Google mode would advertise quota for an API-key account. */
	let hydrated = false;

	const usageSourceFor = (provider: string, targetRuntime: AgyRuntime) => {
		const opts = quotaOptionsFor(targetRuntime);
		if (quotaUnavailableReason(opts)) return undefined;
		const token = ++sourceToken;
		activeSources.set(provider, token);
		return createGentleUsageSource({
			provider,
			// Identity is re-derived at fetch time from live state, never from the snapshot taken here: the sign-in mode
			// can change after this descriptor was emitted, and a query can still be running when it does.
			loadReport: async () => {
				if (activeSources.get(provider) !== token) throw new Error(`the quota source for ${provider} was superseded`);
				const live = quotaOptionsFor(targetRuntime);
				if (!sameQuotaIdentity(opts, live)) throw new Error(`the quota identity of ${provider} changed`);
				const report = await fetchQuota(live);
				if (activeSources.get(provider) !== token || !sameQuotaIdentity(opts, quotaOptionsFor(targetRuntime))) {
					throw new Error(`the quota identity of ${provider} changed while the query ran`);
				}
				return report;
			},
			getActiveModelId: () => (activeModel?.provider === provider ? activeModel.id : undefined),
		});
	};

	/** Emit the quota source of every addressable account, and retire the rest. Callers run it from hydrated state
	 *  (after `manager.load()`): a descriptor built before the persisted sign-in mode is read would advertise quota
	 *  for an identity that does not hold it. */
	const registerGentleUsageSources = (onlyProvider?: string): void => {
		if (!hydrated || typeof pi.events?.emit !== "function") return;
		const scoped = onlyProvider !== undefined;
		const seen = new Set<string>();
		const emitFor = (provider: string, targetRuntime: AgyRuntime): void => {
			if (scoped && provider !== onlyProvider) return;
			seen.add(provider);
			const source = usageSourceFor(provider, targetRuntime);
			if (!source) {
				// Unaddressable now (API key, disabled, removed): the descriptor this provider had must stop answering.
				activeSources.delete(provider);
				return;
			}
			pi.events.emit(GENTLE_USAGE_SOURCE_EVENT, source);
		};
		emitFor("agy", runtime);
		for (const account of manager.accounts) {
			if (!account.enabled) continue;
			const accRuntime = manager.runtimeFor(account.id);
			if (accRuntime) emitFor(providerIdFor(account), accRuntime);
		}
		// A full pass retires providers this extension no longer serves; a scoped one leaves the others alone.
		if (!scoped) for (const provider of [...activeSources.keys()]) if (!seen.has(provider)) activeSources.delete(provider);
	};

	const refreshQuotaStatus = (
		ctx: Pick<ExtensionContext, "ui">,
		model: ModelRef,
		allowFetch = true,
		forceRefresh = false,
	): void => {
		activeModel = model;
		const seq = ++statusSeq;
		const target = resolveAccountForModel(manager, model);
		if (!target) {
			try {
				ctx.ui?.setStatus?.(QUOTA_STATUS_KEY, undefined);
			} catch {
				/* Status bar is cosmetic. */
			}
			return;
		}
		const quotaOpts = quotaOptionsFor(target.runtime);
		const apply = (report: QuotaReport): void => {
			if (seq !== statusSeq) return;
			// The identity can change while the query runs: a Google answer must not paint an API-key account.
			const liveRuntime = manager.runtimeFor(target.accountId);
			if (!liveRuntime || !sameQuotaIdentity(quotaOpts, quotaOptionsFor(liveRuntime))) return;
			const snapshot = formatQuotaStatus(report, model?.id, target.prefix);
			if (!snapshot) return;
			if (!isGentle) {
				try {
					ctx.ui?.setStatus?.(QUOTA_STATUS_KEY, snapshot.text);
				} catch {
					/* Status bar is cosmetic. */
				}
			}
			const warning = quotaAlerts.evaluate(target.accountId, snapshot);
			if (warning) {
				try {
					ctx.ui?.notify?.(warning, "warning");
				} catch {
					/* Notification is best-effort. */
				}
			}
		};
		const cached = forceRefresh ? undefined : getCachedQuota(quotaOpts);
		if (cached) {
			apply(cached);
			return;
		}
		if (!allowFetch) return;
		void fetchQuota(quotaOpts)
			.then(apply)
			.catch((error: unknown) => {
				target.runtime.trace(`quota status refresh failed: ${describeError(error)}`);
			});
	};

	/** Re-derive the chip after a sign-in change: the previous identity's chip is cleared at once and a refresh still in
	 *  flight is dropped instead of painted onto the new identity. Without a live UI nothing may apply at all. */
	const refreshActiveQuotaStatus = (): void => {
		if (!activeUi) {
			statusSeq++;
			return;
		}
		refreshQuotaStatus({ ui: activeUi }, activeModel);
	};

	// The menu and the commands share these mutations, so one hook keeps the sources current for either path.
	manager.onAccountsChanged = () => {
		registerGentleUsageSources();
		refreshActiveQuotaStatus();
	};

	pi.registerCommand("agy-native", {
		description: "pi-antigravity-native: accounts & settings menu, setup, status, quota, doctor (Antigravity via agy acp)",
		getArgumentCompletions: (prefix) => completions(manager, prefix),
		handler: async (args, ctx) => {
			const say: Notify = (message, level) => ctx.ui.notify(message, level);
			try {
				await handle(manager, (args ?? "").trim(), ctx, say, {
					onQuotaFetched: () => refreshQuotaStatus(ctx, ctx.model, false),
					onReset: (accountId) => quotaAlerts.reset(accountId),
					usageSourceHealth: () => ({ hydrated, activeSources: [...activeSources.keys()] }),
					search: toolSwitch(search, ensureSearchLoaded),
					images: toolSwitch(images, ensureImagesLoaded),
				});
			} catch (error) {
				say(`pi-antigravity-native: ${describeError(error)}`, "error");
			}
		},
	});

	let recovery: AbortController | undefined;
	/** Fill in the saved agy model when Pi opened this session without one (see model-recovery.ts). Never blocks startup. */
	const recoverModel = (ctx: ExtensionContext): void => {
		recovery?.abort();
		if (ctx.model && ctx.model.provider !== "unknown") return;
		const controller = new AbortController();
		recovery = controller;
		void (async () => {
			const wanted = preferredStartupModel(ctx.sessionManager.getBranch(), await savedDefaultModel(ctx.cwd));
			if (!wanted) return;
			const host = {
				current: () => ctx.model,
				find: (provider: string, id: string) => ctx.modelRegistry.find(provider, id),
				setModel: (model: Parameters<ExtensionAPI["setModel"]>[0]) => pi.setModel(model),
				setThinkingLevel: (level: Parameters<ExtensionAPI["setThinkingLevel"]>[0]) => pi.setThinkingLevel(level),
			};
			if (await recoverStartupModel(host, wanted, { signal: controller.signal })) {
				runtime.trace(`startup model restored: ${wanted.provider}/${wanted.id}`);
			}
		})().catch((error: unknown) => runtime.trace(`startup model recovery failed: ${describeError(error)}`));
	};

	let pruneScheduled = false;
	let pruneTimer: NodeJS.Timeout | undefined;
	pi.on("session_start", async (_event, ctx) => {
		activeUi = ctx.ui;
		notify = (message, level) => ctx.ui.notify(message, level);
		// Housekeeping off the start path: a minute later, at most every few hours across all pi processes.
		if (!pruneScheduled) {
			pruneScheduled = true;
			pruneTimer = setTimeout(() => {
				pruneTimer = undefined;
				void pruneIfDue(runtime.config.home, runtime.config.keepMs, runtime.trace);
			}, 60_000);
			pruneTimer.unref();
		}
		const toUi = (message: string, level: "info" | "warning" | "error") => notify(message, level);
		runtime.onNotice = toUi;
		manager.onNotice = toUi;
		await manager.load().catch((error: unknown) => runtime.trace(`accounts: load failed: ${describeError(error)}`));
		manager.notice = toUi;
		for (const warning of manager.warnings) notify(`pi-antigravity-native: ${warning}`, "warning");
		for (const [tool, prepare] of [
			[search, ensureSearchLoaded],
			[images, ensureImagesLoaded],
		] as const) {
			if (tool.enabled) {
				try {
					await prepare();
				} catch (error) {
					notify(`pi-antigravity-native: ${describeError(error)}`, "error");
					continue;
				}
			}
			tool.sync((message) => notify(`pi-antigravity-native: ${message}`, "error"));
		}
		registerGentleUsageSources();
		refreshQuotaStatus(ctx, ctx.model);
		recoverModel(ctx);
	});

	pi.on("model_select", (event, ctx) => {
		activeUi = ctx.ui;
		refreshQuotaStatus(ctx, event.model);
		const p = event.model?.provider;
		if (p === "agy" || p?.startsWith("agy-")) registerGentleUsageSources(p);
	});

	pi.on("agent_end", (_event, ctx) => {
		activeUi = ctx.ui;
		refreshQuotaStatus(ctx, ctx.model, true, true);
		const p = ctx.model?.provider;
		if (p === "agy" || p?.startsWith("agy-")) registerGentleUsageSources(p);
	});

	// Every shutdown reason replaces this extension runtime. Recycle rather than permanently disposing the pool:
	// a background caller (for example pi-advisor's retry) can finish against the outgoing ModelRuntime and must
	// not hit a terminal shutdown latch. Hooks stay detached; a late process is bounded by the normal idle reaper.
	pi.on("session_shutdown", async () => {
		recovery?.abort();
		statusSeq++;
		// This extension instance is being replaced: its descriptors must not spawn a query afterwards. The next
		// instance emits its own from hydrated state.
		activeSources.clear();
		try {
			activeUi?.setStatus?.(QUOTA_STATUS_KEY, undefined);
		} catch {
			/* Status bar is cosmetic. */
		}
		activeUi = undefined;
		activeModel = undefined;
		quotaAlerts.reset();
		if (pruneTimer) {
			clearTimeout(pruneTimer);
			pruneTimer = undefined;
		}
		runtime.onNotice = undefined;
		manager.onNotice = undefined;
		manager.notice = undefined;
		await manager.recycle();
	});

	await manager.load().catch((error: unknown) => runtime.trace(`accounts: load failed: ${describeError(error)}`));
	await search.load().catch((error: unknown) => runtime.trace(`search setting: load failed: ${describeError(error)}`));
	await images.load().catch((error: unknown) => runtime.trace(`image setting: load failed: ${describeError(error)}`));
	hydrated = true;
	registerGentleUsageSources();
}

function completions(manager: AccountManager, prefix: string): AutocompleteItem[] | null {
	const text = prefix.trimStart().toLowerCase();
	const parts = text.split(/\s+/);
	if (parts.length <= 1) {
		const matches = COMMANDS.filter((command) => command.value.startsWith(parts[0] ?? ""));
		return matches.length ? [...matches] : null;
	}
	const sub = parts[0];
	if (parts.length > 2) return null; // the account is the only argument that completes
	const tool = OPTIONAL_TOOLS[sub ?? ""];
	if (tool) {
		const typed = parts[1] ?? "";
		const options = [
			{ value: `${sub} on`, label: "on", description: `Expose ${tool.name}; ${tool.cost}` },
			{ value: `${sub} off`, label: "off", description: `Hide ${tool.name}` },
		].filter((entry) => entry.label.startsWith(typed));
		return options.length ? options : null;
	}
	if (!["login", "alias", "email", "enable", "disable", "remove", "check", "models", "reset", "doctor", "quota", "apikey", "use-agy-login"].includes(sub)) return null;
	const typed = parts[1] ?? "";
	const ids = [
		...(["check", "models", "reset", "doctor", "quota", "apikey", "use-agy-login"].includes(sub) ? [{ id: DEFAULT_ACCOUNT, note: "agy (default)" }] : []),
		...(sub === "reset" ? [{ id: "all", note: "every account" }] : []),
		...(sub === "quota" ? [{ id: "all", note: "default and every enabled account" }] : []),
		...manager.accounts.map((account) => ({
			id: account.id,
			alias: account.alias,
			note: `agy-${account.alias ?? account.id}${account.email ? ` · ${maskEmail(account.email)}` : ""}`,
		})),
	].filter((entry) => entry.id.startsWith(typed) || ("alias" in entry && entry.alias?.startsWith(typed)));
	return ids.length ? ids.map((entry) => ({ value: `${sub} ${entry.id}`, label: entry.id, description: entry.note })) : null;
}

export interface HandleCallbacks {
	onQuotaFetched?: () => void;
	onReset?: (accountId?: string) => void;
	/** Live registration state of the `gentle-pi:usage-source/v1` descriptors this extension emitted. */
	usageSourceHealth?: () => UsageSourceHealth;
	/** Test seam for `/agy-native setup` dependencies (quota etc.); production passes none. */
	setupDeps?: Partial<SetupDeps>;
	/** Live state of the optional tools for `/agy-native search` and `/agy-native images`. */
	search?: ToolSwitch;
	images?: ToolSwitch;
}

export interface ToolSwitch {
	enabled(): boolean | Promise<boolean>;
	/** Set when the tool is on but another extension owns its name. */
	problem?(): string | undefined;
	set(enabled: boolean): Promise<void>;
}

function toolSwitch(controller: OptionalToolController, prepare: () => Promise<void>): ToolSwitch {
	return {
		enabled: () => controller.enabled,
		problem: () => controller.problem,
		set: async (enabled) => {
			if (enabled) await prepare();
			await controller.setEnabled(enabled);
		},
	};
}

/** The tools `/agy-native <subcommand> on|off` switches. */
const OPTIONAL_TOOLS: Record<string, { name: string; file: string; cost: string }> = {
	search: { name: "google_search", file: SEARCH_SETTING_FILE, cost: "each search spends Antigravity quota" },
	images: { name: "generate_image", file: IMAGE_SETTING_FILE, cost: "each image spends Antigravity quota and a separate image limit" },
};

/** One `/agy-native` invocation. Every branch calls the same function the menu uses. */
export async function handle(
	manager: AccountManager,
	args: string,
	ctx: ExtensionCommandContext,
	say: Notify,
	callbacks?: HandleCallbacks,
): Promise<void> {
	const [action = "", first, ...rest] = args.split(/\s+/).filter(Boolean);
	await manager.load();
	const need = (): string => {
		const id = manager.resolve(first);
		if (!id) throw new Error(first ? `no account "${first}" — /agy-native accounts lists them` : `which account? ${USAGE}`);
		return id;
	};
	const extra = (): string => {
		const id = need();
		if (id === DEFAULT_ACCOUNT) throw new Error("the default account cannot be changed here; it uses agy's own login");
		return id;
	};
	switch (action.toLowerCase()) {
		case "":
			if (ctx.mode === "tui") {
				const { runMenu } = await import("./ui/menu.ts");
				await runMenu({ manager, notify: say, usageSourceHealth: callbacks?.usageSourceHealth }, ctx);
			} else {
				const { statusText } = await import("./ui/menu.ts");
				say(await statusText(manager), "info");
			}
			return;
		case "setup": {
			const { setupText } = await import("./setup.ts");
			const report = await setupText(manager, callbacks?.setupDeps);
			say(report.text, report.ok ? "info" : "error");
			return;
		}
		case "search":
		case "images": {
			const command = action.toLowerCase() as "search" | "images";
			const { name, file, cost } = OPTIONAL_TOOLS[command]!;
			const live = callbacks?.[command];
			const arg = (first ?? "").toLowerCase();
			if (!arg) {
				const enabled = live ? await live.enabled() : await readToolEnabled(manager.home, file);
				const problem = enabled ? live?.problem?.() : undefined;
				if (problem) {
					say(`pi-antigravity-native: ${name} is on but unavailable: ${problem}`, "warning");
					return;
				}
				say(
					enabled
						? `pi-antigravity-native: ${name} is on (${cost})`
						: `pi-antigravity-native: ${name} is off (${cost}; /agy-native ${command} on enables it)`,
					"info",
				);
				return;
			}
			if (arg !== "on" && arg !== "off") {
				say(`Usage: /agy-native ${command} [on|off]`, "warning");
				return;
			}
			const enable = arg === "on";
			if (live) await live.set(enable);
			else await writeToolEnabled(manager.home, file, enable);
			say(enable ? `pi-antigravity-native: ${name} on (${cost})` : `pi-antigravity-native: ${name} off`, "info");
			return;
		}
		case "menu":
		case "settings": {
			const { runMenu } = await import("./ui/menu.ts");
			await runMenu({ manager, notify: say, usageSourceHealth: callbacks?.usageSourceHealth }, ctx);
			return;
		}
		case "status": {
			const { statusText } = await import("./ui/menu.ts");
			say(await statusText(manager), "info");
			return;
		}
		case "accounts": {
			const { emailOf, stateOf } = await import("./ui/menu.ts");
			const views = await manager.views();
			say(
				views
					.map((view) => {
						// Same state and email the menu shows; a failed identity check shows the expected account, not the wrong one.
						const failed = view.identity !== undefined && !view.identity.ok;
						const email = failed ? view.account.email : emailOf(view);
						const state = stateOf(view).text;
						return `${(view.isDefault ? "agy" : view.provider).padEnd(18)} ${view.account.id.padEnd(10)} ${email ? maskEmail(email) : view.isDefault ? "agy's own login" : "-"}  ${state}${view.account.fromEnv ? " (PI_AGY_ACCOUNTS)" : ""}`;
					})
					.join("\n"),
				"info",
			);
			return;
		}
		case "add": {
			if (!first) {
				const { promptAdd } = await import("./ui/menu.ts");
				await promptAdd(manager, ctx, say);
				return;
			}
			const account = await manager.add(first, rest[0]?.toLowerCase());
			say(`pi-antigravity-native: added account "${account.id}" as provider agy-${account.alias ?? account.id}`, "info");
			if (ctx.hasUI && (await ctx.ui.confirm("Sign in now?", `Open the Google sign-in for "${account.id}" in your browser now?`))) {
				const { runLogin } = await import("./ui/menu.ts");
				await runLogin(manager, account.id, ctx, say);
			} else say(`pi-antigravity-native: sign in with /agy-native login ${account.id}`, "info");
			return;
		}
		case "login": {
			const { runLogin } = await import("./ui/menu.ts");
			await runLogin(manager, extra(), ctx, say);
			return;
		}
		case "use-agy-login": {
			const { runAccountAction } = await import("./ui/menu.ts");
			await runAccountAction(manager, need(), "googlelogin", ctx, say);
			return;
		}
		case "apikey": {
			const id = need();
			if (!ctx.hasUI) throw new Error("setting an API key needs the interactive UI (the key is never taken from the command line)");
			const { promptApiKey } = await import("./ui/menu.ts");
			await promptApiKey(manager, id, ctx, say);
			return;
		}
		case "alias": {
			const id = extra();
			const next = await manager.setAlias(id, rest[0]);
			say(`pi-antigravity-native: ${id} is now provider agy-${next.alias ?? next.id}`, "info");
			return;
		}
		case "email": {
			const id = extra();
			await manager.setEmail(id, rest[0]);
			say(`pi-antigravity-native: expected account for ${id}: ${rest[0] ? maskEmail(rest[0]) : "cleared"}`, "info");
			return;
		}
		case "enable":
		case "disable": {
			const id = extra();
			await manager.setEnabled(id, action.toLowerCase() === "enable");
			say(`pi-antigravity-native: ${id} ${action.toLowerCase()}d`, "info");
			return;
		}
		case "remove": {
			const id = extra();
			if (ctx.hasUI) {
				const { promptRemove } = await import("./ui/menu.ts");
				await promptRemove(manager, id, ctx, say);
			} else {
				await manager.remove(id, false);
				say(`pi-antigravity-native: removed account "${id}" (login kept on disk)`, "info");
			}
			return;
		}
		case "check": {
			const { runAccountAction } = await import("./ui/menu.ts");
			await runAccountAction(manager, first ? need() : DEFAULT_ACCOUNT, "check", ctx, say);
			return;
		}
		case "models": {
			const id = first ? need() : DEFAULT_ACCOUNT;
			const check = await manager.check(id); // discovery is cached for a minute, so this is cheap when recent
			if (!check.ok) say(`pi-antigravity-native: ${check.message}`, "error");
			else {
				const { runAccountAction } = await import("./ui/menu.ts");
				await runAccountAction(manager, id, "models", ctx, say);
			}
			return;
		}
		case "reset":
			if (!first || first === "all") {
				await manager.resetAll();
				callbacks?.onReset?.();
				say(first ? "pi-antigravity-native: every agy process reset" : "pi-antigravity-native: agy processes and pooled sessions reset", "info");
			} else {
				const id = need();
				const { runAccountAction } = await import("./ui/menu.ts");
				await runAccountAction(manager, id, "reset", ctx, say);
				callbacks?.onReset?.(id);
			}
			return;
		case "doctor": {
			const { doctorText } = await import("./ui/menu.ts");
			const report = await doctorText(manager, first ? need() : DEFAULT_ACCOUNT, {
				mode: ctx.mode,
				usageSourceHealth: callbacks?.usageSourceHealth?.(),
			});
			say(report.text, report.ok ? "info" : "error");
			return;
		}
		case "quota": {
			if (first?.toLowerCase() === "all") {
				const targets: Array<{ runtime: AgyRuntime; label: string }> = [];
				const defaultRuntime = manager.runtimeFor(DEFAULT_ACCOUNT);
				if (defaultRuntime) targets.push({ runtime: defaultRuntime, label: "agy" });
				for (const account of manager.accounts) {
					if (!account.enabled) continue;
					const runtime = manager.runtimeFor(account.id);
					const label = `agy-${account.alias ?? account.id}`;
					if (!runtime) {
						say(`pi-antigravity-native: no subscription quota for ${label}: the account is unavailable`, "warning");
						continue;
					}
					targets.push({ runtime, label });
				}
				for (const target of targets) {
					const quotaOpts = quotaOptionsFor(target.runtime);
					const unavailable = quotaUnavailableReason(quotaOpts);
					if (unavailable) {
						say(`pi-antigravity-native: no subscription quota for ${target.label}: ${unavailable}`, "warning");
						continue;
					}
					try {
						const report = await fetchQuota(quotaOpts);
						say(formatQuotaReport(report, target.label), "info");
					} catch (error) {
						const detail = describeError(error).replace(/\s*\r?\n\s*/g, " ").trim();
						say(`pi-antigravity-native: quota for ${target.label} failed: ${detail}`, "error");
					}
				}
				callbacks?.onQuotaFetched?.();
				return;
			}
			const id = first ? need() : DEFAULT_ACCOUNT;
			const targetRuntime = manager.runtimeFor(id);
			if (!targetRuntime) throw new Error(`account "${id}" is disabled or unavailable`);
			const label = id === DEFAULT_ACCOUNT ? "agy" : `agy-${targetRuntime.account?.alias ?? id}`;
			const quotaOpts = quotaOptionsFor(targetRuntime);
			const unavailable = quotaUnavailableReason(quotaOpts);
			if (unavailable) {
				say(`pi-antigravity-native: no subscription quota for ${label}: ${unavailable}`, "warning");
				return;
			}
			const report = await fetchQuota(quotaOpts);
			callbacks?.onQuotaFetched?.();
			say(formatQuotaReport(report, label), "info");
			return;
		}
		case "help":
			say(`${USAGE}\n${COMMANDS.map((command) => `  ${command.label.padEnd(20)} ${command.description}`).join("\n")}`, "info");
			return;
		default:
			say(USAGE, "warning");
	}
}

export { AccountManager };
export { createAgyProvider } from "./provider.ts";
export { AgyRuntime };
/** Lazily loaded equivalent of `makeStreamAgy` from `./stream.ts`: same synchronous stream API, module loads on first turn. */
export function makeStreamAgy(runtime: AgyRuntime) {
	return lazyStreamAgy(runtime);
}
export {
	fetchQuota,
	parseQuotaJson,
	buildQuotaHeaders,
	formatQuotaReport,
	formatQuotaStatus,
	QuotaAlertTracker,
	toGentleUsage,
	createGentleUsageSource,
	GENTLE_USAGE_SOURCE_EVENT,
	GENTLE_USAGE_SOURCE_SCHEMA,
} from "./quota.ts";
