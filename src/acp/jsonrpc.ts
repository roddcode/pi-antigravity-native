// Newline-delimited JSON-RPC 2.0 session over a stdio transport.
//
// Transport-agnostic by design: the caller supplies a `send` sink (writes one
// serialized frame + newline to the child's stdin) and feeds incoming bytes to
// `feed()`. Everything ACP-specific lives in connection.ts.
//
// Semantics verified live against agy_acp_server (20260818_01_RC01):
//   - requests are correlated by numeric id; responses reject the pending
//     promise on JSON-RPC `error` results;
//   - server-to-client REQUESTS (session/request_permission, fs/*, terminal/*)
//     arrive as messages with both `method` and `id` and are answered through
//     the handler registered via setRequestHandler;
//   - notifications (session/update, auth_required) carry no id;
//   - malformed lines are counted and dropped, never fatal (the parseAgyLine
//     lesson: a chatty banner must not kill the reader loop);
//   - `abortAll()` rejects every pending request (Gate D teardown: no promise
//     survives a killed connection).

import { isKnownNoiseLine, MAX_FRAME_BYTES, outboundFrameError, stripGluedNoise } from "./frame-guard.ts";

export interface JsonRpcErrorShape {
	code: number;
	message: string;
	data?: unknown;
}

export interface JsonRpcIncoming {
	id?: number | string | null;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: JsonRpcErrorShape;
}

export type SendFn = (frame: string) => void;

/** Return this from `onRequest` to withhold the JSON-RPC response frame entirely. */
export const NO_REPLY: unique symbol = Symbol("JsonRpcNoReply");

export interface JsonRpcSessionOptions {
	send: SendFn;
	/** Server-to-client request (has method + id). Return the result value, NO_REPLY
	 *  to send no response frame, or throw to answer with a JSON-RPC error. */
	onRequest?: (method: string, params: unknown) => Promise<unknown>;
	/** Server-to-client notification (method, no id). */
	onNotification?: (method: string, params: unknown) => void;
	/** Unparseable line (logged, never fatal). */
	onParseError?: (line: string) => void;
	/** Synchronous handler throw while dispatching a parsed frame; the loop keeps processing later frames. */
	onHandlerError?: (error: unknown) => void;
	/** Frame-cap breach: the peer flooded stdout with no newline. The session
	 *  aborts itself; the transport must kill the process. */
	onOverflow?: (detail: string) => void;
	/** Default timeout for requests without an explicit one (ms). 0 = none. */
	defaultTimeoutMs?: number;
}

interface Pending {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
	method: string;
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidErrorShape(value: unknown): value is JsonRpcErrorShape {
	return (
		isPlainObject(value) &&
		typeof value.code === "number" &&
		Number.isFinite(value.code) &&
		typeof value.message === "string"
	);
}

const MAX_NORMALIZED_ERROR_CHARS = 512;

function truncateErrorText(text: string): string {
	return text.length <= MAX_NORMALIZED_ERROR_CHARS ? text : `${text.slice(0, MAX_NORMALIZED_ERROR_CHARS)}...`;
}

function normalizeJsonRpcError(raw: unknown): JsonRpcErrorShape {
	if (isValidErrorShape(raw)) return raw;
	if (isPlainObject(raw)) {
		const code = typeof raw.code === "number" && Number.isFinite(raw.code) ? raw.code : -32603;
		const message =
			typeof raw.message === "string"
				? truncateErrorText(raw.message)
				: raw.message === undefined
					? "malformed JSON-RPC error"
					: truncateErrorText(String(raw.message));
		const normalized: JsonRpcErrorShape = { code, message };
		if ("data" in raw) normalized.data = raw.data;
		return normalized;
	}
	if (typeof raw === "string") return { code: -32603, message: truncateErrorText(raw) };
	return { code: -32603, message: truncateErrorText(`malformed JSON-RPC error: ${JSON.stringify(raw) ?? String(raw)}`) };
}

export class JsonRpcSession {
	#send: SendFn;
	#opts: JsonRpcSessionOptions;
	#pending = new Map<number, Pending>();
	#nextId = 1;
	#aborted = false;
	#overflowed = false;
	#lineParts: string[] = [];
	#lineBytes = 0;
	#lineEndsWithHighSurrogate = false;
	parseErrors = 0;

	constructor(opts: JsonRpcSessionOptions) {
		this.#opts = opts;
		this.#send = opts.send;
	}

