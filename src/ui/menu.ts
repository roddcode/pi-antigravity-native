// /agy-native menu: a comprehensive management overlay for accounts, processes and diagnostics.
//
// Every action here calls the same AccountManager / runtime function as its `/agy-native` subcommand, so the menu and
// the commands can never drift. In a non-TUI host (RPC, print) the same actions run through ui.select/input/confirm.

import { spawn } from "node:child_process";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_ACCOUNT, labelFor, maskEmail, validateAccountName, validateApiKey, type RequestLoginCode } from "../accounts.ts";
import type { AccountManager, AccountView } from "../account-manager.ts";
import { buildDoctor, buildStatus, type UsageSourceHealth } from "../doctor.ts";
import { CONFIG_ENV_NAMES } from "../config.ts";
import { describeError } from "../errors.ts";
import { showPanel, type PanelItem, type PanelView } from "./panel.ts";

export type Notify = (message: string, level: "info" | "warning" | "error") => void;

type Ctx = Pick<ExtensionCommandContext, "ui" | "mode" | "hasUI">;

const GROUPS = ["Accounts", "Add account", "Processes", "Diagnostics", "Settings", "Help"] as const;

export function stateOf(view: AccountView): { text: string; tone: PanelItem["tone"] } {
	if (!view.account.enabled) return { text: "disabled", tone: "muted" };
	if (view.auth === "api-key" && !view.apiKey) return { text: "no API key", tone: "warn" };
	if (view.identity && !view.identity.ok) return { text: "sign-in problem", tone: "error" };
	if (!view.isDefault && !view.savedLogin) return { text: "not signed in", tone: "warn" };
	if (view.running) return { text: `running · ${view.models?.length ?? "?"} models`, tone: "ok" };
	if (view.models) return { text: `ready · ${view.models.length} models`, tone: "ok" };
	return { text: "ready", tone: "normal" };
}

export function emailOf(view: AccountView): string | undefined {
	return view.identity?.email ?? view.account.email;
}

export function accountDetail(view: AccountView): string[] {
	const lines: string[] = [];
	const email = emailOf(view);
	if (view.auth === "api-key") {
		lines.push(
			`provider ${view.provider} · Gemini API key ${view.apiKey?.masked ?? "missing"} (set in this menu) · billed per token · Gemini models only`,
		);
	} else {
		lines.push(
			`provider ${view.provider} · ${view.isDefault ? "Windows/OS keyring login (agy's own)" : "own token file"}` +
				` · account ${email ? maskEmail(email) : view.isDefault ? "(agy's signed-in user)" : "not recorded"}` +
				(view.tier ? ` · ${view.tier}` : ""),
		);
	}
	lines.push(
		`process ${view.running ? `running (pid ${view.pid ?? "?"})` : "stopped"} · sessions ${view.sessions.idle} reusable / ${view.sessions.busy} busy` +
			(view.agyVersion ? ` · agy ${view.agyVersion}` : ""),
	);
	if (view.identity && !view.identity.ok) lines.push(`last check: ${view.identity.message ?? "failed"}`);
	else if (view.models) lines.push(`models: ${view.models.join(", ")}`);
	else lines.push("models: not discovered yet — choose “Check now” to start this account once (no prompt, no quota)");
	return lines;
}

export interface MenuDeps {
	manager: AccountManager;
	notify: Notify;
	/** Live usage-source registration health of the running extension, when available. */
	usageSourceHealth?: () => UsageSourceHealth | undefined;
}

