// Outbound half of the frame guard (backlog B02).
//
// The inbound ceiling is old behavior: a line that grows past MAX_FRAME_BYTES
// with no newline aborts the session. These tests pin the outbound counterpart:
// a frame we are about to write that is larger than the same cap fails that
// call with a clear error, is never written, never truncated, and leaves the
// session (and every other call in flight on it) intact.

import test from "node:test";
import assert from "node:assert/strict";
import { AcpProcess } from "../src/acp/connection.ts";
import { MAX_FRAME_BYTES } from "../src/acp/frame-guard.ts";
import { JsonRpcResponseError, JsonRpcSession, NO_REPLY } from "../src/acp/jsonrpc.ts";

/** One over-cap string, built once: allocating 32MiB per test would dominate the file. */
let asciiFlood: string | undefined;
function overCap(): string {
	return (asciiFlood ??= "x".repeat(MAX_FRAME_BYTES + 1));
}

/** Two-byte UTF-8 flood whose UTF-16 length fits the cap while its UTF-8 bytes do not. */
let multiByteFlood: string | undefined;
function multiByteOverCap(): string {
	return (multiByteFlood ??= "é".repeat(Math.ceil(MAX_FRAME_BYTES / 2) + 1));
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

test("NO_REPLY: a server request answered with NO_REPLY writes no response frame and the session stays usable", async () => {
	assert.equal(typeof NO_REPLY, "symbol");
	const written: string[] = [];
	const rpc = new JsonRpcSession({
		send: (frame) => written.push(frame),
		onRequest: async (method) => (method === "session/request_permission" ? NO_REPLY : { ok: true }),
	});

	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "session/request_permission", params: { sessionId: "s1" } })}\n`);
	await settle();
	assert.deepEqual(written, [], "NO_REPLY sends no response frame");

	// The session keeps serving server requests and its own calls afterwards.
	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: 12, method: "fs/read_text_file", params: {} })}\n`);
	await settle();
	assert.equal(written.length, 1);
	assert.deepEqual(JSON.parse(written[0]!), { jsonrpc: "2.0", id: 12, result: { ok: true } });

	const pending = rpc.request("session/new", { cwd: "/tmp" }, 5_000);
	const sent = JSON.parse(written[1]!) as { id: number };
	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: { sessionId: "s2" } })}\n`);
	assert.deepEqual(await pending, { sessionId: "s2" });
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

test("inbound validation: non-RPC JSON shapes do not throw, count parse errors, and the session keeps serving", async () => {
	const written: string[] = [];
	const errors: string[] = [];
	const rpc = new JsonRpcSession({ send: (frame) => written.push(frame), onParseError: (line) => errors.push(line) });

	const invalid = ["null", "42", '"hi"', "true", "[1,2]", '{"method":123}', '{"id":1,"error":"boom"}'];
	const failures: string[] = [];
	for (const raw of invalid) {
		const before = rpc.parseErrors;
		try {
			rpc.feed(`${raw}\n`);
		} catch (error) {
			failures.push(`${raw} threw ${String(error)}`);
		}
		const delta = rpc.parseErrors - before;
		if (delta !== 1) failures.push(`${raw} incremented parseErrors by ${delta}`);
	}
	assert.deepEqual(failures, []);
	assert.equal(rpc.parseErrors, invalid.length);
	assert.equal(errors.length, invalid.length);

	// The reader loop survives every rejected shape: a later valid response still resolves.
	const pending = rpc.request("session/new", { cwd: "/tmp" }, 5_000);
	const sent = JSON.parse(written.at(-1)!) as { id: number };
	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: { sessionId: "s1" } })}\n`);
	assert.deepEqual(await pending, { sessionId: "s1" });
	assert.equal(rpc.parseErrors, invalid.length);
});