	/** Feed raw transport bytes. Stdio chunks are NOT newline-aligned: bytes
	 *  are buffered and only complete lines are parsed (a frame split across a
	 *  64KB pipe boundary must never be dropped). Each frame is capped in UTF-8
	 *  bytes independently: a peer flooding stdout with no newline breaches the
	 *  cap and the session dies (onOverflow + abortAll), it never grows without
	 *  bound, while multiple valid frames in one chunk are not summed. */
	feed(chunk: string): void {
		if (this.#overflowed || chunk.length === 0) return;
		let pos = 0;
		while (pos < chunk.length) {
			const newline = chunk.indexOf("\n", pos);
			if (newline < 0) {
				this.#appendPartial(chunk.slice(pos));
				return;
			}
			const fragment = chunk.slice(pos, newline);
			const bytes = this.#fragmentBytes(fragment);
			const total = this.#lineBytes + bytes;
			if (total > MAX_FRAME_BYTES) {
				this.#overflow(`${total} bytes in frame (cap ${MAX_FRAME_BYTES})`);
				return;
			}
			let line: string;
			if (this.#lineParts.length === 0) {
				line = fragment;
			} else {
				if (fragment.length > 0) this.#lineParts.push(fragment);
				line = this.#lineParts.join("");
			}
			this.#resetLine();
			try {
				this.#processLine(line);
			} catch (error) {
				this.#opts.onHandlerError?.(error);
			}
			if (this.#overflowed) return;
			pos = newline + 1;
		}
	}

	#fragmentBytes(fragment: string): number {
		let bytes = Buffer.byteLength(fragment, "utf8");
		// A surrogate pair split across chunks was counted as two 3-byte
		// replacement chars; joined, the pair is 4 bytes. Correct the overlap.
		if (this.#lineEndsWithHighSurrogate && fragment.length > 0 && isLowSurrogate(fragment.charCodeAt(0))) {
			bytes -= 2;
		}
		return bytes;
	}

	#appendPartial(fragment: string): void {
		if (fragment.length === 0) return;
		const bytes = this.#fragmentBytes(fragment);
		const total = this.#lineBytes + bytes;
		if (total > MAX_FRAME_BYTES) {
			this.#overflow(`${total} bytes buffered with no newline (cap ${MAX_FRAME_BYTES})`);
			return;
		}
		this.#lineParts.push(fragment);
		this.#lineBytes = total;
		this.#lineEndsWithHighSurrogate = isHighSurrogate(fragment.charCodeAt(fragment.length - 1));
	}

	#resetLine(): void {
		this.#lineParts = [];
		this.#lineBytes = 0;
		this.#lineEndsWithHighSurrogate = false;
	}