/** Build the main menu view from the current account state. Pure apart from reading the manager. */
export async function mainView(manager: AccountManager, activeGroup?: string): Promise<{ view: PanelView; views: AccountView[] }> {
	await manager.load();
	const views = await manager.views();
	const items: PanelItem[] = [];
	const add = (item: PanelItem): void => {
		items.push(item);
	};
	for (const view of views) {
		const state = stateOf(view);
		const email = emailOf(view);
		add({
			group: "Accounts",
			id: `account:${view.account.id}`,
			label: `${view.isDefault ? "agy" : view.provider}  ${view.isDefault ? "(default)" : view.account.alias ? `(${view.account.id})` : ""}`.trim(),
			value: state.text,
			tone: state.tone,
			description: `${view.auth === "api-key" ? `Gemini API key${view.apiKey ? ` ${view.apiKey.masked}` : " (missing)"}` : email ? maskEmail(email) : view.isDefault ? "agy's own login" : "no account recorded"} · Enter for actions: sign in, API key, alias, enable/disable, check, reset, remove`,
			search: `${view.account.id} ${view.account.alias ?? ""} ${email ?? ""} ${view.provider}`,
		});
	}
	add({ group: "Accounts", id: "check-all", label: "Check every account now", description: "Start each enabled account once and list its models (no prompt, no quota)" });

	add({
		group: "Add account",
		id: "add",
		label: "Add an Antigravity account…",
		description: "Choose a short id (e.g. acct2), optionally an alias, then sign in with Google in the browser",
	});
	add({
		group: "Add account",
		id: "add-help",
		label: "How extra accounts work",
		description: "Each account runs its own agy process with its own login; pi lists it as provider agy-<alias or id>",
	});

	for (const view of views) {
		if (!view.account.enabled) continue;
		add({
			group: "Processes",
			id: `reset:${view.account.id}`,
			label: `Reset ${view.isDefault ? "agy" : view.provider}`,
			value: view.running ? `pid ${view.pid ?? "?"} · ${view.sessions.idle + view.sessions.busy} sessions` : "stopped",
			tone: view.running ? "ok" : "muted",
			description: "Stop this account's agy process and forget its pooled sessions; the next request starts fresh",
		});
	}
	add({ group: "Processes", id: "reset-all", label: "Reset every account", tone: "caution", value: "all", description: "Stop all agy processes started by this extension" });

	add({ group: "Diagnostics", id: "status", label: "Status line", description: "One line per account: version, process, sessions" });
	add({ group: "Diagnostics", id: "doctor", label: "Doctor (default account)", description: "Handshake, compatibility report and model list for agy" });
	for (const view of views.filter((entry) => !entry.isDefault && entry.account.enabled)) {
		add({ group: "Diagnostics", id: `doctor:${view.account.id}`, label: `Doctor · ${view.provider}`, description: "Same report for this account's own process" });
	}
	for (const warning of manager.warnings) add({ group: "Diagnostics", id: `warning:${items.length}`, label: "Configuration warning", value: "!", tone: "warn", description: warning });

	const config = manager.default.config;
	const setting = (id: string, label: string, value: string, description: string): void => add({ group: "Settings", id: `setting:${id}`, label, value, description });
	setting("home", "State folder", config.home, "PI_AGY_HOME — accounts live in <home>/accounts/<id>");
	setting("command", "agy executable", config.command, "PI_AGY_COMMAND / AGY_BIN");
	setting("idle", "Idle process exit", `${Math.round(config.idleExitMs / 60_000)} min`, "PI_AGY_IDLE_MIN — each account's process stops after this long unused");
	setting("sessions", "Pooled sessions per account", String(config.maxSessions), "PI_AGY_MAX_SESSIONS");
	setting("system", "System prompt delivery", "inline (default agent)", "pi's system prompt rides the first prompt; agy's append hook and --agent bill ~4x (0.5.0)");
	setting("env", "Environment settings", `${CONFIG_ENV_NAMES.length} variables`, `Set in the environment or pi's provider env: ${CONFIG_ENV_NAMES.join(", ")}, PI_AGY_ACCOUNTS`);

	const help = (id: string, label: string, description: string): void => add({ group: "Help", id: `help:${id}`, label, description });
	help("keys", "Keys", "↑↓ move · ←→ pane · Tab section · / search all · Enter select · Esc back/close");
	help("commands", "Commands", "/agy-native setup | accounts | add <id> [alias] | login <id> | alias <id> <alias> | enable|disable <id> | remove <id> | check [id] | reset [id] | status | doctor [id] | menu");
	help("fallback", "Using accounts in fallback chains", 'e.g. "agy/claude-opus-5-5": ["agy-acct2/claude-opus-4-6-thinking", …] — a quota error parks one provider/model only');
	help("safety", "Wrong-account protection", "An extra account is used only when agy reports its own token file and the recorded email; otherwise it stops with a sign-in error");
	help("how", "How it signs in", "Each account runs the real agy CLI (`agy acp`) with that account's own signed-in Google login and folder, the way pi-claude-code runs the Claude Code CLI. pi-antigravity-native never reads or forwards the login.");
	help("apikey", "Optional Gemini API key", "Per account: Enter an account → API key. While a key is set there, that account uses agy's gemini-api-key sign-in (billed per token, Gemini models only); clear it to go back to the Google login. GEMINI_API_KEY from the environment is never used.");
	help("terms", "Terms of service", "Using several accounts and fallback chains across them is your decision for your plan; see Google's Antigravity terms and FAQ");
	help("resume", "Conversation resume", "A continued pi session reattaches to agy's stored conversation (ACP session/resume) instead of re-sending history; PI_AGY_RESUME=0 turns it off");

	const enabled = views.filter((view) => view.account.enabled).length;
	return {
		views,
		view: {
			title: "pi-antigravity-native · accounts & settings",
			subtitle: `${enabled} active account${enabled === 1 ? "" : "s"} · ${buildStatus(manager.default)}`,
			groups: GROUPS,
			items,
			activeGroup: activeGroup ?? "Accounts",
			detail: (item) => {
				const id = item.id.startsWith("account:") ? item.id.slice(8) : undefined;
				const view = id ? views.find((entry) => entry.account.id === id) : undefined;
				return view ? accountDetail(view) : [];
			},
		},
	};
}

