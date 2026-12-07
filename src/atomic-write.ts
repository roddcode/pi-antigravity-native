// Atomic file replacement that survives concurrent writers on Windows.
//
// write temp + rename is atomic, but on Windows a rename onto a file that another writer is replacing (or that is
// momentarily open) fails with EPERM/EACCES/EBUSY. Those are transient, so retry with a short backoff; and when the
// goal is "this file has this content" (idempotent staging), another writer having produced it counts as success.

import { randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";

const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY"]);
const ATTEMPTS = 6;

async function readOrUndefined(file: string): Promise<string | undefined> {
	for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
		try {
			return await readFile(file, "utf8");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (code === "ENOENT") return undefined;
			if (!TRANSIENT.has(code) || attempt === ATTEMPTS - 1) throw error;
			await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
		}
	}
	return undefined;
}

/** Replace `file` with `content` atomically. With `onlyIfDifferent`, an existing identical file is left alone. */
export async function writeFileAtomic(file: string, content: string, options: { onlyIfDifferent?: boolean } = {}): Promise<void> {
	let lastError: unknown;
	for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
		if (options.onlyIfDifferent && (await readOrUndefined(file)) === content) return;
		const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
		await writeFile(temp, content, "utf8");
		try {
			await rename(temp, file);
			return;
		} catch (error) {
			lastError = error;
			await rm(temp, { force: true }).catch(() => undefined);
			if (!TRANSIENT.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
			await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
		}
	}
	// Another writer may have won the race with the very content we wanted.
	if (options.onlyIfDifferent && (await readOrUndefined(file)) === content) return;
	throw lastError;
}