import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mapNativeCall } from "../src/native-tools.ts";

const PI_TOOLS = new Set(["read", "write", "edit", "bash", "ls", "grep", "find"]);

test("mapNativeCall: maps read_file, write_file, edit_file, run_command to Pi tools", () => {
	const read = mapNativeCall("read_file", { Path: "src/index.ts", StartLine: 1, EndLine: 20 }, PI_TOOLS);
	assert.ok(read);
	assert.equal(read.name, "read");
	assert.equal(read.arguments.path, "src/index.ts");

	const bash = mapNativeCall("run_command", { CommandLine: "echo hi" }, PI_TOOLS);
	assert.ok(bash);
	assert.equal(bash.name, "bash");
	assert.equal(bash.arguments.command, "echo hi");

	const write = mapNativeCall("write_file", { Path: "a.txt", Content: "hello" }, PI_TOOLS);
	assert.ok(write);
	assert.equal(write.name, "write");
	assert.equal(write.arguments.content, "hello");
});

test("mapNativeCall: rebases paths under bridge workDir to relative paths", () => {
	const workDir = path.resolve("C:/tmp/agy-work");
	const fileInWork = path.join(workDir, "src", "quota.ts");
	const mapped = mapNativeCall("read_file", { Path: fileInWork }, PI_TOOLS, workDir);
	assert.ok(mapped);
	assert.equal(mapped.name, "read");
	assert.equal(String(mapped.arguments.path).replace(/\\/g, "/"), "src/quota.ts");
});

test("mapNativeCall: returns undefined when target Pi tool is not active", () => {
	const mapped = mapNativeCall("run_command", { CommandLine: "rm -rf /" }, new Set(["read"]));
	assert.equal(mapped, undefined);
});