export function accountActionsView(view: AccountView, loginRunning: boolean): PanelView {
	const items: PanelItem[] = [];
	const add = (id: string, label: string, description: string, value?: string, tone?: PanelItem["tone"]): void => {
		items.push({ group: "Actions", id, label, description, value, tone });
	};
	const extra = !view.isDefault;
	const apiKey = view.auth === "api-key";
	add(
		"apikey",
		apiKey ? "API key (in use)…" : "Use a Gemini API key…",
		apiKey
			? "Replace the key, or enter nothing to remove it and go back to this account's Google login through agy"
			: "Optional: paste a Gemini API key to sign this account in with it instead of its Google login (billed per token, Gemini models only)",
		apiKey ? (view.apiKey?.masked ?? "set") : "not set",
		apiKey ? "ok" : "muted",
	);
	if (apiKey) {
		add(
			"googlelogin",
			"Use agy login (remove API key)",
			extra
				? `Delete the stored key and go back to this account's own agy Google login in accounts/${view.account.id}/gemini (kept untouched)`
				: "Delete the stored key and go back to agy's own Google login",
			extra ? (view.hasGoogleLogin ? "login saved" : "needs sign-in") : "agy login",
			extra && !view.hasGoogleLogin ? "warn" : "ok",
		);
	}
	if (extra && !apiKey) {
		add(
			"login",
			view.savedLogin ? "Sign in again (switch Google account)" : "Sign in with Google",
			"Opens the browser through agy; the new email becomes this account's expected identity",
			loginRunning ? "running…" : view.savedLogin ? "signed in" : "required",
			view.savedLogin ? "ok" : "warn",
		);
		add("email", "Set expected email", "Normally recorded at sign-in; set by hand only to pin an account", view.account.email ? maskEmail(view.account.email) : "none");
	}
	if (extra) {
		add("alias", "Set alias", `Rename the provider to agy-<alias>; the folder stays accounts/${view.account.id}`, view.account.alias ?? "none");
		add("toggle", view.account.enabled ? "Disable" : "Enable", view.account.enabled ? "Hide its models and stop its process; the login is kept" : "Register its provider again", view.account.enabled ? "enabled" : "disabled", view.account.enabled ? "ok" : "muted");
	}
	if (view.account.enabled) {
		add("check", "Check now", "Start this account's process and list its models (no prompt, no quota)");
		add("reset", "Reset process", "Stop its agy process and forget pooled sessions", view.running ? `pid ${view.pid ?? "?"}` : "stopped");
		add("doctor", "Doctor report", "Full compatibility and model report for this account");
		if (view.models) add("models", "Show models", "List the model ids this account offers (for fallback chains)", `${view.models.length}`);
	}
	if (extra && !view.account.fromEnv) add("remove", "Remove account…", "Forget it; optionally delete its saved login and agy data", "CAUTION", "caution");
	if (view.isDefault) {
		add(
			"default-help",
			"About the default account",
			apiKey ? "Signs in with the Gemini API key set here; cannot be removed or renamed" : "Uses agy's own login (run `agy` in a terminal to change it); cannot be removed or renamed",
		);
	}
	add("back", "Back", "Return to the account list");
	return {
		title: `pi-antigravity-native · ${view.isDefault ? "agy (default)" : view.provider}`,
		subtitle: accountDetail(view)[0] ?? "",
		groups: ["Actions"],
		items,
		activeGroup: "Actions",
		detail: () => accountDetail(view),
	};
}