test("inbound validation: a malformed response error rejects the pending call with a normalized error", async () => {
	const written: string[] = [];
	const errors: string[] = [];
	const rpc = new JsonRpcSession({ send: (frame) => written.push(frame), onParseError: (line) => errors.push(line) });

	const first = rpc.request("session/new", { cwd: "/tmp" }, 5_000);
	const firstId = (JSON.parse(written[0]!) as { id: number }).id;
	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: firstId, error: "boom" })}\n`);
	await assert.rejects(first, (error: unknown) => {
		assert.ok(error instanceof JsonRpcResponseError);
		assert.equal(error.code, -32603);
		assert.equal(error.message, "boom");
		return true;
	});

	const second = rpc.request("session/new", { cwd: "/tmp" }, 5_000);
	const secondId = (JSON.parse(written[1]!) as { id: number }).id;
	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: secondId, error: { code: "E", message: 42 } })}\n`);
	await assert.rejects(second, (error: unknown) => {
		assert.ok(error instanceof JsonRpcResponseError);
		assert.equal(error.code, -32603);
		assert.equal(error.message, "42");
		return true;
	});
	assert.equal(rpc.parseErrors, 2);
	assert.equal(errors.length, 2);

	// Still alive after malformed errors.
	const later = rpc.request("session/new", { cwd: "/tmp" }, 5_000);
	const laterId = (JSON.parse(written[2]!) as { id: number }).id;
	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: laterId, result: { ok: true } })}\n`);
	assert.deepEqual(await later, { ok: true });
});

test("inbound validation: a well-formed error response keeps its code, message and data", async () => {
	const written: string[] = [];
	const rpc = new JsonRpcSession({ send: (frame) => written.push(frame) });

	const pending = rpc.request("session/new", { cwd: "/tmp" }, 5_000);
	const id = (JSON.parse(written[0]!) as { id: number }).id;
	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "bad params", data: { field: "cwd" } } })}\n`);
	await assert.rejects(pending, (error: unknown) => {
		assert.ok(error instanceof JsonRpcResponseError);
		assert.equal(error.code, -32602);
		assert.equal(error.message, "bad params");
		assert.deepEqual(error.data, { field: "cwd" });
		return true;
	});
	assert.equal(rpc.parseErrors, 0);
});

test("inbound cap: a multi-byte frame under the UTF-16 limit but over the UTF-8 cap overflows unterminated", async () => {
	const payload = multiByteOverCap();
	assert.ok(payload.length <= MAX_FRAME_BYTES, "code units stay under the cap");
	assert.ok(Buffer.byteLength(payload, "utf8") > MAX_FRAME_BYTES, "UTF-8 bytes exceed the cap");
	const overflow: string[] = [];
	const rpc = new JsonRpcSession({ send: () => {}, onOverflow: (detail) => overflow.push(detail) });

	const pending = rpc.request("session/prompt", { prompt: "hi" }, 100);
	rpc.feed(payload);

	await assert.rejects(pending, /stdout frame overflow/);
	assert.equal(overflow.length, 1);
	assert.equal(
		overflow[0],
		`${Buffer.byteLength(payload, "utf8")} bytes buffered with no newline (cap ${MAX_FRAME_BYTES})`,
	);
});

test("inbound cap: a multi-byte frame under the UTF-16 limit but over the UTF-8 cap overflows newline-terminated", async () => {
	const payload = multiByteOverCap();
	const overflow: string[] = [];
	const rpc = new JsonRpcSession({ send: () => {}, onOverflow: (detail) => overflow.push(detail) });

	const pending = rpc.request("session/prompt", { prompt: "hi" }, 100);
	rpc.feed(`${payload}\n`);

	await assert.rejects(pending, /stdout frame overflow/);
	assert.equal(overflow.length, 1);
	assert.equal(overflow[0], `${Buffer.byteLength(payload, "utf8")} bytes in frame (cap ${MAX_FRAME_BYTES})`);
});

test("inbound cap: a multi-byte frame split across chunks is bounded by UTF-8 bytes", async () => {
	const payload = multiByteOverCap();
	const cut = Math.floor(payload.length / 2) + 1;
	const overflow: string[] = [];
	const rpc = new JsonRpcSession({ send: () => {}, onOverflow: (detail) => overflow.push(detail) });

	const pending = rpc.request("session/prompt", { prompt: "hi" }, 100);
	rpc.feed(payload.slice(0, cut));
	assert.equal(overflow.length, 0, "the first half is still under the cap");
	rpc.feed(`${payload.slice(cut)}\n`);

	await assert.rejects(pending, /stdout frame overflow/);
	assert.equal(overflow.length, 1);
	assert.match(overflow[0]!, /^\d+ bytes in frame \(cap 33554432\)$/);
});

