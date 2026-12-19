import test from "node:test";
import assert from "node:assert/strict";
import { SystemMessageFilter, SYSTEM_MESSAGE_END, SYSTEM_MESSAGE_START } from "../src/system-message.ts";

const BLOCK = `${SYSTEM_MESSAGE_START}\n<SYSTEM_MESSAGE>\n[Message] task done\n${SYSTEM_MESSAGE_END}`;

test("system message filter: removes an echoed background-task block split across chunks", () => {
	const filter = new SystemMessageFilter();
	const pieces = [`Hello. ${BLOCK}`, " After."];
	const one = pieces.map((piece) => filter.push(piece)).join("") + filter.flush();
	assert.equal(one, "Hello.  After.");
});

test("system message filter: keeps a quoted block inside a code fence and flushes an unclosed block", () => {
	const filter = new SystemMessageFilter();
	const quoted = `\`\`\`\n${BLOCK}\n\`\`\`\n`;
	assert.equal(filter.push(quoted) + filter.flush(), quoted);

	const unclosed = new SystemMessageFilter();
	const partial = `Before. ${SYSTEM_MESSAGE_START}\nunfinished`;
	assert.equal(unclosed.push(partial) + unclosed.flush(), partial);
});