// ---- actions (shared with commands) ------------------------------------------------------------------------------

/** Open a URL in the system browser. agy with per-account token storage only prints its sign-in link, so the bridge
 *  opens it. Disabled by PI_AGY_NO_BROWSER=1. Failures are ignored: the link is also shown as a notification. */
export function openInBrowser(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
	// Only Google's own sign-in page: the URL comes from a child process's output.
	if (env.PI_AGY_NO_BROWSER === "1" || !url.startsWith("https://accounts.google.com/")) return false;
	const [command, args] =
		process.platform === "win32"
			? ["rundll32", ["url.dll,FileProtocolHandler", url]] // no cmd.exe: '&' in the URL needs no quoting
			: process.platform === "darwin"
				? ["open", [url]]
				: ["xdg-open", [url]];
	try {
		const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
		child.on("error", () => undefined);
		child.unref();
		return true;
	} catch {
		return false;
	}
}

/** Ask for the authorization code agy waits for. The URL is also sent as a notification so it can be copied. */
export function codeRequester(ctx: Ctx, id: string): RequestLoginCode | undefined {
	if (!ctx.hasUI) return undefined;
	return (_url, signal) =>
		ctx.ui.input(
			`Sign-in for "${id}": after approving in the browser, paste the code (or the full URL of the page you land on); empty = cancel`,
			"authorization code or https://antigravity.google/oauth-callback?...",
			{ signal },
		);
}

export async function runLogin(manager: AccountManager, id: string, ctx: Ctx, notify: Notify): Promise<boolean> {
	notify(`pi-antigravity-native: signing in account "${id}" — open the link below, approve, then paste the code it shows (up to 5 min)…`, "info");
	let urlShown = false;
	const result = await manager.login(
		id,
		(progress) => {
			if (progress.url && !urlShown) {
				urlShown = true;
				const opened = openInBrowser(progress.url);
				notify(`pi-antigravity-native: ${opened ? "opened the sign-in page; if no browser appeared, visit" : "sign-in link"}: ${progress.url}`, "info");
			}
		},
		codeRequester(ctx, id),
	);
	notify(`pi-antigravity-native: ${id}: ${result.message}`, result.ok ? "info" : "error");
	if (result.ok) {
		const check = await manager.check(id);
		notify(`pi-antigravity-native: ${check.message}`, check.ok ? "info" : "warning");
	}
	return result.ok;
}

export async function promptAdd(manager: AccountManager, ctx: Ctx, notify: Notify): Promise<string | undefined> {
	const suggested = `acct${manager.accounts.length + 2}`;
	const raw = await ctx.ui.input("New account id (folder name; a-z, 0-9, '-')", suggested);
	if (raw === undefined) return undefined;
	const id = (raw.trim() || suggested).toLowerCase();
	const problem = validateAccountName(id, "id");
	if (problem) {
		notify(`pi-antigravity-native: ${problem}`, "error");
		return undefined;
	}
	const aliasRaw = await ctx.ui.input(`Alias for ${id} (optional; provider becomes agy-<alias>)`, "");
	if (aliasRaw === undefined) return undefined;
	try {
		const account = await manager.add(id, aliasRaw.trim().toLowerCase() || undefined);
		notify(`pi-antigravity-native: added account "${account.id}" as provider agy-${account.alias ?? account.id}`, "info");
	} catch (error) {
		notify(`pi-antigravity-native: ${describeError(error)}`, "error");
		return undefined;
	}
	if (await ctx.ui.confirm("Sign in now?", `Open the Google sign-in for "${id}" in your browser now?`)) await runLogin(manager, id, ctx, notify);
	else notify(`pi-antigravity-native: sign in later with /agy-native login ${id}`, "info");
	return id;
}

