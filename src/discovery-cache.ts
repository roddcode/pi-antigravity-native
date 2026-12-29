// Last-good ACP discovery cache and a cross-process lock that coordinates it.
//
// Discovery is one `agy acp` handshake plus a throwaway `session/new`. A cold handshake takes seconds and is the same
// for every Pi process sharing PI_AGY_HOME, so the successful `Discovery` is persisted atomically and keyed by account,
// sign-in mode and command. A fresh entry lets a new Pi profile show its models synchronously without spawning agy, and
// concurrent processes coordinate one handshake: the holder writes the cache before releasing its lock, waiters adopt
// that cache once the lock is gone, and a dead holder's lock is taken over under an exclusive guard.
//
// Lock file mechanics match conversation-lock.ts: the lock is written under a temp name and hard-linked into place
// (EEXIST when held), holds "<pid> <token>", and only the owner token may delete it.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { link, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { accountPaths, DEFAULT_ACCOUNT, type AuthMode } from "./accounts.ts";
import { writeFileAtomic } from "./atomic-write.ts";
import type { Discovery } from "./session-pool.ts";

export const DISCOVERY_CACHE_VERSION = 1;
/** A persisted catalog is reused for 24 h; force discovery always bypasses it. */
export const DISCOVERY_CACHE_FRESH_MS = 24 * 60 * 60 * 1_000;
/** An unreadable or malformed lock younger than this is treated as held (a writer may be mid-way on an odd FS). */
const MALFORMED_GRACE_MS = 30_000;
const CACHE_FILE = "discovery-cache.json";
const LOCK_FILE = "discovery.lock";

export interface DiscoveryCacheKey {
	accountId: string;
	authMode: AuthMode;
	command: string;
}

export interface DiscoveryCacheEntry {
	version: typeof DISCOVERY_CACHE_VERSION;
	accountId: string;
	authMode: AuthMode;
	command: string;
	updatedAt: number;
	discovery: Discovery;
}

export interface DiscoveryCacheReadOptions {
	now?: number;
	maxAgeMs?: number;
}

/** The default account keeps its state directly under PI_AGY_HOME; extras live in their own account folder. */
export function discoveryStateDir(home: string, accountId: string): string {
	return accountId === DEFAULT_ACCOUNT ? home : accountPaths(home, accountId).root;
}

export function discoveryCacheFile(home: string, accountId: string): string {
	return path.join(discoveryStateDir(home, accountId), CACHE_FILE);
}

