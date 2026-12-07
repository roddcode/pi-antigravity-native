// Cross-process ownership of an agy conversation. A pooled session (fresh or resumed) that a resume record can point to
// is owned by exactly one pi process; another process that finds the record must replay instead of reattaching, or both
// would continue one agy conversation and each would answer with the other's turns in context.
//
// One file per conversation, `<dir>/<acpSessionId>.lock`, holding "<pid> <owner token>" (the token tells pools in one pi
// process apart, e.g. two runtimes of one account). The file is written complete under a temporary name and then
// hard-linked into place, which fails if a lock exists, so no reader ever sees a half-written lock. A lock whose pid is
// gone is taken over only by the holder of an exclusive takeover guard. Released when the session leaves the pool.

import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;
/** An unreadable or malformed lock younger than this is treated as held (a writer may be mid-way on an odd FS). */
const MALFORMED_GRACE_MS = 30_000;

function alive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export class ConversationLocks {
	readonly dir: string;
	readonly #pid: number;
	readonly #token = randomBytes(6).toString("hex");
	readonly #held = new Set<string>();
	readonly #isAlive: (pid: number) => boolean;

	/** `pid` and `isAlive` are test seams for a second pi process. */
	constructor(dir: string, pid = process.pid, isAlive: (pid: number) => boolean = alive) {
		this.dir = dir;
		this.#pid = pid;
		this.#isAlive = isAlive;
	}

	#file(id: string): string {
		return path.join(this.dir, `${id}.lock`);
	}

	/** Create the lock atomically: complete temp file, then link (EEXIST when held). */
	async #create(id: string): Promise<boolean> {
		const temp = path.join(this.dir, `${id}.${this.#token}.tmp`);
		await writeFile(temp, `${this.#pid} ${this.#token}`);
		try {
			await link(temp, this.#file(id));
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw error;
		} finally {
			await rm(temp, { force: true }).catch(() => undefined);
		}
	}

	/** Is the existing lock held by a live owner other than this pool? `undefined` = it is ours. A lock that vanished
	 *  between the failed create and this read counts as held (the caller does not claim it; the next turn retries). */
	async #heldByOther(id: string): Promise<boolean | undefined> {
		const file = this.#file(id);
		const text = await readFile(file, "utf8").catch(() => undefined);
		if (text === undefined) return true;
		const [pid, token] = (text ?? "").trim().split(/\s+/);
		if (token === this.#token) return undefined;
		const owner = Number(pid);
		if (!token || !Number.isInteger(owner) || owner <= 0) {
			const age = Date.now() - ((await stat(file).catch(() => undefined))?.mtimeMs ?? 0);
			return age < MALFORMED_GRACE_MS;
		}
		// Same pid with another token: another pool of this pi process, alive by definition.
		return owner === this.#pid || this.#isAlive(owner);
	}

	/** Take the conversation for this pool. True when this pool holds it (also when it already did). */
	async acquire(id: string): Promise<boolean> {
		if (!SESSION_ID.test(id)) return false;
		if (this.#held.has(id)) return true;
		try {
			await mkdir(this.dir, { recursive: true });
			if (await this.#create(id)) return this.#own(id);
			const other = await this.#heldByOther(id);
			if (other === undefined) return this.#own(id);
			if (other) return false;
			return await this.#takeOver(id);
		} catch {
			// The lock dir is unusable: be safe and do not claim the conversation (the caller replays).
			return false;
		}
	}

	#own(id: string): true {
		this.#held.add(id);
		return true;
	}

	/** Replace a stale lock. Only the holder of `<id>.lock.takeover` (created exclusively) may delete a lock, and a plain
	 *  create never deletes anything, so two processes can never both end up owning the conversation: if a plain create
	 *  slips in after the stale lock is removed, it wins and this takeover's own create fails. A guard left by a crashed
	 *  takeover is removed after MALFORMED_GRACE_MS. */
	async #takeOver(id: string): Promise<boolean> {
		const guard = `${this.#file(id)}.takeover`;
		const temp = path.join(this.dir, `${id}.${this.#token}.guard`);
		await writeFile(temp, `${this.#pid} ${this.#token}`);
		try {
			let taken = await link(temp, guard).then(() => true, () => false);
			if (!taken) {
				const age = Date.now() - ((await stat(guard).catch(() => undefined))?.mtimeMs ?? Date.now());
				if (age < MALFORMED_GRACE_MS) return false; // another process is taking it over right now
				await rm(guard, { force: true }).catch(() => undefined);
				taken = await link(temp, guard).then(() => true, () => false);
				if (!taken) return false;
			}
			try {
				// Re-judge under the guard: the lock may have been replaced by a live owner meanwhile.
				const other = await this.#heldByOther(id);
				if (other === undefined) return this.#own(id);
				if (other) return false;
				await rm(this.#file(id), { force: true });
				return (await this.#create(id)) ? this.#own(id) : false;
			} finally {
				await rm(guard, { force: true }).catch(() => undefined);
			}
		} finally {
			await rm(temp, { force: true }).catch(() => undefined);
		}
	}

	/** Give the conversation up (idempotent; only a lock this pool holds is removed). */
	async release(id: string): Promise<void> {
		if (!this.#held.delete(id)) return;
		if ((await this.#heldByOther(id)) !== undefined) return; // taken over meanwhile: not ours any more
		await rm(this.#file(id), { force: true }).catch(() => undefined);
	}

	async releaseAll(): Promise<void> {
		await Promise.all([...this.#held].map((id) => this.release(id)));
	}
}