/** Ask for a Gemini API key and store it. Returns true when a key was stored, false when the stored key was removed,
 *  undefined when cancelled. The key is never echoed back, only a masked preview. */
export async function promptApiKey(manager: AccountManager, id: string, ctx: Ctx, notify: Notify): Promise<boolean | undefined> {
	const raw = await ctx.ui.input(
		`Gemini API key for ${id === DEFAULT_ACCOUNT ? "the default account" : id} (from aistudio.google.com/apikey; empty = remove it and use the Google login)`,
		"AIza…",
	);
	if (raw === undefined) return undefined;
	const value = raw.trim();
	if (value) {
		const problem = validateApiKey(value);
		if (problem) {
			notify(`pi-antigravity-native: ${problem}`, "error");
			return undefined;
		}
	}
	await manager.setApiKey(id, value || undefined);
	const name = id === DEFAULT_ACCOUNT ? "agy" : id;
	notify(
		value
			? `pi-antigravity-native: ${name} now signs in with the API key ${value.slice(0, 4)}…${value.slice(-4)} (Gemini models only, billed per token); its Google login is kept`
			: `pi-antigravity-native: API key removed; ${name} signs in with its Google login through agy again`,
		"info",
	);
	return value ? true : false;
}

export async function promptRemove(manager: AccountManager, id: string, ctx: Ctx, notify: Notify): Promise<boolean> {
	if (!(await ctx.ui.confirm(`Remove account "${id}"?`, `Its provider agy-${labelFor(manager.accounts.find((a) => a.id === id) ?? { id })} disappears from pi.`))) return false;
	const deleteLogin = await ctx.ui.confirm(
		"Also delete its saved login?",
		`Delete ${manager.folderOf(id)} (saved Google login and agy data)? Choose No to keep it for re-adding later.`,
	);
	try {
		await manager.remove(id, deleteLogin);
		notify(`pi-antigravity-native: removed account "${id}"${deleteLogin ? " and its saved login" : " (login kept on disk)"}`, "info");
		return true;
	} catch (error) {
		notify(`pi-antigravity-native: ${describeError(error)}`, "error");
		return false;
	}
}

export async function doctorText(
	manager: AccountManager,
	id: string,
	options: { mode?: string; usageSourceHealth?: UsageSourceHealth } = {},
): Promise<{ ok: boolean; text: string }> {
	const runtime = manager.runtimeFor(id);
	if (!runtime) return { ok: false, text: `pi-antigravity-native: account "${id}" is not active` };
	const report = await buildDoctor(runtime, {
		force: true,
		mode: options.mode,
		...(options.usageSourceHealth ? { usageSourceHealth: options.usageSourceHealth } : {}),
	});
	return { ok: report.ok, text: report.lines.join("\n") };
}

export async function statusText(manager: AccountManager): Promise<string> {
	await manager.load();
	const views = await manager.views();
	return views
		.map((view) => {
			const runtime = manager.runtimeFor(view.account.id);
			const state = stateOf(view).text;
			const email = emailOf(view);
			const head = `${view.isDefault ? "agy" : view.provider}${email ? ` (${maskEmail(email)})` : ""}: ${state}`;
			return runtime ? `${head} — ${buildStatus(runtime)}` : head;
		})
		.join("\n");
}

