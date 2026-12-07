// A tiny persisted health hint (<home>/state.json).
//
// pi waits for the provider's availability `check` while it starts, so `check` must not start agy. Instead it
// consults this hint: when the last real use found agy logged out or too old, the models stay hidden for a few
// minutes; otherwise they are listed and the first real request does the handshake. The file is only a hint, never
// a source of truth: a missing or unreadable file means "no known problem".

import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";

export type UnusableKind = "auth" | "compat";

export interface BridgeState {
	unusable?: { at: number; kind: UnusableKind; message: string };
	/** The backend refused a session whose system prompt came through the append hook (RESOURCE_EXHAUSTED before any
	 *  output) and the same turn was served inline. Shared by every pi process (subagents too) so they start inline
	 *  instead of each spending a refused attempt; expires so the append hook is tried again. */
	/** Written by 0.1-0.4 (append-hook refusal); ignored since 0.5.0, which never uses the hook. */
	appendRefused?: { at: number; agyVersion?: string };
	lastOkAt?: number;
	agyVersion?: string;
}

const FILE = "state.json";

export async function readState(home: string): Promise<BridgeState> {
	let text: string;
	try {
		text = await readFile(path.join(home, FILE), "utf8");
	} catch {
		return {}; // no file yet (or unreadable): no known problem
	}
	try {
		const parsed: unknown = JSON.parse(text);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as BridgeState) : {};
	} catch {
		return {}; // corrupted hint: ignored, replaced on the next write
	}
}

export async function writeState(home: string, state: BridgeState): Promise<void> {
	await mkdir(home, { recursive: true });
	await writeFileAtomic(path.join(home, FILE), `${JSON.stringify(state, null, 2)}\n`);
}