export function discoveryLockFile(dir: string): string {
	return path.join(dir, LOCK_FILE);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const optionalStrings = (record: Record<string, unknown>, fields: readonly string[]): boolean =>
	fields.every((field) => record[field] === undefined || typeof record[field] === "string");

/** Nested `options` can group choices recursively; every level must be an object with string text. */
function isConfigOptionValue(raw: unknown): boolean {
	if (!isRecord(raw)) return false;
	if (!optionalStrings(raw, ["value", "name"])) return false;
	if (raw.options === undefined) return true;
	return Array.isArray(raw.options) && raw.options.every(isConfigOptionValue);
}

function isConfigOption(raw: unknown): boolean {
	if (!isRecord(raw)) return false;
	if (!optionalStrings(raw, ["id", "type", "name"])) return false;
	if (raw.currentValue !== undefined && typeof raw.currentValue !== "string" && typeof raw.currentValue !== "boolean") return false;
	if (raw.options === undefined) return true;
	return Array.isArray(raw.options) && raw.options.every(isConfigOptionValue);
}

function isModels(raw: unknown): boolean {
	if (!isRecord(raw)) return false;
	if (!optionalStrings(raw, ["currentModelId"])) return false;
	if (raw.availableModels === undefined) return true;
	return (
		Array.isArray(raw.availableModels) &&
		raw.availableModels.every((model) => isRecord(model) && optionalStrings(model, ["modelId", "name"]))
	);
}

function parseCachedDiscovery(
	raw: unknown,
	key: DiscoveryCacheKey,
	options: DiscoveryCacheReadOptions = {},
): Discovery | undefined {
	if (!isRecord(raw)) return undefined;
	const entry = raw;
	if (entry.version !== DISCOVERY_CACHE_VERSION) return undefined;
	if (entry.accountId !== key.accountId) return undefined;
	if (entry.authMode !== key.authMode) return undefined;
	if (entry.command !== key.command) return undefined;
	if (typeof entry.updatedAt !== "number" || !Number.isFinite(entry.updatedAt)) return undefined;
	const now = options.now ?? Date.now();
	const maxAge = options.maxAgeMs ?? DISCOVERY_CACHE_FRESH_MS;
	if (now - entry.updatedAt >= maxAge) return undefined;
	const discovery = entry.discovery;
	if (!isRecord(discovery)) return undefined;
	if (!Array.isArray(discovery.configOptions) || !discovery.configOptions.every(isConfigOption)) return undefined;
	if (typeof discovery.at !== "number" || !Number.isFinite(discovery.at)) return undefined;
	for (const field of ["init", "models", "meta"] as const) {
		const nested = discovery[field];
		if (nested !== undefined && (typeof nested !== "object" || nested === null || Array.isArray(nested))) return undefined;
	}
	if (discovery.models !== undefined && !isModels(discovery.models)) return undefined;
	return entry.discovery as Discovery;
}

/** Fast synchronous read for provider registration on a warm PI_AGY_HOME. Never throws. */
export function readCachedDiscoverySync(
	home: string,
	key: DiscoveryCacheKey,
	options: DiscoveryCacheReadOptions = {},
): Discovery | undefined {
	try {
		const text = readFileSync(discoveryCacheFile(home, key.accountId), "utf8");
		return parseCachedDiscovery(JSON.parse(text), key, options);
	} catch {
		return undefined;
	}
}

export async function readCachedDiscovery(
	home: string,
	key: DiscoveryCacheKey,
	options: DiscoveryCacheReadOptions = {},
): Promise<Discovery | undefined> {
	try {
		const text = await readFile(discoveryCacheFile(home, key.accountId), "utf8");
		return parseCachedDiscovery(JSON.parse(text), key, options);
	} catch {
		return undefined;
	}
}

export async function writeCachedDiscovery(home: string, key: DiscoveryCacheKey, discovery: Discovery): Promise<void> {
	const file = discoveryCacheFile(home, key.accountId);
	await mkdir(path.dirname(file), { recursive: true });
	const entry: DiscoveryCacheEntry = {
		version: DISCOVERY_CACHE_VERSION,
		accountId: key.accountId,
		authMode: key.authMode,
		command: key.command,
		updatedAt: Date.now(),
		discovery,
	};
	await writeFileAtomic(file, `${JSON.stringify(entry)}\n`);
}

export async function clearCachedDiscovery(home: string, accountId: string): Promise<void> {
	await rm(discoveryCacheFile(home, accountId), { force: true });
}

export interface DiscoveryLockOptions {
	/** Test seams for another process. */
	pid?: number;
	token?: string;
	isAlive?: (pid: number) => boolean;
	signal?: AbortSignal;
}

export interface DiscoveryLockHandle {
	readonly file: string;
	readonly token: string;
	release(): Promise<void>;
}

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

/** Try once to hold the discovery lock for `dir`. Returns undefined when another live owner holds it. */
export async function acquireDiscoveryLock(
	dir: string,
	options: DiscoveryLockOptions = {},
): Promise<DiscoveryLockHandle | undefined> {
	const pid = options.pid ?? process.pid;
	const token = options.token ?? randomBytes(6).toString("hex");
	const isAlive = options.isAlive ?? alive;
	const file = discoveryLockFile(dir);

	const state = async (): Promise<"ours" | "held" | "stale" | "missing"> => {
		let text: string;
		try {
			text = await readFile(file, "utf8");
		} catch {
			return "missing";
		}
		const [rawPid, rawToken] = text.trim().split(/\s+/);
		if (rawToken === token) return "ours";
		const owner = Number(rawPid);
		if (!rawToken || !Number.isInteger(owner) || owner <= 0) {
			const age = Date.now() - ((await stat(file).catch(() => undefined))?.mtimeMs ?? 0);
			return age < MALFORMED_GRACE_MS ? "held" : "stale";
		}
		return owner === pid || isAlive(owner) ? "held" : "stale";
	};

	const create = async (): Promise<boolean> => {
		const temp = path.join(dir, `discovery.${token}.tmp`);
		await writeFile(temp, `${pid} ${token}`);
		try {
			await link(temp, file);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw error;
		} finally {
			await rm(temp, { force: true }).catch(() => undefined);
		}
	};

	const handle: DiscoveryLockHandle = {
		file,
		token,
		release: async () => {
			try {
				const text = await readFile(file, "utf8");
				const [, rawToken] = text.trim().split(/\s+/);
				if (rawToken !== token) return; // taken over meanwhile: not ours any more
				await rm(file, { force: true });
			} catch {
				// Missing or unreadable: nothing of ours to remove.
			}
		},
	};

	try {
		if (options.signal?.aborted) return undefined;
		await mkdir(dir, { recursive: true });
		if (await create()) return handle;
		const current = await state();
		if (current === "ours") return handle;
		if (current === "missing") return (await create()) ? handle : undefined;
		if (current === "held") return undefined;

		// Stale owner: replace the lock only under an exclusively created takeover guard, and re-judge under it.
		const guard = `${file}.takeover`;
		const guardTemp = path.join(dir, `discovery.${token}.guard`);
		await writeFile(guardTemp, `${pid} ${token}`);
		try {
			let guarded = await link(guardTemp, guard).then(
				() => true,
				() => false,
			);
			if (!guarded) {
				const age = Date.now() - ((await stat(guard).catch(() => undefined))?.mtimeMs ?? Date.now());
				if (age < MALFORMED_GRACE_MS) return undefined; // another process is taking it over right now
				await rm(guard, { force: true }).catch(() => undefined);
				guarded = await link(guardTemp, guard).then(
					() => true,
					() => false,
				);
				if (!guarded) return undefined;
			}
			try {
				const again = await state();
				if (again === "ours") return handle;
				if (again === "held") return undefined;
				if (again === "stale") await rm(file, { force: true }).catch(() => undefined);
				return (await create()) ? handle : undefined;
			} finally {
				await rm(guard, { force: true }).catch(() => undefined);
			}
		} finally {
			await rm(guardTemp, { force: true }).catch(() => undefined);
		}
	} catch {
		// An unusable lock directory must not prevent a caller from proceeding with its own discovery.
		return undefined;
	}
}

/** Run `run` under the discovery lock; `{ acquired: false }` when another live owner holds it. */
export async function withDiscoveryLock<T>(
	dir: string,
	run: () => Promise<T> | T,
	options: DiscoveryLockOptions = {},
): Promise<{ acquired: true; value: T } | { acquired: false }> {
	const handle = await acquireDiscoveryLock(dir, options);
	if (!handle) return { acquired: false };
	try {
		return { acquired: true, value: await run() };
	} finally {
		await handle.release();
	}
}