async function accountPage(
	manager: AccountManager,
	id: string,
	ctx: Ctx,
	notify: Notify,
	usageSourceHealth?: () => UsageSourceHealth | undefined,
): Promise<void> {
	while (true) {
		await manager.load();
		const view = (await manager.views()).find((entry) => entry.account.id === id);
		if (!view) return;
		const picked = await showPanel(ctx.ui.custom, accountActionsView(view, manager.loginRunning(id)));
		if (picked === null || picked === "back") return;
		try {
			if ((await runAccountAction(manager, id, picked, ctx, notify, usageSourceHealth)) === "removed") return;
		} catch (error) {
			notify(`pi-antigravity-native: ${describeError(error)}`, "error");
		}
	}
}

/** The overlay menu. Falls back to plain dialogs outside the TUI. */
export async function runMenu(deps: MenuDeps, ctx: Ctx, initialGroup?: string): Promise<void> {
	const { manager, notify } = deps;
	if (ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
		await runFallbackMenu(deps, ctx);
		return;
	}
	let group = initialGroup;
	while (true) {
		const { view } = await mainView(manager, group);
		const picked = await showPanel(ctx.ui.custom, view);
		if (picked === null) return;
		group = view.items.find((item) => item.id === picked)?.group ?? group;
		try {
			await dispatch(picked, deps, ctx, (id) => accountPage(manager, id, ctx, notify, deps.usageSourceHealth));
		} catch (error) {
			notify(`pi-antigravity-native: ${describeError(error)}`, "error");
		}
	}
}

async function dispatch(picked: string, deps: MenuDeps, ctx: Ctx, openAccount: (id: string) => Promise<void>): Promise<void> {
	const { manager, notify } = deps;
	const [kind, arg] = picked.split(/:(.*)/s, 2);
	switch (kind) {
		case "account":
			if (arg) await openAccount(arg);
			return;
		case "add":
			await promptAdd(manager, ctx, notify);
			return;
		case "add-help":
			notify(
				"Each extra account gets its own folder, its own agy process and its own Google login (saved by agy in a file inside that folder). pi lists it as provider agy-<alias or id> with the models that account offers. Your default `agy` account is unchanged.",
				"info",
			);
			return;
		case "check-all":
			for (const view of await manager.views()) {
				if (!view.account.enabled) continue;
				const result = await manager.check(view.account.id);
				notify(`pi-antigravity-native: ${result.message}`, result.ok ? "info" : "warning");
			}
			return;
		case "reset":
			if (arg) {
				await manager.reset(arg);
				notify(`pi-antigravity-native: ${arg === DEFAULT_ACCOUNT ? "agy" : arg} reset`, "info");
			}
			return;
		case "reset-all":
			if (await ctx.ui.confirm("Reset every account?", "Stop all agy processes and forget pooled sessions?")) {
				await manager.resetAll();
				notify("pi-antigravity-native: every agy process reset", "info");
			}
			return;
		case "status":
			notify(await statusText(manager), "info");
			return;
		case "doctor": {
			const report = await doctorText(manager, arg ?? DEFAULT_ACCOUNT, { mode: ctx.mode, usageSourceHealth: deps.usageSourceHealth?.() });
			notify(report.text, report.ok ? "info" : "error");
			return;
		}
		default: {
			const item = (await mainView(manager)).view.items.find((entry) => entry.id === picked);
			if (item) notify(`${item.label}${item.value ? `: ${item.value}` : ""} — ${item.description}`, "info");
		}
	}
}

async function runFallbackMenu(deps: MenuDeps, ctx: Ctx): Promise<void> {
	const { manager, notify } = deps;
	if (!ctx.hasUI) {
		notify(await statusText(manager), "info");
		return;
	}
	while (true) {
		const { view } = await mainView(manager);
		const choices = view.items.filter((item) => !item.heading);
		const labels = choices.map((item) => `${item.group} › ${item.label}${item.value ? ` [${item.value}]` : ""}`);
		const picked = await ctx.ui.select("pi-antigravity-native", [...labels, "Close"]);
		if (!picked || picked === "Close") return;
		const item = choices[labels.indexOf(picked)];
		if (!item) return;
		try {
			await dispatch(item.id, deps, ctx, async (id) => {
				const account = (await manager.views()).find((entry) => entry.account.id === id);
				if (!account) return;
				const actions = accountActionsView(account, manager.loginRunning(id)).items;
				const actionLabels = actions.map((action) => action.label);
				const action = await ctx.ui.select(`pi-antigravity-native · ${account.provider}`, actionLabels);
				const chosen = actions[actionLabels.indexOf(action ?? "")];
				if (!chosen || chosen.id === "back") return;
				await runAccountAction(manager, id, chosen.id, ctx, notify, deps.usageSourceHealth);
			});
		} catch (error) {
			notify(`pi-antigravity-native: ${describeError(error)}`, "error");
		}
	}
}

