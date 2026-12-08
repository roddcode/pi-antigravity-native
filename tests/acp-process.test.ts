import test from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { CLIENT_INFO } from "../src/acp/connection.ts";
import { PROCESS_KILL_TIMEOUT_MS, terminateProcessTree, type ProcessExec } from "../src/acp/process-tree.ts";

/** A ChildProcess that never truly exists: the POSIX branch and the stdio teardown only read these members. */
function fakeChild(pid = 4242): ChildProcess & { kills: NodeJS.Signals[] } {
	const kills: NodeJS.Signals[] = [];
	const child = {
		pid,
		exitCode: null,
		signalCode: null,
		kills,
		kill(signal: NodeJS.Signals): boolean {
			kills.push(signal);
			return true;
		},
		stdin: { destroy(): void {} },
		stdout: { destroy(): void {} },
		stderr: { destroy(): void {} },
	};
	return child as unknown as ChildProcess & { kills: NodeJS.Signals[] };
}

test("process tree: POSIX teardown signals the whole process group of a detached child", async () => {
	const child = fakeChild();
	const group: Array<[number, NodeJS.Signals]> = [];
	await terminateProcessTree(child, {
		platform: "linux",
		posixGroup: true,
		killProcess: (pid, signal) => group.push([pid, signal]),
	});
	// The negated PID is the process group both call sites spawn with `detached: true` on POSIX; a bare PID would leave
	// agy's helpers running.
	assert.deepEqual(group, [[-4242, "SIGTERM"]]);
	assert.deepEqual(child.kills, [], "a group teardown must not signal the root PID twice");
});

test("process tree: a non-detached POSIX child is still killed by its own PID", async () => {
	const child = fakeChild();
	let groupKills = 0;
	await terminateProcessTree(child, {
		platform: "linux",
		killProcess: () => {
			groupKills += 1;
		},
	});
	assert.deepEqual(child.kills, ["SIGTERM"]);
	assert.equal(groupKills, 0, "without a detached spawn the numeric PID names no group");
});

test("process tree: Windows keeps taskkill /T /F and ignores the POSIX group flag", async () => {
	const child = fakeChild();
	const commands: Array<{ file: string; args: string[]; timeoutMs: number }> = [];
	const exec: ProcessExec = async (file, args, timeoutMs) => {
		commands.push({ file, args, timeoutMs });
		return "";
	};
	let groupKills = 0;
	await terminateProcessTree(child, {
		platform: "win32",
		posixGroup: true,
		execTreeKill: exec,
		execIdentityQuery: exec,
		killProcess: () => {
			groupKills += 1;
		},
	});
	assert.deepEqual(commands, [
		{ file: "taskkill.exe", args: ["/pid", "4242", "/T", "/F"], timeoutMs: PROCESS_KILL_TIMEOUT_MS },
	]);
	assert.equal(groupKills, 0, "Windows must never signal a POSIX group");
	assert.deepEqual(child.kills, []);
});

test("ACP handshake: clientInfo.version is this package's own version", async () => {
	const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
	assert.equal(typeof pkg.version, "string");
	assert.equal(CLIENT_INFO.name, "pi-agy-bridge");
	assert.equal(CLIENT_INFO.version, pkg.version, "the advertised version must come from package.json");
});
