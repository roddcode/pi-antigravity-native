// Locate the agy executable without a shell and without blocking the event loop.

import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type AgyCommandSource = "explicit" | "path" | "default-location" | "missing";

export interface AgyCommandInspection {
	command: string;
	resolvedPath: string | undefined;
	source: AgyCommandSource;
}

/** Human label for a resolved command source in `/agy-native setup` and `/agy-native doctor`. */
export function commandSourceLabel(source: AgyCommandSource): string {
	switch (source) {
		case "path":
			return "PATH";
		case "default-location":
			return "default location";
		case "explicit":
			return "explicit";
		case "missing":
			return "not found";
	}
}

async function isExecutableFile(file: string, platform: string): Promise<boolean> {
	try {
		const info = await stat(file);
		if (!info.isFile()) return false;
		if (platform === "win32") return true;
		await access(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Default install locations of the official agy installer, in lookup order for the target platform. */
export function installCandidates(
	env: Record<string, string | undefined> = process.env,
	platform: string = process.platform,
	homeDir: string = os.homedir(),
): string[] {
	if (platform === "win32") {
		const local = env.LOCALAPPDATA?.trim() || path.join(homeDir, "AppData", "Local");
		return [path.join(local, "agy", "bin", "agy.exe")];
	}
	const homeInstall = path.join(homeDir, ".local", "bin", "agy");
	if (platform === "darwin") return [homeInstall, "/opt/homebrew/bin/agy", "/usr/local/bin/agy"];
	return [homeInstall, "/usr/local/bin/agy", "/usr/bin/agy"];
}

/** Inspect how the agy executable resolves: explicit path, PATH, installer default location, or missing. */
export async function inspectAgyCommand(
	command: string,
	env: Record<string, string | undefined> = process.env,
	platform: string = process.platform,
	homeDir: string = os.homedir(),
): Promise<AgyCommandInspection> {
	const missing: AgyCommandInspection = { command, resolvedPath: undefined, source: "missing" };
	if (command.includes("/") || command.includes("\\")) {
		return (await isExecutableFile(command, platform))
			? { command, resolvedPath: command, source: "explicit" }
			: missing;
	}
	const windows = platform === "win32";
	const names = windows && !/\.[A-Za-z0-9]+$/.test(command) ? [`${command}.exe`] : [command];
	const pathValue = env.PATH ?? env.Path ?? "";
	for (const dir of pathValue.split(path.delimiter)) {
		if (!dir) continue;
		for (const name of names) {
			const candidate = path.join(dir, name);
			if (await isExecutableFile(candidate, platform)) {
				return { command, resolvedPath: candidate, source: "path" };
			}
		}
	}
	if (command === "agy") {
		for (const candidate of installCandidates(env, platform, homeDir)) {
			if (await isExecutableFile(candidate, platform)) {
				return { command, resolvedPath: candidate, source: "default-location" };
			}
		}
	}
	return missing;
}

/** Find the agy executable: an explicit path must exist; a bare name is searched on PATH and then in the
 *  installer's default location. Returns undefined when nothing is found. Only file-system lookups, no process. */
export async function findAgyCommand(
	command: string,
	env: Record<string, string | undefined> = process.env,
	platform: string = process.platform,
	homeDir: string = os.homedir(),
): Promise<string | undefined> {
	return (await inspectAgyCommand(command, env, platform, homeDir)).resolvedPath;
}

/** Like findAgyCommand, but returns the bare command when nothing is found so the spawn error names it (ENOENT). */
export async function resolveAgyCommand(
	command: string,
	env: Record<string, string | undefined> = process.env,
	platform: string = process.platform,
	homeDir: string = os.homedir(),
): Promise<string> {
	return (await findAgyCommand(command, env, platform, homeDir)) ?? command;
}
