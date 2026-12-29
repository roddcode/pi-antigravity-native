import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	commandSourceLabel,
	findAgyCommand,
	inspectAgyCommand,
	installCandidates,
	resolveAgyCommand,
} from "../src/acp/command.ts";

async function withTempDir(run: (root: string) => Promise<void>): Promise<void> {
	const root = await mkdtemp(path.join(os.tmpdir(), "agy-command-test-"));
	try {
		await run(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("command: installCandidates lists standard installer locations in lookup order per OS", () => {
	const home = path.join(os.tmpdir(), "agy-home-check");
	const local = path.join(home, "LocalAppData");
	assert.deepEqual(installCandidates({ LOCALAPPDATA: local }, "win32", home), [path.join(local, "agy", "bin", "agy.exe")]);
	assert.deepEqual(installCandidates({}, "win32", home), [path.join(home, "AppData", "Local", "agy", "bin", "agy.exe")]);
	assert.deepEqual(installCandidates({}, "darwin", home), [
		path.join(home, ".local", "bin", "agy"),
		"/opt/homebrew/bin/agy",
		"/usr/local/bin/agy",
	]);
	for (const platform of ["linux", "freebsd"]) {
		assert.deepEqual(installCandidates({}, platform, home), [
			path.join(home, ".local", "bin", "agy"),
			"/usr/local/bin/agy",
			"/usr/bin/agy",
		]);
	}
});

test("command: commandSourceLabel renders the resolved source for setup and doctor", () => {
	assert.equal(commandSourceLabel("explicit"), "explicit");
	assert.equal(commandSourceLabel("path"), "PATH");
	assert.equal(commandSourceLabel("default-location"), "default location");
	assert.equal(commandSourceLabel("missing"), "not found");
});

test("command: inspectAgyCommand distinguishes explicit, PATH, default location and missing", async () => {
	await withTempDir(async (root) => {
		const explicit = path.join(root, "custom-agy");
		await writeFile(explicit, "");
		await chmod(explicit, 0o755);
		assert.deepEqual(await inspectAgyCommand(explicit, {}, process.platform, root), {
			command: explicit,
			resolvedPath: explicit,
			source: "explicit",
		});
		assert.equal(await findAgyCommand(explicit, {}, process.platform, root), explicit);
		assert.equal(await resolveAgyCommand(explicit, {}, process.platform, root), explicit);

		const missing = path.join(root, "missing-agy");
		assert.deepEqual(await inspectAgyCommand(missing, {}, process.platform, root), {
			command: missing,
			resolvedPath: undefined,
			source: "missing",
		});
		assert.equal(await findAgyCommand(missing, {}, process.platform, root), undefined);
		assert.equal(await resolveAgyCommand(missing, {}, process.platform, root), missing);

		const bin = path.join(root, "bin");
		await mkdir(bin, { recursive: true });
		const onPath = path.join(bin, process.platform === "win32" ? "agy.exe" : "agy");
		await writeFile(onPath, "");
		await chmod(onPath, 0o755);
		const env = { PATH: bin };
		assert.deepEqual(await inspectAgyCommand("agy", env, process.platform, root), {
			command: "agy",
			resolvedPath: onPath,
			source: "path",
		});
		assert.equal(await findAgyCommand("agy", env, process.platform, root), onPath);
		assert.equal(await resolveAgyCommand("agy", env, process.platform, root), onPath);

		const home = path.join(root, "home");
		const defaultFile = path.join(home, ".local", "bin", "agy");
		await mkdir(path.dirname(defaultFile), { recursive: true });
		await writeFile(defaultFile, "");
		await chmod(defaultFile, 0o755);
		assert.deepEqual(await inspectAgyCommand("agy", { PATH: "" }, "linux", home), {
			command: "agy",
			resolvedPath: defaultFile,
			source: "default-location",
		});
		assert.deepEqual(
			await inspectAgyCommand("agy", { PATH: "" }, "darwin", home),
			{ command: "agy", resolvedPath: defaultFile, source: "default-location" },
			"darwin user-local install keeps priority over system-wide installer paths",
		);

		const winLocal = path.join(root, "LocalAppData");
		const winAgy = path.join(winLocal, "agy", "bin", "agy.exe");
		await mkdir(path.dirname(winAgy), { recursive: true });
		await writeFile(winAgy, "");
		assert.deepEqual(await inspectAgyCommand("agy", { PATH: "", LOCALAPPDATA: winLocal }, "win32", path.join(root, "win-home")), {
			command: "agy",
			resolvedPath: winAgy,
			source: "default-location",
		});
	});
});

test("command: inspectAgyCommand rejects directories named like the executable", async () => {
	await withTempDir(async (root) => {
		const bin = path.join(root, "bin");
		// A non-`agy` command name keeps this PATH-only rejection isolated from any host default-location install.
		const command = "agy-directory-test";
		const dirName = process.platform === "win32" ? `${command}.exe` : command;
		const directoryOnPath = path.join(bin, dirName);
		await mkdir(directoryOnPath, { recursive: true });
		assert.deepEqual(await inspectAgyCommand(command, { PATH: bin }, process.platform, path.join(root, "home")), {
			command,
			resolvedPath: undefined,
			source: "missing",
		});
		assert.deepEqual(await inspectAgyCommand(directoryOnPath, {}, process.platform, root), {
			command: directoryOnPath,
			resolvedPath: undefined,
			source: "missing",
		});

		const emptyBin = path.join(root, "empty-bin");
		await mkdir(emptyBin, { recursive: true });
		assert.deepEqual(await inspectAgyCommand(command, { PATH: emptyBin }, process.platform, path.join(root, "home")), {
			command,
			resolvedPath: undefined,
			source: "missing",
		});

		const local = path.join(root, "LocalAppData");
		const directoryAtDefault = path.join(local, "agy", "bin", "agy.exe");
		await mkdir(directoryAtDefault, { recursive: true });
		assert.deepEqual(
			await inspectAgyCommand("agy", { PATH: "", LOCALAPPDATA: local }, "win32", path.join(root, "win-home")),
			{ command: "agy", resolvedPath: undefined, source: "missing" },
		);
	});
});

test("command: win32 bare lookup uses agy.exe and does not match an extensionless file", async () => {
	await withTempDir(async (root) => {
		const bin = path.join(root, "bin");
		await mkdir(bin, { recursive: true });
		await writeFile(path.join(bin, "agy"), "");
		await chmod(path.join(bin, "agy"), 0o755);
		assert.deepEqual(await inspectAgyCommand("agy", { PATH: bin }, "win32", path.join(root, "home")), {
			command: "agy",
			resolvedPath: undefined,
			source: "missing",
		});
		await writeFile(path.join(bin, "agy.exe"), "");
		assert.deepEqual(await inspectAgyCommand("agy", { PATH: bin }, "win32", path.join(root, "home")), {
			command: "agy",
			resolvedPath: path.join(bin, "agy.exe"),
			source: "path",
		});
	});
});

test("command: POSIX lookup rejects a non-executable file", { skip: process.platform === "win32" }, async () => {
	await withTempDir(async (root) => {
		// A non-`agy` command name avoids falling through to a real host /usr/local/bin/agy or /opt/homebrew/bin/agy.
		const command = "agy-custom-test";
		const file = path.join(root, command);
		await writeFile(file, "");
		await chmod(file, 0o644);
		assert.deepEqual(await inspectAgyCommand(command, { PATH: root }, "linux", path.join(root, "home")), {
			command,
			resolvedPath: undefined,
			source: "missing",
		});
	});
});