test("inbound cap: a UTF-8 byte-counted frame at the exact cap parses even when split inside a surrogate pair", async () => {
	const written: string[] = [];
	const overflow: string[] = [];
	const rpc = new JsonRpcSession({
		send: (frame) => written.push(frame),
		onOverflow: (detail) => overflow.push(detail),
	});
	const pending = rpc.request("session/new", { cwd: "/tmp" }, 5_000);
	const id = (JSON.parse(written[0]!) as { id: number }).id;
	const prefix = `{"jsonrpc":"2.0","id":${id},"result":{"d":"`;
	const suffix = `"}}`;
	const budget = MAX_FRAME_BYTES - Buffer.byteLength(prefix, "utf8") - Buffer.byteLength(suffix, "utf8");
	const emojiCount = Math.floor(budget / 4);
	const data = "😀".repeat(emojiCount) + "x".repeat(budget - emojiCount * 4);
	const frame = `${prefix}${data}${suffix}`;
	assert.equal(Buffer.byteLength(frame, "utf8"), MAX_FRAME_BYTES);
	const cut = prefix.length + 1;
	assert.ok((frame.charCodeAt(cut - 1) & 0xfc00) === 0xd800, "split leaves a high surrogate at the chunk boundary");
	assert.ok((frame.charCodeAt(cut) & 0xfc00) === 0xdc00, "next chunk starts with the low surrogate");

	rpc.feed(frame.slice(0, cut));
	rpc.feed(`${frame.slice(cut)}\n`);
	assert.deepEqual(overflow, []);
	assert.equal(rpc.parseErrors, 0);
	const result = (await pending) as { d: string };
	assert.equal(result.d, data);
});

test("inbound cap: two valid 17 MiB frames delivered in one feed both parse with no overflow", async () => {
	const data = "x".repeat(17 * 1024 * 1024);
	const written: string[] = [];
	const overflow: string[] = [];
	const rpc = new JsonRpcSession({ send: (frame) => written.push(frame), onOverflow: (detail) => overflow.push(detail) });

	const first = rpc.request("session/a", {}, 5_000);
	const second = rpc.request("session/b", {}, 5_000);
	const firstId = (JSON.parse(written[0]!) as { id: number }).id;
	const secondId = (JSON.parse(written[1]!) as { id: number }).id;
	const frameA = `{"jsonrpc":"2.0","id":${firstId},"result":{"data":"${data}"}}`;
	const frameB = `{"jsonrpc":"2.0","id":${secondId},"result":{"data":"${data}"}}`;
	const bytesA = Buffer.byteLength(frameA, "utf8");
	const bytesB = Buffer.byteLength(frameB, "utf8");
	assert.ok(bytesA < MAX_FRAME_BYTES && bytesB < MAX_FRAME_BYTES);
	assert.ok(bytesA + bytesB > MAX_FRAME_BYTES, "the combined feed exceeds the per-frame cap");

	rpc.feed(`${frameA}\n${frameB}\n`);
	const [resA, resB] = await Promise.all([first, second]);
	assert.equal((resA as { data: string }).data.length, data.length);
	assert.equal((resB as { data: string }).data.length, data.length);
	assert.deepEqual(overflow, []);
	assert.equal(rpc.parseErrors, 0);
	assert.equal(rpc.pendingCount, 0);
});

