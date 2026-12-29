import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { isBlockedOrchestrationTool, mapNativeCall } from "../src/native-tools.ts";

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

test("mapNativeCall: invoke_subagent maps to Pi Agent in the foreground with a bounded description", () => {
	const tools = new Set([...PI_TOOLS, "Agent"]);
	const mapped = mapNativeCall("invoke_subagent", { Prompt: "Review this patch", Role: "reviewer", TypeName: "self" }, tools);
	assert.deepEqual(mapped, {
		name: "Agent",
		arguments: {
			subagent_type: "general-purpose",
			prompt: "Review this patch",
			description: "reviewer",
			run_in_background: false,
		},
	});
	const custom = mapNativeCall("invoke_subagent", { Prompt: "Do it", TypeName: "second_opinion" }, tools);
	assert.equal(custom?.arguments.subagent_type, "second_opinion");
	assert.equal(custom?.arguments.description, "Do it");
	assert.equal(mapNativeCall("invoke_subagent", { Prompt: "Do it" }, PI_TOOLS), undefined, "needs the Agent tool");
});

test("mapNativeCall: Agent mapping follows the advertised name, not the Agent schema", () => {
	const advertised = new Set(["read", "bash", "Agent"]);
	const mapped = mapNativeCall("invoke_subagent", { Prompt: "Inspect the tree", Description: "short task" }, advertised);
	assert.equal(mapped?.name, "Agent");
	assert.equal(mapped?.arguments.prompt, "Inspect the tree");
	assert.equal(mapNativeCall("invoke_subagent", { Prompt: "Inspect" }, new Set(["read", "bash"])), undefined);
});

test("mapNativeCall: maps multi-hunk Edits and refuses lossy write/edit variants", () => {
	const multi = mapNativeCall(
		"edit_file",
		{
			Path: "src/a.ts",
			Edits: [
				{ Target: "old1", Replacement: "new1" },
				{ Target: "old2", Replacement: "new2" },
			],
		},
		PI_TOOLS,
	);
	assert.deepEqual(multi?.arguments, {
		path: "src/a.ts",
		edits: [
			{ oldText: "old1", newText: "new1" },
			{ oldText: "old2", newText: "new2" },
		],
	});
	assert.equal(mapNativeCall("write_file", { Path: "a.txt", Content: "more", Append: true }, PI_TOOLS), undefined);
	assert.equal(mapNativeCall("write_file", { Path: "a.txt", Content: "more", Append: "false" }, PI_TOOLS)?.name, "write");
	assert.equal(mapNativeCall("edit_file", { Path: "a.ts", Target: "x", Replacement: "y", AllowMultiple: true }, PI_TOOLS), undefined);
});

test("isBlockedOrchestrationTool: blocks permission-free agy orchestration tools unless Pi advertises the name", () => {
	const blocked = ["define_subagent", "manage_subagents", "swarm", "run_workflow", "send_message", "manage_task", "schedule"];
	for (const name of blocked) {
		assert.equal(isBlockedOrchestrationTool(name), true, `${name} without Pi tools`);
		assert.equal(isBlockedOrchestrationTool(name, PI_TOOLS), true, `${name} not advertised by Pi`);
		assert.equal(isBlockedOrchestrationTool(name, new Set([...PI_TOOLS, name])), false, `${name} advertised by Pi`);
	}
	for (const name of ["read_file", "invoke_subagent", "read", "edit", "search_web", "update_steps"]) {
		assert.equal(isBlockedOrchestrationTool(name, PI_TOOLS), false, name);
	}
});

test("mapNativeCall: read_file honours Limit and end-only EndLine", () => {
	const limited = mapNativeCall("read_file", { Path: "a.ts", StartLine: 10, EndLine: 40, Limit: 5 }, PI_TOOLS);
	assert.equal(limited?.arguments.offset, 10);
	assert.equal(limited?.arguments.limit, 5);
	const endOnly = mapNativeCall("read_file", { Path: "a.ts", EndLine: 12 }, PI_TOOLS);
	assert.equal(endOnly?.arguments.offset, 1);
	assert.equal(endOnly?.arguments.limit, 12);
});