	#recordParseError(line: string): void {
		this.parseErrors += 1;
		this.#opts.onParseError?.(line.slice(0, 200));
	}

	#processLine(raw: string): void {
		const line = raw.trim();
		if (!line) return;
		// Known foreign noise (e.g. the Chromium launcher behind a browser
		// login) is dropped before parsing, not counted as a parse error.
		if (isKnownNoiseLine(line)) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			// A noise FRAGMENT without its newline glued itself onto the next
			// real frame; strip everything up to the marker and re-parse.
			const repaired = stripGluedNoise(line);
			if (!repaired) {
				// Malformed lines are counted and dropped, never fatal (the
				// parseAgyLine lesson: a chatty banner must not kill the reader
				// loop).
				this.#recordParseError(line);
				return;
			}
			try {
				parsed = JSON.parse(repaired);
			} catch {
				this.#recordParseError(line);
				return;
			}
		}
		this.#dispatchParsed(parsed, line);
	}

	#dispatchParsed(parsed: unknown, line: string): void {
		if (!isPlainObject(parsed)) {
			this.#recordParseError(line);
			return;
		}
		if (parsed.method !== undefined && typeof parsed.method !== "string") {
			this.#recordParseError(line);
			return;
		}
		if (parsed.id !== undefined && parsed.id !== null && typeof parsed.id !== "string" && typeof parsed.id !== "number") {
			this.#recordParseError(line);
			return;
		}
		let msg = parsed as JsonRpcIncoming;
		if (parsed.error !== undefined && parsed.error !== null) {
			if (!isValidErrorShape(parsed.error)) this.#recordParseError(line);
			msg = { ...msg, error: normalizeJsonRpcError(parsed.error) };
		}
		this.#handleMessage(msg);
	}

	#overflow(detail: string): void {
		this.#overflowed = true;
		this.#resetLine();
		// Aborting first gives pending requests the typed overflow reason; the
		// transport's own teardown afterwards is a no-op on the empty map.
		this.abortAll(`stdout frame overflow: ${detail}`);
		this.#opts.onOverflow?.(detail);
	}

	#handleMessage(msg: JsonRpcIncoming): void {
		// Response to one of our requests.
		if (msg.method === undefined && msg.id !== undefined && msg.id !== null) {
			const id = Number(msg.id);
			const pending = this.#pending.get(id);
			if (!pending) return; // late response to an aborted request: drop
			this.#pending.delete(id);
			if (pending.timer) clearTimeout(pending.timer);
			if (msg.error) {
				pending.reject(new JsonRpcResponseError(msg.error));
			} else {
				pending.resolve(msg.result);
			}
			return;
		}
		if (msg.method === undefined) return;
		const method = msg.method;
		// Server-to-client request: must be answered with the same id. The
		// handler is always invoked through Promise.resolve() so a synchronous
		// throw can never escape into the reader loop.
		if (msg.id !== undefined && msg.id !== null) {
			const id = msg.id;
			const handler = this.#opts.onRequest;
			if (!handler) {
				this.#sendError(id, -32601, `client does not support method: ${method}`);
				return;
			}
			void Promise.resolve()
				.then(() => handler(method, msg.params))
				.then((result) => {
					if (this.#aborted) return;
					if (result === NO_REPLY) return;
					const frame = JSON.stringify({ jsonrpc: "2.0", id, result: result ?? {} });
					const tooLarge = outboundFrameError(frame, `response to ${method}`);
					if (tooLarge) this.#sendError(id, -32000, tooLarge.message);
					else this.#send(frame);
				})
				.catch((err: unknown) => {
					if (this.#aborted) return;
					const message = err instanceof Error ? err.message : String(err);
					this.#sendError(id, -32000, message);
				});
			return;
		}
		// Notification.
		this.#opts.onNotification?.(msg.method, msg.params);
	}

	#sendError(id: number | string, code: number, message: string): void {
		if (this.#aborted) return;
		const frame = JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
		const tooLarge = outboundFrameError(frame, `error response to ${id}`);
		if (!tooLarge) {
			this.#send(frame);
			return;
		}
		// The message itself was the flood: answer with the cap report instead, so
		// the peer never waits on a response it could not bound.
		this.#send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: tooLarge.message } }));
	}

	/** Send a request. Resolves with the result value; rejects on error
	 *  responses (JsonRpcResponseError), timeouts, over-cap frames, or
	 *  abortAll(). */
	request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
		if (this.#aborted) return Promise.reject(new Error("connection aborted"));
		const id = this.#nextId++;
		const effective = timeoutMs ?? this.#opts.defaultTimeoutMs ?? 0;
		return new Promise<unknown>((resolve, reject) => {
			const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} });
			const tooLarge = outboundFrameError(frame, `request ${method}`);
			if (tooLarge) {
				// Fail this call only: the peer never receives a frame it cannot bound,
				// and nothing is left pending behind the rejection.
				reject(tooLarge);
				return;
			}
			const pending: Pending = { resolve, reject, method };
			if (effective > 0) {
				pending.timer = setTimeout(() => {
					this.#pending.delete(id);
					reject(new Error(`ACP request timed out after ${effective}ms: ${method}`));
				}, effective);
				pending.timer.unref?.();
			}
			this.#pending.set(id, pending);
			this.#send(frame);
		});
	}

	/** Reject every pending request (Gate D teardown). The transport is going
	 *  away; nothing will ever be written again. */
	abortAll(reason: string): void {
		this.#aborted = true;
		for (const [id, pending] of this.#pending) {
			if (pending.timer) clearTimeout(pending.timer);
			pending.reject(new Error(`${reason} (request: ${pending.method})`));
			this.#pending.delete(id);
		}
	}

	get pendingCount(): number {
		return this.#pending.size;
	}
}

/** A JSON-RPC `error` result, preserving code + data (the -32602 `loc` paths
 *  and the -32601 method name are correction oracles; see the reference doc). */
export class JsonRpcResponseError extends Error {
	readonly code: number;
	readonly data: unknown;
	constructor(error: JsonRpcErrorShape) {
		super(error.message);
		this.name = "JsonRpcResponseError";
		this.code = error.code;
		this.data = error.data;
	}
}
