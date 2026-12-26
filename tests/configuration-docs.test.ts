import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("every PI_AGY_* variable the code reads is in docs/CONFIGURATION.md", async () => {
	const docs = await readFile(path.join(ROOT, "docs", "CONFIGURATION.md"), "utf8");
	const files = (await readdir(path.join(ROOT, "src"), { recursive: true })).filter((file) => file.endsWith(".ts"));
	const names = new Set<string>();
	for (const file of files) {
		for (const [name] of (await readFile(path.join(ROOT, "src", file), "utf8")).matchAll(/PI_AGY_[A-Z_]+/g)) names.add(name);
	}
	assert.ok(names.size > 20);
	assert.deepEqual([...names].filter((name) => !docs.includes(name)), []);
});