test("inbound cap: a valid frame then an oversized frame in one feed resolves the first and overflows the second", async () => {
	const written: string[] = [];
	const overflow: string[] = [];
	const rpc = new JsonRpcSession({ send: (frame) => written.push(frame), onOverflow: (detail) => overflow.push(detail) });

	const pending = rpc.request("session/new", { cwd: "/tmp" }, 5_000);
	const id = (JSON.parse(written[0]!) as { id: number }).id;
	const valid = JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } });
	rpc.feed(`${valid}\n${overCap()}\n`);

	assert.deepEqual(await pending, { ok: true });
	assert.equal(overflow.length, 1);
	assert.equal(overflow[0], `${MAX_FRAME_BYTES + 1} bytes in frame (cap ${MAX_FRAME_BYTES})`);
	assert.equal(rpc.parseErrors, 0);
	await assert.rejects(rpc.request("session/new", {}), /connection aborted/);
});

test("inbound cap: a valid frame then an oversized unterminated tail in one feed resolves the first and overflows the tail", async () => {
	const written: string[] = [];
	const overflow: string[] = [];
	const rpc = new JsonRpcSession({ send: (frame) => written.push(frame), onOverflow: (detail) => overflow.push(detail) });

	const pending = rpc.request("session/new", { cwd: "/tmp" }, 5_000);
	const id = (JSON.parse(written[0]!) as { id: number }).id;
	const valid = JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } });
	rpc.feed(`${valid}\n${overCap()}`);

	assert.deepEqual(await pending, { ok: true });
	assert.equal(overflow.length, 1);
	assert.equal(overflow[0], `${MAX_FRAME_BYTES + 1} bytes buffered with no newline (cap ${MAX_FRAME_BYTES})`);
	assert.equal(rpc.parseErrors, 0);
	await assert.rejects(rpc.request("session/new", {}), /connection aborted/);
});

/** An inline fake ACP child used only by the connection stdout-guard tests below. */
function fakeAcpScript(onInitialize: string): string {
	return `
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      ${onInitialize}
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;
}

const validInitializeResponse = (delayMs: number): string =>
	`setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n"), ${delayMs});`;

test("connection guard: malformed stdout frames do not crash AcpProcess and later frames still resolve", async () => {
	const script = fakeAcpScript(
		`process.stdout.write("null\\n");\n      ${validInitializeResponse(0)}`,
	);
	const proc = AcpProcess.start({
		command: process.execPath,
		args: ["-e", script],
		cwd: process.cwd(),
		controlTimeoutMs: 5_000,
		env: process.env,
	});
	try {
		const result = await proc.initialize();
		assert.equal(result.protocolVersion, 1);
		assert.match(proc.lastError ?? "", /unparseable ACP line: null/);
		assert.equal(proc.alive, true);
	} finally {
		await proc.dispose();
	}
});

test("inbound validation: oversized malformed error payload is truncated in the rejection message", async () => {
	const written: string[] = [];
	const rpc = new JsonRpcSession({ send: (frame) => written.push(frame) });

	const pending = rpc.request("session/prompt", { prompt: "hi" }, 5_000);
	const id = (JSON.parse(written[0]!) as { id: number }).id;
	const hugeArray = ["x".repeat(100_000)];
	rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id, error: hugeArray })}\n`);

	await assert.rejects(pending, (err: unknown) => {
		assert.ok(err instanceof JsonRpcResponseError);
		assert.equal(err.code, -32603);
		assert.ok(err.message.length <= 515, `expected bounded error message, got ${err.message.length} chars`);
		assert.match(err.message, /\.\.\.$/);
		return true;
	});
});

test("inbound validation: malformed object error messages are bounded while well-formed messages are preserved", async () => {
	const run = async (errorValue: unknown) => {
		const written: string[] = [];
		const rpc = new JsonRpcSession({ send: (frame) => written.push(frame) });
		const pending = rpc.request("session/prompt", {}, 5_000);
		const id = (JSON.parse(written[0]!) as { id: number }).id;
		rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id, error: errorValue })}\n`);
		const err = await pending.then(() => undefined, (e: unknown) => e);
		return { rpc, err };
	};
	const malformedObject = await run({ message: "m".repeat(10_000) });
	assert.equal(malformedObject.rpc.parseErrors, 1);
	assert.ok(malformedObject.err instanceof JsonRpcResponseError);
	assert.ok(malformedObject.err.message.length <= 515, `bounded malformed object message, got ${malformedObject.err.message.length}`);
	assert.match(malformedObject.err.message, /\.\.\.$/);

	const malformedArray = await run(["x".repeat(10_000)]);
	assert.ok(malformedArray.err instanceof JsonRpcResponseError);
	assert.ok(malformedArray.err.message.length <= 515, `bounded malformed array message, got ${malformedArray.err.message.length}`);

	const wellFormed = await run({ code: -32000, message: "keep me", data: { loc: 1 } });
	assert.equal(wellFormed.rpc.parseErrors, 0);
	assert.ok(wellFormed.err instanceof JsonRpcResponseError);
	assert.equal(wellFormed.err.message, "keep me");
	assert.deepEqual(wellFormed.err.data, { loc: 1 });
});