/** One account action by id: the single implementation behind the account page, the non-TUI menu and commands. */
export async function runAccountAction(
	manager: AccountManager,
	id: string,
	action: string,
	ctx: Ctx,
	notify: Notify,
	usageSourceHealth?: () => UsageSourceHealth | undefined,
): Promise<"done" | "removed"> {
	const view = (await manager.views()).find((entry) => entry.account.id === id);
	if (!view) throw new Error(`no account "${id}"`);
	const provider = view.isDefault ? "agy" : view.provider;
	switch (action) {
		case "googlelogin": {
			if (view.auth !== "api-key") {
				notify(`pi-antigravity-native: ${provider} already uses its agy Google login`, "info");
				break;
			}
			if (ctx.hasUI && !(await ctx.ui.confirm("Use agy login?", `Delete ${provider}'s stored API key and sign in with its agy Google login again?`))) break;
			await manager.setApiKey(id, undefined);
			const back = (await manager.views()).find((entry) => entry.account.id === id);
			if (!view.isDefault && back && !back.savedLogin) {
				notify(`pi-antigravity-native: API key removed; ${provider} has no saved agy login yet — run /agy-native login ${id}`, "warning");
			} else {
				const check = await manager.check(id);
				notify(`pi-antigravity-native: API key removed; ${check.message}`, check.ok ? "info" : "warning");
			}
			break;
		}
		case "apikey":
			await promptApiKey(manager, id, ctx, notify);
			break;
		case "login":
			await runLogin(manager, id, ctx, notify);
			break;
		case "alias": {
			const value = await ctx.ui.input(`Alias for ${id} (empty = none; provider becomes agy-<alias>)`, view.account.alias ?? "");
			if (value === undefined) break;
			const next = await manager.setAlias(id, value);
			notify(`pi-antigravity-native: ${id} is now provider agy-${next.alias ?? next.id}`, "info");
			break;
		}
		case "email": {
			const value = await ctx.ui.input(`Expected Google account for ${id} (empty = clear)`, view.account.email ?? "");
			if (value === undefined) break;
			await manager.setEmail(id, value);
			notify(`pi-antigravity-native: expected account for ${id}: ${value.trim() ? maskEmail(value.trim()) : "cleared"}`, "info");
			break;
		}
		case "toggle":
			await manager.setEnabled(id, !view.account.enabled);
			notify(`pi-antigravity-native: ${id} ${view.account.enabled ? "disabled" : "enabled"}`, "info");
			break;
		case "check": {
			const result = await manager.check(id);
			notify(`pi-antigravity-native: ${result.message}`, result.ok ? "info" : "error");
			break;
		}
		case "reset":
			await manager.reset(id);
			notify(`pi-antigravity-native: ${provider} reset`, "info");
			break;
		case "doctor": {
			const report = await doctorText(manager, id, { mode: ctx.mode, usageSourceHealth: usageSourceHealth?.() });
			notify(report.text, report.ok ? "info" : "error");
			break;
		}
		case "models":
			notify(
				view.models ? `${provider} models:\n${view.models.map((model) => `  ${provider}/${model}`).join("\n")}` : `${provider}: no models discovered yet`,
				"info",
			);
			break;
		case "remove":
			return (await promptRemove(manager, id, ctx, notify)) ? "removed" : "done";
		case "default-help":
			notify("The default account is agy's own login (OS keyring). Run `agy` in a terminal and use /logout there to switch it.", "info");
			break;
	}
	return "done";
}
