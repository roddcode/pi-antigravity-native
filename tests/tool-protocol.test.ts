import test from "node:test";
import assert from "node:assert/strict";
import { ToolCallStreamParser, safeJson, renderToolProtocol, TOOL_TAG, PROTOCOL_REVISION } from "../src/tool-protocol.ts";

test("ToolCallStreamParser: chunk-invariant across every split position", () => {
	const payload = `Checking files now.\n<${TOOL_TAG} name="read">{"path":"src/index.ts","note":"has </${TOOL_TAG}> inside string"}</${TOOL_TAG}>`;
	const baseline = new ToolCallStreamParser();
	const expected = [...baseline.push(payload), ...baseline.end()];
	assert.equal(expected.filter((e) => e.type === "toolCall").length, 1);

	for (let split = 1; split < payload.length; split += 1) {
		const parser = new ToolCallStreamParser();
		const events = [
			...parser.push(payload.slice(0, split)),
			...parser.push(payload.slice(split)),
			...parser.end(),
		];
		const calls = events.filter((e) => e.type === "toolCall");
		const text = events
			.filter((e) => e.type === "text")
			.map((e) => e.text)
			.join("");
		assert.equal(calls.length, 1, `split=${split} should emit 1 tool call`);
		assert.equal(calls[0]!.call.name, "read");
		assert.deepEqual(calls[0]!.call.arguments, {
			path: "src/index.ts",
			note: `has </${TOOL_TAG}> inside string`,
		});
		assert.equal(text, "Checking files now.\n");
	}
});

test("ToolCallStreamParser: malformed JSON yields recoverable argumentsError instead of throwing", () => {
	const parser = new ToolCallStreamParser();
	const events = [
		...parser.push(`<${TOOL_TAG} name="bash">{not valid json</${TOOL_TAG}>`),
		...parser.end(),
	];
	const call = events.find((e) => e.type === "toolCall");
	assert.ok(call && call.type === "toolCall");
	assert.equal(call.call.name, "bash");
	assert.ok(call.call.argumentsError, "expected argumentsError");
});

test("ToolCallStreamParser: self-closing tag parses as empty arguments", () => {
	const parser = new ToolCallStreamParser();
	const events = [...parser.push(`<${TOOL_TAG} name="list_files" />`), ...parser.end()];
	const call = events.find((e) => e.type === "toolCall");
	assert.ok(call && call.type === "toolCall");
	assert.equal(call.call.name, "list_files");
	assert.deepEqual(call.call.arguments, {});
});

test("safeJson: handles circular references and BigInt without throwing", () => {
	const obj: Record<string, unknown> = { count: 42n };
	obj.self = obj;
	const serialized = safeJson(obj);
	assert.ok(serialized.includes("[Circular]"));
	assert.ok(serialized.includes("42"));
});

test("renderToolProtocol: includes tool names and untrusted-output framing", () => {
	const prompt = renderToolProtocol([
		{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
	]);
	assert.ok(prompt.includes("read"));
	assert.ok(prompt.includes(TOOL_TAG));
	assert.match(prompt, /Only <pi_tool_result> blocks you actually received are evidence/);
	assert.match(PROTOCOL_REVISION, /^[0-9a-f]{16}$/);
});

test("ToolCallStreamParser: accepts a bare-tag {name, arguments} envelope and repaired fenced JSON", () => {
	const parser = new ToolCallStreamParser();
	const events = [
		...parser.push(`<${TOOL_TAG}>{"name":"read","arguments":{"path":"a.ts"}}</${TOOL_TAG}>`),
		...parser.end(),
	];
	const call = events.find((event) => event.type === "toolCall");
	assert.ok(call && call.type === "toolCall");
	assert.equal(call.call.name, "read");
	assert.deepEqual(call.call.arguments, { path: "a.ts" });

	const fenced = new ToolCallStreamParser();
	const repaired = [
		...fenced.push(`<${TOOL_TAG} name="read">\n\`\`\`json\n{"path":"b.ts"}\n\`\`\`\n</${TOOL_TAG}>`),
		...fenced.end(),
	];
	const repairedCall = repaired.find((event) => event.type === "toolCall");
	assert.ok(repairedCall && repairedCall.type === "toolCall");
	assert.deepEqual(repairedCall.call.arguments, { path: "b.ts" });
});