test("inbound framing: a throwing notification handler does not drop later frames in the same chunk", async () => {
	const written: string[] = [];
	const handlerErrors: unknown[] = [];
	const rpc = new JsonRpcSession({
		send: (frame) => written.push(frame),
		onNotification: () => {
			throw new Error("boom in notification");
		},
		onHandlerError: (err) => handlerErrors.push(err),
	});

	const pending = rpc.request("session/new", { cwd: "/tmp" }, 5_000);
	const id = (JSON.parse(written[0]!) as { id: number }).id;
	const notif = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1" } });
	const reply = JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "s1" } });
	rpc.feed(`${notif}\n${reply}\n`);

	assert.deepEqual(await pending, { sessionId: "s1" });
	assert.equal(handlerErrors.length, 1);
	assert.match(String(handlerErrors[0]), /boom in notification/);
});

test("inbound cap: a split surrogate pair one byte over the cap overflows with the joined byte count", () => {
	const overflow: string[] = [];
	const rpc = new JsonRpcSession({ send: () => {}, onOverflow: (detail) => overflow.push(detail) });
	const prefix = `{"jsonrpc":"2.0","result":{"d":"`;
	const suffix = `"}}`;
	const budget = MAX_FRAME_BYTES + 1 - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
	const emojis = Math.floor(budget / 4);
	const data = "😀".repeat(emojis) + "x".repeat(budget - emojis * 4);
	const frame = prefix + data + suffix;
	const cut = prefix.length + 1;
	rpc.feed(frame.slice(0, cut));
	assert.deepEqual(overflow, []);
	rpc.feed(`${frame.slice(cut)}\n`);
	assert.deepEqual(overflow, [`${MAX_FRAME_BYTES + 1} bytes in frame (cap ${MAX_FRAME_BYTES})`]);
});

test("connection guard: an unexpected exception from feed is caught and stdout handling continues", async () => {
	const originalFeed = JsonRpcSession.prototype.feed;
	let feedCalls = 0;
	JsonRpcSession.prototype.feed = function (this: JsonRpcSession, chunk: string): void {
		feedCalls += 1;
		if (feedCalls === 1) throw new Error("unexpected feed failure");
		return originalFeed.call(this, chunk);
	};
	const script = `
process.stdin.setEncoding("utf8");
let buf = "";
let seen = 0;
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      seen += 1;
      if (seen === 1) process.stdout.write("noise-frame\\n");
      else process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;
	let proc: AcpProcess | undefined;
	try {
		proc = AcpProcess.start({
			command: process.execPath,
			args: ["-e", script],
			cwd: process.cwd(),
			controlTimeoutMs: 10_000,
			env: process.env,
		});
		// Trigger the first stdout chunk deterministically and wait for the caught error before sending the real call.
		const first = proc.initialize();
		first.catch(() => undefined);
		const deadline = Date.now() + 10_000;
		while (!proc.lastError?.includes("unexpected feed failure")) {
			if (Date.now() > deadline) throw new Error("timed out waiting for caught feed error");
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const result = await proc.initialize();
		assert.equal(result.protocolVersion, 1);
		assert.match(proc.lastError ?? "", /unexpected feed failure/);
		assert.equal(feedCalls >= 2, true, "stdout kept feeding after the caught exception");
	} finally {
		JsonRpcSession.prototype.feed = originalFeed;
		await proc?.dispose();
	}
});
