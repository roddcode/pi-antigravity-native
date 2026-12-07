// Locate the agy executable without a shell and without blocking the event loop.

import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const isWindows = process.platform === "win32";

async function exists(file: string): Promise<boolean> {
	try {
		await access(file);
		return true;
	} catch {
		return false;
	}
}

/** Default install locations of the official agy installer. */
function installCandidates(env: Record<string, string | undefined>): string[] {
	if (isWindows) {
		const local = env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
		return [path.join(local, "agy", "bin", "agy.exe")];
	}
	return [path.join(os.homedir(), ".local", "bin", "agy"), "/usr/local/bin/agy"];
}

/** Find the agy executable: an explicit path must exist; a bare name is searched on PATH and then in the
 *  installer's default location. Returns undefined when nothing is found. Only file-system lookups, no process. */
export async function findAgyCommand(
	command: string,
	env: Record<string, string | undefined> = process.env,
): Promise<string | undefined> {
	if (command.includes("/") || command.includes("\\")) return (await exists(command)) ? command : undefined;
	const names = isWindows && !/\.[A-Za-z0-9]+$/.test(command) ? [`${command}.exe`] : [command];
	const pathValue = env.PATH ?? env.Path ?? "";
	for (const dir of pathValue.split(path.delimiter)) {
		if (!dir) continue;
		for (const name of names) {
			const candidate = path.join(dir, name);
			if (await exists(candidate)) return candidate;
		}
	}
	if (command === "agy") {
		for (const candidate of installCandidates(env)) {
			if (await exists(candidate)) return candidate;
		}
	}
	return undefined;
}

/** Like findAgyCommand, but returns the bare command when nothing is found so the spawn error names it (ENOENT). */
export async function resolveAgyCommand(
	command: string,
	env: Record<string, string | undefined> = process.env,
): Promise<string> {
	return (await findAgyCommand(command, env)) ?? command;
}
