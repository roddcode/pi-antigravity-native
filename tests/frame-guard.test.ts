// Outbound half of the frame guard (backlog B02).
//
// The inbound ceiling is old behavior: a line that grows past MAX_FRAME_BYTES
// with no newline aborts the session. These tests pin the outbound counterpart:
// a frame we are about to write that is larger than the same cap fails that
// call with a clear error, is never written, never truncated, and leaves the
// session (and every other call in flight on it) intact.

import test from "node:test";
import assert from "node:assert/strict";
import { MAX_FRAME_BYTES } from "../src/acp/frame-guard.ts";
import { JsonRpcSession } from "../src/acp/jsonrpc.ts";

/** One over-cap string, built once: allocating 32MiB per test would dominate the file. */
let asciiFlood: string | undefined;
function overCap(): string {
	return (asciiFlood ??= "x".repeat(MAX_FRAME_BYTES + 1));
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("outbound cap: an over-cap request fails that call only and the session stays usable", async () => {
	const written: string[] = [];
	const rpc = new JsonRpcSession({ send: (frame) => written.push(frame) });

	const inFlight = rpc.request("session/prompt", { prompt: "hi" }, 5_000);
	// The short timer only bounds the RED observation: in GREEN the cap rejects at once.
	await assert.rejects(
		rpc.request("session/prompt", { prompt: overCap() }, 100),
		/^Error: outbound ACP frame too large: \d+ bytes \(cap 33554432\) for request session\/prompt; not sent$/,
	);

	// Nothing was written for the rejected call; the call in flight is untouched.
	assert.equal(written.length, 1);
	assert.equal(rpc.pendingCount, 1);
	const first = JSON.parse(written[0]!) as { id: number; method: string; params: { prompt: string } };
	assert.equal(first.method, "session/prompt");
	assert.deepEqual(first.params, { prompt: "hi" });

	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: first.id, result: { stopReason: "end_turn" } })}\n`);
	assert.deepEqual(await inFlight, { stopReason: "end_turn" });
	assert.equal(rpc.pendingCount, 0);

	// And a later call still goes out and resolves: the session did not die.
	const later = rpc.request("session/new", { cwd: "/tmp" });
	assert.equal(written.length, 2);
	const second = JSON.parse(written[1]!) as { id: number; method: string };
	assert.equal(second.method, "session/new");
	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: second.id, result: { sessionId: "s1" } })}\n`);
	assert.deepEqual(await later, { sessionId: "s1" });
});

test("outbound cap: the ceiling is UTF-8 bytes, not code units", async () => {
	// Under the cap by length, over it by bytes: the frame the peer must reassemble is over 32MiB.
	const payload = "á".repeat(Math.ceil(MAX_FRAME_BYTES / 2) + 1);
	assert.ok(payload.length <= MAX_FRAME_BYTES);

	const written: string[] = [];
	const rpc = new JsonRpcSession({ send: (frame) => written.push(frame) });
	await assert.rejects(rpc.request("session/prompt", { prompt: payload }, 100), /outbound ACP frame too large/);
	assert.deepEqual(written, []);
	assert.equal(rpc.pendingCount, 0);
});

test("outbound cap: an over-cap response to a server request becomes a controlled error frame", async () => {
	const written: string[] = [];
	const rpc = new JsonRpcSession({
		send: (frame) => written.push(frame),
		onRequest: async () => ({ content: [{ type: "text", text: overCap() }] }),
	});

	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "fs/read_text_file", params: { path: "/big" } })}\n`);
	await settle();

	assert.equal(written.length, 1);
	const answer = JSON.parse(written[0]!) as { id: number; error?: { code: number; message: string }; result?: unknown };
	assert.equal(answer.id, 7);
	assert.equal(answer.result, undefined);
	assert.equal(answer.error?.code, -32000);
	assert.match(
		answer.error?.message ?? "",
		/^outbound ACP frame too large: \d+ bytes \(cap 33554432\) for response to fs\/read_text_file; not sent$/,
	);

	// The session keeps serving: the oversized answer did not abort it.
	const later = rpc.request("session/new", { cwd: "/tmp" });
	assert.equal(written.length, 2);
	const sent = JSON.parse(written[1]!) as { id: number };
	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: { sessionId: "s2" } })}\n`);
	assert.deepEqual(await later, { sessionId: "s2" });
});

test("outbound cap: an over-cap error message is answered with the cap report, never the over-cap frame", async () => {
	const written: string[] = [];
	const rpc = new JsonRpcSession({
		send: (frame) => written.push(frame),
		onRequest: async () => {
			throw new Error(overCap());
		},
	});

	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "fs/write_text_file", params: {} })}\n`);
	await settle();

	assert.equal(written.length, 1);
	const answer = JSON.parse(written[0]!) as { id: number; error?: { code: number; message: string } };
	assert.equal(answer.id, 9);
	assert.equal(answer.error?.code, -32000);
	assert.match(
		answer.error?.message ?? "",
		/^outbound ACP frame too large: \d+ bytes \(cap 33554432\) for error response to 9; not sent$/,
	);
	// The replacement frame is ours, so it is nowhere near the cap.
	assert.ok(written[0]!.length < 4096);
});

test("inbound cap unchanged: a flood with no newline still aborts with the overflow reason", async () => {
	const overflow: string[] = [];
	const rpc = new JsonRpcSession({ send: () => {}, onOverflow: (detail) => overflow.push(detail) });

	const pending = rpc.request("session/prompt", { prompt: "hi" }, 5_000);
	rpc.feed(overCap());

	await assert.rejects(pending, /stdout frame overflow/);
	assert.equal(overflow.length, 1);
	assert.match(overflow[0]!, /^33554433 bytes buffered with no newline \(cap 33554432\)$/);
	assert.equal(rpc.parseErrors, 0);
});
