// Private on-disk state for pi-agy-bridge.
//
// Everything lives under one root (default ~/.pi/agent/pi-agy-bridge):
//   gemini/                                a PRIVATE agy config root (--gemini-dir): agy keeps its own conversations,
//                                          logs and caches here, and never sees the user's global MCP servers or
//                                          settings. The login keeps working (verified live, agy 1.5.3 - 1.5.20).
//   gemini/antigravity-cli/settings.json   the bridge's agy settings: default mode, strict tool permission (below)
//   work/                                  an empty session cwd, so no project rules load into agy's prompt
// Nothing is written to the user's project, ~/.gemini or any other global agy file.
//
// 0.5.0: agy runs as its DEFAULT agent. Since agy 1.5.17 a session run by a custom agent (`--agent`, or a session/new
// with `_meta.antigravity.systemPrompt.append`) is billed as a custom-agent request at about 4x the quota per token
// (google-antigravity/antigravity-cli#1890, "intentional"; measured here on 1.5.20: both mark the trajectory
// `agentScript=true`). The default agent keeps agy's built-in tools, so this settings file makes agy ask before every
// file and command tool (`toolPermission: "strict"`, `agentMode: ""`); the bridge answers every request with reject
// and turns the calls into pi tool calls instead (stream.ts). Verified live on 1.5.20: read_file, write_file,
// edit_file and run_command all asked and nothing ran.

import { mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../atomic-write.ts";

/** The bridge's own agy settings. `agentMode: ""` is agy's default (ask) mode; `toolPermission: "strict"` asks before
 *  every tool action, including file reads, even if an allow rule matches. agy keeps keys it does not know. */
export const AGY_SETTINGS = {
	agentMode: "",
	toolPermission: "strict",
	enableTerminalSandbox: false,
	allowNonWorkspaceAccess: false,
	artifactReviewPolicy: "asks-for-review",
	showFeedbackSurvey: false,
	showTips: false,
} as const;

export function agySettingsJson(): string {
	return `${JSON.stringify(AGY_SETTINGS, null, 2)}\n`;
}

export interface Staging {
	/** Pass as `--gemini-dir`: agy's private config root. */
	geminiDir: string;
	/** Neutral empty directory used as the ACP session cwd: no project rules leak into agy's prompt (pi already sends
	 *  those in its own system prompt). */
	workDir: string;
}

const inFlight = new Map<string, Promise<Staging>>();

/** agy's own config root for the user (`agy` without --gemini-dir): `~/.gemini`. */
export function userGeminiDir(): string {
	return path.join(os.homedir(), ".gemini");
}

/** User preferences of the agy CLI that the default account follows. Read-only from the user's `~/.gemini`; the login
 *  itself needs nothing (agy reads the same OS keyring entry from any --gemini-dir, verified on 1.5.20) and the plan
 *  (e.g. an Ultra upgrade) is applied by the backend to the account. */
export interface FollowedUserSettings {
	/** `/settings` → AI credits (agy's config/config.json userSettings.useAiCredits). */
	useAiCredits?: boolean;
}

export async function readUserAgySettings(dir = userGeminiDir()): Promise<FollowedUserSettings> {
	try {
		const parsed = JSON.parse(await readFile(path.join(dir, "config", "config.json"), "utf8")) as { userSettings?: { useAiCredits?: unknown } };
		const credits = parsed.userSettings?.useAiCredits;
		return typeof credits === "boolean" ? { useAiCredits: credits } : {};
	} catch {
		return {};
	}
}

/** Merge the followed preferences into the private dir's config/config.json, keeping every key agy keeps there itself
 *  (plugins, migrations). A preference the user does not set is removed again, so the private dir always matches. */
export async function followUserAgySettings(geminiDir: string, from = userGeminiDir()): Promise<void> {
	const wanted = await readUserAgySettings(from);
	const file = path.join(geminiDir, "config", "config.json");
	// Read right before the write (agy of another pi process may update this file); onlyIfDifferent below means the
	// file is only replaced when the followed value actually changed.
	let current: Record<string, unknown> = {};
	try {
		current = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
	} catch {
		// missing or unreadable: start from an empty object; agy adds its own keys on start
	}
	const had = (current.userSettings as Record<string, unknown> | undefined)?.useAiCredits;
	if (had === wanted.useAiCredits) return;
	const userSettings = { ...((current.userSettings as Record<string, unknown> | undefined) ?? {}) };
	if (wanted.useAiCredits === undefined) delete userSettings.useAiCredits;
	else userSettings.useAiCredits = wanted.useAiCredits;
	const next: Record<string, unknown> = { ...current };
	if (Object.keys(userSettings).length > 0) next.userSettings = userSettings;
	else delete next.userSettings;
	await mkdir(path.dirname(file), { recursive: true });
	await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, { onlyIfDifferent: true });
}

/** Create (idempotently) the private gemini root with the bridge's settings and the work dir. The default account's dir
 *  also follows the user's agy CLI preferences (`followFrom`, default `~/.gemini`; null disables). Concurrent calls for
 *  the same home in one process share one run; concurrent processes are made safe by writeFileAtomic. */
export function ensureStaging(home: string, followFrom: string | null = userGeminiDir()): Promise<Staging> {
	// Keyed on both: a default pool (follows) and an extra-account pool (does not) can stage the same home at once.
	const key = `${home}\0${followFrom ?? ""}`;
	const running = inFlight.get(key);
	if (running) return running;
	const created = stage(home, followFrom).finally(() => inFlight.delete(key));
	inFlight.set(key, created);
	return created;
}

/** Write the bridge's agy settings into `geminiDir` (also used for each extra account's own gemini dir). */
export async function ensureAgySettings(geminiDir: string): Promise<void> {
	const dir = path.join(geminiDir, "antigravity-cli");
	await mkdir(dir, { recursive: true });
	const file = path.join(dir, "settings.json");
	// Merge: keys agy writes there itself are kept; the bridge's keys always win (they are what keeps tools asking).
	let current: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed as Record<string, unknown>;
	} catch {
		// missing or unreadable: the bridge's settings alone
	}
	await writeFileAtomic(file, `${JSON.stringify({ ...current, ...AGY_SETTINGS }, null, 2)}\n`, { onlyIfDifferent: true });
}

async function stage(home: string, followFrom: string | null): Promise<Staging> {
	const geminiDir = path.join(home, "gemini");
	const workDir = path.join(home, "work");
	await mkdir(geminiDir, { recursive: true });
	await mkdir(workDir, { recursive: true });
	await ensureAgySettings(geminiDir);
	if (followFrom) await followUserAgySettings(geminiDir, followFrom);
	return { geminiDir, workDir };
}
