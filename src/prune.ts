// Housekeeping for what this package's agy processes leave on disk. agy keeps every conversation since 1.5.15 (it used
// to prune beyond the 500 most recent), and the bridge opens a fresh agy conversation for every pi session, subagent
// and discovery check: measured 2026-11-28, 870 conversations and 647 MB in 7 days under one bridge home.
//
// Only paths inside an agy dir the bridge itself owns (`<home>/gemini`, `<home>/gemini-apikey`, and the same below
// `<home>/accounts/<id>/`) are touched, never `~/.gemini`. A conversation is removed only when it is older than the
// keep window AND no resume record points to it (resume reattaches exactly those). Per-start account logs of pi
// processes that are no longer running are removed after the same window. Files still open (Windows) are skipped.

import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export interface PruneResult {
	conversations: number;
	files: number;
	bytes: number;
}

const SESSION_FILE = /^([A-Za-z0-9-]{8,64})(\.db(?:-wal|-shm)?|\.pbtxt|\.pb)$/;
const ACCOUNT_LOG = /^acp-(\d+)(?:-[a-z0-9]+|\.prev)?\.log$/;

/** Conversation ids that resume records next to `geminiDir` still reference (`<geminiDir>.resume.json`). Undefined when
 *  the file exists but cannot be read or parsed (locked mid-rename, corrupt): the caller then deletes nothing there. */
async function recordedSessions(geminiDir: string): Promise<Set<string> | undefined> {
	const file = path.join(path.dirname(geminiDir), `${path.basename(geminiDir)}.resume.json`);
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? new Set() : undefined;
	}
	try {
		const parsed = JSON.parse(text) as { sessions?: Record<string, { acpSessionId?: unknown }> };
		return new Set(Object.values(parsed.sessions ?? {}).flatMap((r) => (typeof r?.acpSessionId === "string" ? [r.acpSessionId] : [])));
	} catch {
		return undefined;
	}
}

async function entries(dir: string): Promise<string[]> {
	return readdir(dir).catch(() => [] as string[]);
}

async function sizeOf(target: string): Promise<{ bytes: number; files: number; mtimeMs: number } | undefined> {
	const info = await stat(target).catch(() => undefined);
	if (!info) return undefined;
	if (!info.isDirectory()) return { bytes: info.size, files: 1, mtimeMs: info.mtimeMs };
	let bytes = 0;
	let files = 0;
	// Activity is the newest FILE inside; a directory's own mtime changes when anything is listed or created in it.
	let mtimeMs = 0;
	for (const name of await entries(target)) {
		const child = await sizeOf(path.join(target, name));
		if (!child) continue;
		bytes += child.bytes;
		files += child.files;
		mtimeMs = Math.max(mtimeMs, child.mtimeMs);
	}
	return { bytes, files, mtimeMs: files > 0 ? mtimeMs : info.mtimeMs };
}

async function remove(target: string, result: PruneResult): Promise<boolean> {
	const size = await sizeOf(target);
	if (!size) return false;
	try {
		await rm(target, { recursive: true, force: true });
	} catch {
		return false; // still open (an agy process using it): try again next time
	}
	result.files += size.files;
	result.bytes += size.bytes;
	return true;
}

/** Remove old, unreferenced conversations of one bridge-owned agy dir. `now` and `alive` are test seams. */
export async function pruneGeminiDir(geminiDir: string, keepMs: number, now = Date.now(), result: PruneResult = { conversations: 0, files: 0, bytes: 0 }): Promise<PruneResult> {
	if (keepMs <= 0) return result;
	const root = path.join(geminiDir, "antigravity-cli");
	const keep = await recordedSessions(geminiDir);
	if (!keep) return result;
	const cutoff = now - keepMs;
	const locksDir = path.join(path.dirname(geminiDir), `${path.basename(geminiDir)}.locks`);
	// The newest activity of a conversation over all of its files decides; any recent file keeps the whole set.
	const groups = new Map<string, string[]>();
	const add = (id: string, target: string): void => {
		const list = groups.get(id) ?? [];
		list.push(target);
		groups.set(id, list);
	};
	for (const sub of ["conversations", "annotations", "implicit"]) {
		for (const name of await entries(path.join(root, sub))) {
			const match = SESSION_FILE.exec(name);
			if (match) add(match[1] as string, path.join(root, sub, name));
		}
	}
	for (const name of await entries(path.join(root, "brain"))) {
		if (/^[A-Za-z0-9-]{8,64}$/.test(name)) add(name, path.join(root, "brain", name));
	}
	for (const [id, targets] of groups) {
		if (keep.has(id)) continue;
		const sizes = await Promise.all(targets.map((target) => sizeOf(target)));
		const newest = Math.max(0, ...sizes.map((size) => size?.mtimeMs ?? 0));
		if (newest === 0 || newest >= cutoff) continue;
		// The database first: if it is still open, keep everything of that conversation.
		const ordered = [...targets].sort((a, b) => Number(b.endsWith(".db")) - Number(a.endsWith(".db")));
		let removed = 0;
		for (const target of ordered) {
			if (await remove(target, result)) removed += 1;
			else if (target.endsWith(".db")) break;
		}
		if (removed > 0) {
			result.conversations += 1;
			// A lock left by a crashed process whose pid was reused would otherwise outlive its conversation.
			await rm(path.join(locksDir, `${id}.lock`), { force: true }).catch(() => undefined);
		}
	}
	// Locks of conversations that no longer exist at all (pruned earlier, deleted by hand).
	for (const name of await entries(locksDir)) {
		const id = name.replace(/\.lock$/, "");
		if (name.endsWith(".lock") && !groups.has(id)) {
			const size = await sizeOf(path.join(locksDir, name));
			if (size && size.mtimeMs < cutoff) await remove(path.join(locksDir, name), result);
		}
	}
	// agy's own server logs (one per process start).
	for (const name of await entries(path.join(root, "log"))) {
		const target = path.join(root, "log", name);
		const size = await sizeOf(target);
		if (size && size.mtimeMs < cutoff) await remove(target, result);
	}
	return result;
}

