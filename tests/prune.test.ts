import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PRUNE_EVERY_MS, pruneIfDue } from "../src/prune.ts";

const KEEP = 24 * 60 * 60_000;
const empty = { conversations: 0, files: 0, bytes: 0 };

async function withHome(fn: (home: string) => Promise<void>): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-prune-test-"));
	try {
		await fn(home);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

test("pruneIfDue: two concurrent runs never walk the same home at once", async () => {
	await withHome(async (home) => {
		let walks = 0;
		const walk = async () => {
			walks += 1;
			return empty;
		};
		const now = Date.now();
		const results = await Promise.all([
			pruneIfDue(home, KEEP, () => undefined, now, walk),
			pruneIfDue(home, KEEP, () => undefined, now, walk),
		]);
		assert.equal(walks, 1, "exactly one run may claim the throttle; the other must skip as 'another process is pruning'");
		assert.equal(results.filter((result) => result !== undefined).length, 1);
	});
});

test("pruneIfDue: a failed walk leaves no stamp, so the next run retries instead of waiting the throttle", async () => {
	await withHome(async (home) => {
		const stamp = path.join(home, "prune.stamp");
		const now = Date.now();
		let attempts = 0;
		const walk = async () => {
			attempts += 1;
			if (attempts === 1) throw new Error("a lock file was still open");
			return empty;
		};
		assert.equal(await pruneIfDue(home, KEEP, () => undefined, now, walk), undefined);
		assert.equal(await stat(stamp).catch(() => undefined), undefined, "the failed claim must be dropped, not stamped");
		const retried = await pruneIfDue(home, KEEP, () => undefined, now + 1000, walk);
		assert.ok(retried, "the next run must walk again");
		assert.equal(attempts, 2);
	});
});

test("pruneIfDue: a stamp younger than PRUNE_EVERY_MS keeps the walk away", async () => {
	await withHome(async (home) => {
		await writeFile(path.join(home, "prune.stamp"), new Date().toISOString());
		let walked = false;
		const result = await pruneIfDue(home, KEEP, () => undefined, Date.now(), async () => {
			walked = true;
			return empty;
		});
		assert.equal(result, undefined);
		assert.equal(walked, false);
	});
});

test("pruneIfDue: an abandoned stamp older than the throttle still prunes", async () => {
	await withHome(async (home) => {
		const stamp = path.join(home, "prune.stamp");
		await writeFile(stamp, new Date().toISOString());
		const old = (Date.now() - PRUNE_EVERY_MS - 60_000) / 1000;
		await utimes(stamp, old, old);
		const now = Date.now();
		const result = await pruneIfDue(home, KEEP, () => undefined, now, async () => empty);
		assert.ok(result, "a stamp from a run that died must not stop pruning forever");
		assert.equal(await readFile(stamp, "utf8"), new Date(now).toISOString(), "the successful walk stamps its own time");
	});
});