/** How often one bridge home is pruned at most, across all pi processes (subagents start many). */
export const PRUNE_EVERY_MS = 6 * 60 * 60_000;

/** Claim the shared prune throttle for `now`. `writeFile` with `wx` is the atomic test-and-set here: an existing stamp
 *  younger than PRUNE_EVERY_MS means another pi process is pruning (or just did), so this one must not walk too. An
 *  older stamp was left by a process that died mid-walk; it is dropped and claimed once more, so an abandoned stamp
 *  cannot stop pruning forever. */
async function claimStamp(stamp: string, now: number): Promise<boolean> {
	const create = (): Promise<void> => writeFile(stamp, "", { flag: "wx" });
	try {
		await create();
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const last = (await stat(stamp).catch(() => undefined))?.mtimeMs ?? 0;
	if (now - last < PRUNE_EVERY_MS) return false;
	await rm(stamp, { force: true }).catch(() => undefined);
	try {
		await create();
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; // another process won the race and is pruning
		throw error;
	}
}

/** Prune `home` unless another pi process holds the throttle (`<home>/prune.stamp`). The stamp is written after the
 *  walk, so a walk that fails drops its claim and the next run retries instead of waiting PRUNE_EVERY_MS. Never throws. */
export async function pruneIfDue(
	home: string,
	keepMs: number,
	log: (message: string) => void = () => undefined,
	now = Date.now(),
	walk: (home: string, keepMs: number, now: number) => Promise<PruneResult> = pruneHome,
): Promise<PruneResult | undefined> {
	if (keepMs <= 0) return undefined;
	const stamp = path.join(home, "prune.stamp");
	try {
		await mkdir(home, { recursive: true });
		if (!(await claimStamp(stamp, now))) return undefined;
	} catch (error) {
		log(`prune: failed (${error instanceof Error ? error.message : String(error)})`);
		return undefined;
	}
	try {
		const result = await walk(home, keepMs, now);
		await writeFile(stamp, new Date(now).toISOString());
		if (result.files > 0) log(`prune: removed ${result.conversations} old agy conversations, ${result.files} files, ${Math.round(result.bytes / 1024 / 1024)} MB`);
		return result;
	} catch (error) {
		await rm(stamp, { force: true }).catch(() => undefined);
		log(`prune: failed (${error instanceof Error ? error.message : String(error)})`);
		return undefined;
	}
}

function pidAlive(pid: number): boolean {
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Prune every bridge-owned agy dir under `home`: the default account's and each extra account's (Google login and
 *  API-key dirs alike), plus per-start account logs of pi processes that are gone. */
export async function pruneHome(home: string, keepMs: number, now = Date.now(), alive: (pid: number) => boolean = pidAlive): Promise<PruneResult> {
	const result: PruneResult = { conversations: 0, files: 0, bytes: 0 };
	if (keepMs <= 0) return result;
	const cutoff = now - keepMs;
	const roots = [home, ...(await entries(path.join(home, "accounts"))).map((id) => path.join(home, "accounts", id))];
	for (const root of roots) {
		for (const dir of ["gemini", "gemini-apikey"]) {
			const geminiDir = path.join(root, dir);
			if ((await stat(geminiDir).catch(() => undefined))?.isDirectory()) await pruneGeminiDir(geminiDir, keepMs, now, result);
		}
		if (root === home) continue;
		for (const name of await entries(root)) {
			const match = ACCOUNT_LOG.exec(name);
			if (!match || alive(Number(match[1]))) continue;
			const target = path.join(root, name);
			const size = await sizeOf(target);
			if (size && size.mtimeMs < cutoff) await remove(target, result);
		}
	}
	return result;
}
