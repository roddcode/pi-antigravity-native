// streamAgy: one pi request -> one ACP prompt turn.
//
// pi owns the agent loop and executes tools. agy only produces text, so the model asks for a tool by writing a
// <pi_tool_call> block (see tool-protocol.ts). The moment a complete block arrives it becomes a pi `toolCall`, the
// agy turn is cancelled and the request ends with stopReason "toolUse"; pi runs the tool and calls us again with
// the result. Between those requests nothing is parked, so a slow tool (a long pytest run, a user dialog) can take
// as long as it needs.

import {
	appendAssistantMessageDiagnostic,
	calculateCost,
	createAssistantMessageEventStream,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type StopReason,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { estimateContextTokens, estimateMessageTokens } from "./estimate.ts";
import { quotaOptionsFor } from "./account-usage.ts";
import { buildQuotaHeaders, getCachedQuota } from "./quota.ts";
import { PERMISSION_DENIED_UPDATE } from "./acp/connection.ts";
import type { AcpContentBlock, AcpPromptResult, AcpUpdate, AcpUsage } from "./acp/types.ts";
import { compactedSince, readBackendAttempts, stepCount, type BackendAttempt } from "./conversation-store.ts";
import {
	AgyError,
	agyErrorDiagnostic,
	backendFailedError,
	emptyError,
	executorNoticeError,
	exhaustedError,
	exitedError,
	isBilledAgyNotice,
	isExecutorNotice,
	looksLikeNotice,
	noticeError,
	normalizeAgyError,
	parseApiRetryNotice,
	stalledError,
	type ApiRetryNotice,
} from "./errors.ts";
import { thoughtLevelFor } from "./model-catalog.ts";
import { diagnoseStall } from "./stall-diagnosis.ts";
import { SystemMessageFilter } from "./system-message.ts";
import type { AgyRuntime } from "./runtime.ts";
import type { Lease, LeaseOutcome, SessionPool, SessionRequest } from "./session-pool.ts";
import { makeToolCallId, PROTOCOL_REVISION, renderToolProtocol, safeJson, ToolCallStreamParser, type ParsedToolCall, type ProtocolEvent } from "./tool-protocol.ts";
import { closeOpenCalls, hashChain, hashPrompt, serializeHistory, serializeLatest, splitContext } from "./transcript.ts";
import { asksPermission, isBlockedOrchestrationTool, mapNativeCall } from "./native-tools.ts";

const HISTORY_URI = "pi://conversation.md";
/** Final user prompt text rides as an embedded resource when it starts with `/`, so agy keeps it in the data plane. */
const PROMPT_URI = "pi://user-message.txt";
/** agy truncates converted prompt content at roughly 192 KiB. Keep a conservative margin for its wrappers. */
const PROMPT_CHUNK_BYTES = 128 * 1024;
/** How often agy's conversation store is read for failed backend attempts while a turn has no output. */
const BACKEND_POLL_MS = 1_000;
const CONTEXT_SAFETY_RATIO = 0.15;
const MIN_OUTPUT_RESERVE = 32_768;
/** Sent once when a model ended with reasoning or whitespace only. */
const RECOVERY_TEXT =
	"Your previous response contained no visible answer. Complete the user's request now with normal answer text, or, if a tool is required, write the pi tool-call block in your visible reply (not in your reasoning). Do not return only reasoning or whitespace.";
/** Sent once after a phantom completion: a reply right after a tool result that made no tool call yet spent tens of
 *  thousands of tokens on hidden reasoning. Recorded 2026-12-17 (gemini-4-neon, 62,942 output tokens, one LLM step):
 *  the reply reported work no tool ever performed. */
const PHANTOM_TEXT =
	"Harness check: your previous reply ended without a <pi_tool_call> block, so pi ran no tool while you wrote it. Anything that reply describes as done (files written, commands run, records changed, results submitted or verified) that is not shown by a <pi_tool_result> you actually received did not happen. If the task still needs tool work, including a required final tool such as StructuredOutput, write the next <pi_tool_call> block now in your visible reply. If it is genuinely complete, give a short final answer that cites only results from <pi_tool_result> blocks you received.";

function estimateTranscriptTokens(messages: TranscriptContext["messages"]): number {
	return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

/** Give pi a context-overflow signal before agy can silently truncate or bill a request that cannot fit. Uses the
 *  same token estimate and safety-margin shape as pi's own request option handling, scaled to each model's window. */
function assertContextWindow(model: Model<any>, context: TranscriptContext, options: SimpleStreamOptions | undefined): void {
	if (model.contextWindow <= 0) return;
	const estimate = estimateContextTokens(context);
	const usageMessage = estimate.lastUsageIndex === null ? undefined : context.messages[estimate.lastUsageIndex];
	// A previous provider's usage can describe a compacted session mirror, not pi's full transcript. On handoff,
	// recompute every message instead of importing that provider-specific view of context size.
	const tokens =
		usageMessage?.role === "assistant" && (usageMessage.provider !== model.provider || usageMessage.api !== model.api)
			? estimateTranscriptTokens(context.messages)
			: estimate.tokens;
	const safety = Math.max(4096, Math.ceil(tokens * CONTEXT_SAFETY_RATIO));
	const outputReserve = Math.min(options?.maxTokens ?? model.maxTokens, MIN_OUTPUT_RESERVE);
	if (tokens + safety + outputReserve <= model.contextWindow) return;
	throw new AgyError(
		"context",
		`context_length_exceeded: pi estimates ${tokens} input tokens; with ${safety} safety and ${outputReserve} output reserve this exceeds the ${model.contextWindow}-token window of ${model.id}. pi will compact and retry`,
	);
}

/** Split without losing a codepoint or exceeding agy's per-block byte budget. */
/** Replace unpaired UTF-16 surrogates (which can break upstream JSON validators) without touching valid astral pairs. */
function sanitizeSurrogates(text: string): string {
	return text.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
}

function chunkUtf8(raw: string): string[] {
	const text = sanitizeSurrogates(raw);
	const chunks: string[] = [];
	let start = 0;
	let bytes = 0;
	let offset = 0;
	while (offset < text.length) {
		const codepoint = text.codePointAt(offset)!;
		const width = codepoint > 0xffff ? 2 : 1;
		const size = codepoint <= 0x7f ? 1 : codepoint <= 0x7ff ? 2 : codepoint <= 0xffff ? 3 : 4;
		if (bytes + size > PROMPT_CHUNK_BYTES && offset > start) {
			chunks.push(text.slice(start, offset));
			start = offset;
			bytes = 0;
		}
		bytes += size;
		offset += width;
	}
	if (start < text.length) chunks.push(text.slice(start));
	return chunks;
}

function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** ACP usage -> pi usage, matching pi's convention. Measured on agy 1.5.3 (evidence/cache-and-usage-semantics.md):
 *  `inputTokens` is the UNCACHED input (cache reads are reported separately and are not a subset), `outputTokens`
 *  already includes `thoughtTokens`, and `totalTokens == inputTokens + outputTokens + cachedReadTokens`. */
export function mapUsage(model: Model<any>, usage: AcpUsage | undefined, into: AssistantMessage["usage"]): void {
	if (!usage) return;
	const cacheRead = usage.cachedReadTokens ?? 0;
	const cacheWrite = usage.cachedWriteTokens ?? 0;
	into.cacheRead = cacheRead;
	into.cacheWrite = cacheWrite;
	into.input = usage.inputTokens ?? 0;
	into.output = usage.outputTokens ?? 0;
	if (typeof usage.thoughtTokens === "number") into.reasoning = usage.thoughtTokens;
	into.totalTokens = into.input + into.output + into.cacheRead + into.cacheWrite;
	calculateCost(model, into);
}

/** Prompts below this size are too small for the backend's implicit cache to matter (or to be cached at all). */
const CACHE_MISS_MIN_PROMPT = 8_000;

/** A continued session sends only the new input; the rest of the prompt is the prefix agy already holds. If the
 *  backend served under 30% of that HELD PREFIX from cache, it was billed again even though the bridge reused the
 *  session (measured: Gemini's implicit cache sometimes misses for many turns in a row). Diagnostic only.
 *
 *  `newInputTokens` is this turn's own new input (estimated); without it the whole prompt stands in for the prefix,
 *  which misreads a large new message on a fully cached prefix as a miss. */
export function isBackendCacheMiss(usage: AcpUsage | undefined, newInputTokens = 0): boolean {
	if (!usage) return false;
	const cached = usage.cachedReadTokens ?? 0;
	const prompt = (usage.inputTokens ?? 0) + cached;
	const heldPrefix = Math.max(0, prompt - Math.max(0, newInputTokens));
	return heldPrefix >= CACHE_MISS_MIN_PROMPT && cached < 0.3 * heldPrefix;
}

/** How long to wait for another native call of the same reply. On agy 1.6.4 three arrived within 2 ms. */
const NATIVE_BATCH_MS = 50;

function nativeToolName(update: AcpUpdate): string {
	const metaTool = (update._meta as { antigravity?: { toolName?: unknown } } | undefined)?.antigravity?.toolName;
	const raw =
		typeof update.name === "string"
			? update.name
			: typeof metaTool === "string"
				? metaTool
				: typeof update.title === "string"
					? update.title
					: "";
	return raw.replace(/^(?:functions|default_api|tools)\./, "");
}

function safeReplayToolLabel(name: string): string {
	// eslint-disable-next-line no-control-regex
	const clean = name.replace(/[\u0000-\u001f\u007f"\\]/g, " ").replace(/\s+/g, " ").trim();
	if (!clean) return "unknown";
	return clean.length <= 64 ? clean : `${clean.slice(0, 64)}...`;
}

type OpenKind = "text" | "thinking";

/** Turns agent text/thought chunks into pi content blocks and stream events. */
class Translator {
	readonly #stream: AssistantMessageEventStream;
	readonly #output: AssistantMessage;
	#parser = new ToolCallStreamParser();
	readonly #parseTools: boolean;
	#open: { kind: OpenKind; index: number } | undefined;
	/** Inside a ``` code fence of the visible text (model text there is never filtered). */
	#inFence = false;
	/** The visible text so far ends at a line start (a notice chunk starts on its own line). */
	#atLineStart = true;
	/** The unfinished last line of the visible text (a fence marker can be split across chunks). */
	#partialLine = "";
	toolCalled = false;
	/** Set when something other than another tool call followed a call: nothing after it belongs to the reply. */
	callsClosed = false;
	producedOutput = false;
	/** pi's tool names for this request: a native agy tool call with one of these names is taken as a pi tool call. */
	toolNames: ReadonlySet<string> = new Set();
	/** agy's session cwd (the bridge's private work dir): native paths under it are rebased onto pi's cwd. */
	workDir: string | undefined;
	/** Every call so far is a native one agy asks permission for: another such call of the same reply may join them. */
	nativeOpen = false;
	readonly #nativeIds = new Set<string>();
	/** Native agy tool calls seen this request (names), for the trace. */
	readonly nativeCalls: string[] = [];
	/** agy's latest "⚠ API error (attempt N)" notice. Never shown as model text. */
	retryNotice: ApiRetryNotice | undefined;
	/** Starting content index of the latest recovery attempt, for visible-text checks. */
	turnStart = 0;
	/** Removes agy's injected <SYSTEM_MESSAGE> notifications when the model echoes them as answer text. */
	#systemMessages = new SystemMessageFilter();

	constructor(stream: AssistantMessageEventStream, output: AssistantMessage, parseTools = true) {
		this.#stream = stream;
		this.#output = output;
		this.#parseTools = parseTools;
	}

	thought(text: string): void {
		if (this.toolCalled) return;
		this.#delta("thinking", text);
	}

	/** Prepare for a recovery turn: close any open block and reset parser state without clearing `output.content`,
	 *  so new blocks append at fresh content indexes instead of reusing already-emitted ones (e.g. `contentIndex: 0`). */
	reset(): void {
		this.#close();
		this.producedOutput = false;
		this.turnStart = this.#output.content.length;
		this.#parser = new ToolCallStreamParser();
		this.#systemMessages = new SystemMessageFilter();
		this.retryNotice = undefined;
		this.#inFence = false;
		this.#atLineStart = true;
		this.#partialLine = "";
	}

	/** Keep fence/line state of the text the model has shown, so a notice-shaped chunk can be judged in context. */
	#track(chunk: string): void {
		const lines = (this.#partialLine + chunk).split("\n");
		this.#partialLine = lines.pop() ?? "";
		for (const line of lines) if (/^\s*```/.test(line)) this.#inFence = !this.#inFence;
		this.#atLineStart = this.#partialLine.trim() === "";
	}

	/** True while a call block after the first complete one is still being written. */
	get callPending(): boolean {
		return this.toolCalled && !this.callsClosed && this.#parser.pending;
	}

	/** Returns true when the reply holds at least one complete tool call. */
	message(chunk: string): boolean {
		if (this.toolCalled) {
			if (!this.callsClosed) this.#apply(this.#parser.push(chunk));
			return true;
		}
		// Before the model has answered, every retry notice is agy's (a 429 one is acted on by the caller).
		const notice = parseApiRetryNotice(chunk);
		if (notice && !this.producedOutput) {
			this.retryNotice = notice;
			return false;
		}
		// agy also retries transient backend errors mid-answer ("stream reading error: unexpected EOF", 503): such a
		// notice arrives as its own chunk on its own line and is not model text. A model quoting one does so inside a
		// code fence or mid-line, and a quoted 429 notice is kept as text (the `quote` contract). Idea from
		// patlux/pi-antigravity-thin-client (QuotaSoftErrorFilter, MIT).
		if (notice && !notice.exhausted) {
			// agy's notice brings its own leading line break, so it starts a line even right after a sentence that was cut
			// off; that break also completes a pending ``` marker, which then opens or closes a fence before the notice.
			const ownLine = /^\r?\n/.test(chunk);
			const fenceClosedHere = ownLine && /^\s*```/.test(this.#partialLine);
			const inFence = fenceClosedHere ? !this.#inFence : this.#inFence;
			if (!inFence && (this.#atLineStart || ownLine)) {
				// Keep the line structure: the text before the notice ends its line, as agy's own break would have done.
				return this.#partialLine ? this.message("\n") : false;
			}
		}
		this.#track(chunk);
		// After its last retry agy sends one more line, "⚠ <the same error>", and ends the turn. Not model text either.
		if (this.retryNotice && !this.producedOutput && /^\s*\u26A0/u.test(chunk) && chunk.includes(this.retryNotice.detail.slice(0, 40))) {
			return false;
		}
		if (!this.#parseTools) {
			this.#answer(chunk);
			return false;
		}
		this.#apply(this.#parser.push(chunk));
		return this.toolCalled;
	}

	/** Answer text (never tool-call arguments) shown after the <SYSTEM_MESSAGE> echo filter. */
	#answer(text: string): void {
		this.#delta("text", this.#systemMessages.push(text));
	}

	/** Show what the echo filter still holds: the answer text ends here (turn end or a tool call). */
	#flushAnswer(): void {
		this.#delta("text", this.#systemMessages.flush());
	}

	/** agy sent a native `tool_call`. With the default agent (0.5.0) agy still lists its built-in tools, and models
	 *  use them (recorded on 1.5.20: read_file, write_file, edit_file, run_command). agy never runs these here (strict
	 *  settings; every permission request is rejected); the call becomes the matching pi tool call instead, so pi runs
	 *  it with its own approvals. Returns true when it became a pi tool call. */
	nativeCall(update: AcpUpdate): boolean {
		const name = nativeToolName(update);
		const acpToolCallId = typeof update.toolCallId === "string" && update.toolCallId.length > 0 ? update.toolCallId : undefined;
		// agy announces a call again while it asks for permission.
		if (acpToolCallId && this.#nativeIds.has(acpToolCallId)) return true;
		this.nativeCalls.push(name || "?");
		if (this.toolCalled && !(this.nativeOpen && !this.callsClosed && asksPermission(name))) return false;
		if (!this.#parseTools || !name) return false;
		const mapped = mapNativeCall(name, update.rawInput ?? update.args, this.toolNames, this.workDir);
		if (!mapped) return false;
		// Text the model wrote before the call stays, including what the parser still held for lookahead; a half-written
		// <pi_tool_call> block (a tool-call event from the flush) is dropped.
		for (const event of this.#parser.end()) if (event.type === "text") this.#answer(event.text);
		this.#flushAnswer();
		this.#parser = new ToolCallStreamParser();
		if (acpToolCallId) this.#nativeIds.add(acpToolCallId);
		this.#toolCall({ id: acpToolCallId ?? makeToolCallId(), name: mapped.name, arguments: mapped.arguments, raw: "" });
		this.nativeOpen = asksPermission(name);
		if (!this.nativeOpen) this.callsClosed = true;
		return true;
	}

	/** Bridge-authored text (never parsed for tool calls), shown as part of the answer. */
	note(text: string): void {
		if (!this.toolCalled) this.#delta("text", text);
	}

	finish(): void {
		if (this.#parseTools && !this.callsClosed) this.#apply(this.#parser.end());
		if (!this.toolCalled) this.#flushAnswer();
		this.#close();
	}

	#apply(events: ProtocolEvent[]): void {
		for (const event of events) {
			if (this.callsClosed) return;
			if (event.type === "toolCall") this.#toolCall(event.call);
			else if (!this.toolCalled) this.#answer(event.text);
			// Prose after a call is usually an invented result: drop it and every call behind it.
			else if (event.text.trim()) this.callsClosed = true;
		}
	}

	#delta(kind: OpenKind, text: string): void {
		if (!text) return;
		const index = this.#ensure(kind);
		const block = this.#output.content[index];
		if (kind === "text" && block?.type === "text") block.text += text;
		else if (kind === "thinking" && block?.type === "thinking") block.thinking += text;
		if (kind === "text" && text.trim()) this.producedOutput = true;
		this.#stream.push({
			type: kind === "text" ? "text_delta" : "thinking_delta",
			contentIndex: index,
			delta: text,
			partial: this.#output,
		});
	}

	#ensure(kind: OpenKind): number {
		if (this.#open?.kind === kind) return this.#open.index;
		this.#close();
		const index = this.#output.content.length;
		this.#output.content.push(kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
		this.#open = { kind, index };
		this.#stream.push({ type: kind === "text" ? "text_start" : "thinking_start", contentIndex: index, partial: this.#output });
		return index;
	}

	#close(): void {
		if (!this.#open) return;
		const { kind, index } = this.#open;
		this.#open = undefined;
		const block = this.#output.content[index];
		if (kind === "text" && block?.type === "text") {
			this.#stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: this.#output });
		} else if (kind === "thinking" && block?.type === "thinking") {
			this.#stream.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: this.#output });
		}
	}

	#toolCall(call: ParsedToolCall): void {
		this.#flushAnswer();
		this.#close();
		// If the model emitted an agy built-in tool name inside <pi_tool_call> (e.g. read_file / run_command),
		// transparently map it to the advertised pi counterpart instead of failing with "Tool not found".
		let resolvedName = call.name;
		let resolvedArgs: Record<string, unknown> = call.arguments;
		if (this.toolNames.size > 0 && !this.toolNames.has(call.name) && !call.argumentsError) {
			const clean = call.name.replace(/^(?:functions|default_api|tools)\./, "");
			const mapped = mapNativeCall(clean, call.arguments, this.toolNames, this.workDir);
			if (mapped) {
				resolvedName = mapped.name;
				resolvedArgs = mapped.arguments;
			}
		}
		const toolCall: ToolCall = {
			type: "toolCall",
			id: call.id,
			name: resolvedName,
			// Round-trip through JSON so the value is a plain JSON object whatever the parser produced.
			arguments: JSON.parse(JSON.stringify(resolvedArgs)),
			...(call.argumentsError ? { argumentsError: call.argumentsError } : {}),
		};
		const index = this.#output.content.length;
		this.#output.content.push(toolCall);
		this.#stream.push({ type: "toolcall_start", contentIndex: index, partial: this.#output });
		this.#stream.push({ type: "toolcall_delta", contentIndex: index, delta: JSON.stringify(toolCall.arguments), partial: this.#output });
		this.#stream.push({ type: "toolcall_end", contentIndex: index, toolCall, partial: this.#output });
		this.toolCalled = true;
		this.producedOutput = true;
	}
}

/** Why the bridge cancelled a turn. (0.1-0.4 also had `exhausted` and `refused` for the append-hook refusal retry;
 *  0.5.0 never uses the append hook.) */
type CancelReason = "tool" | "abort" | "stall" | "timeout" | "backend" | "replay" | "blocked";

interface TurnResult {
	result: AcpPromptResult | undefined;
	cancelReason: CancelReason | undefined;
	/** With cancelReason "backend": agy's failed attempts seen in its conversation store, and the last error. */
	backend?: { attempts: number; detail: string };
	/** The prompt did not settle within the grace period after a cancel. */
	wedged: boolean;
	/** Conversation step count before this prompt, for post-turn terminal failure checks. */
	fromStep?: number;
	/** Latest positive single-step context occupancy from ACP `usage_update.used`. */
	contextUsed?: number;
	/** A caller hook (onResponse / onProviderStreamEvent) threw; the turn was cancelled because of it. */
	hookError?: unknown;
	/** With cancelReason "stall": what is needed to read agy's own records of the silent turn. */
	stall?: { startedAt: number; stalledAt: number; fromStep: number | undefined; shared: boolean; replyMs?: number };
	/** With cancelReason "replay": the stray native update that contaminated a replay ACK turn. */
	replayViolation?: string;
	/** With cancelReason "blocked": the permission-free agy orchestration tool that was refused. */
	blockedTool?: string;
}

/** The silence guard's error, with what agy's conversation store and server log say it was doing. Never throws. */
async function stallError(runtime: AgyRuntime, lease: Lease, turn: TurnResult): Promise<AgyError> {
	const info = turn.stall;
	if (!info) return stalledError(runtime.config.silenceMs);
	try {
		const diagnosis = await diagnoseStall({
			geminiDir: lease.geminiDir,
			acpSessionId: lease.acpSessionId,
			fromStep: info.fromStep,
			startedAt: info.startedAt,
			stalledAt: info.stalledAt,
			pid: lease.process.child.pid,
			logFile: runtime.logFileOf(lease.process),
			exclusive: !info.shared,
			replyMs: info.replyMs,
		});
		runtime.trace(diagnosis.trace);
		return stalledError(runtime.config.silenceMs, diagnosis.suffix);
	} catch (error) {
		runtime.trace(`stall-diagnosis: failed (${error instanceof Error ? error.message : String(error)})`);
		return stalledError(runtime.config.silenceMs);
	}
}

function updateText(update: AcpUpdate): string {
	return typeof update.content?.text === "string" ? update.content.text : "";
}

function stopFromResult(reason: string | undefined, hasToolCall: boolean): { stop: StopReason; error?: string } {
	if (hasToolCall) return { stop: "toolUse" };
	switch (reason) {
		case "end_turn":
			return { stop: "stop" };
		case "max_tokens":
			return { stop: "length" };
		case "max_turn_requests":
			// Internal agy agent-loop step cap, not context/output exhaustion: report as a retryable backend error
			// instead of "length" so Pi's isRecoverableLength does not trigger spurious compaction.
			return { stop: "error", error: "agy backend unavailable: Antigravity hit its internal max_turn_requests limit (transient server error); retry" };
		case "refusal":
			return { stop: "error", error: "agy: the model refused to complete the request" };
		case "cancelled":
			return { stop: "error", error: "agy cancelled the turn without being asked to" };
		default:
			return { stop: "error", error: `agy stopped with an unknown reason: ${reason ?? "missing"}` };
	}
}

function needsSequentialReplay(prompt: AcpContentBlock[]): boolean {
	const content = prompt.filter((block) => block.type !== "image");
	const bytes = content.reduce((sum, block) => sum + Buffer.byteLength(block.type === "text" ? block.text : block.resource.text), 0);
	return content.length > 1 && bytes > PROMPT_CHUNK_BYTES;
}

function contentBlockBytes(block: AcpContentBlock): number {
	if (block.type === "text") return Buffer.byteLength(block.text, "utf8");
	if (block.type === "resource") return Buffer.byteLength(block.resource.text, "utf8");
	return 0;
}

function replayPlan(prompt: AcpContentBlock[]): { replay: AcpContentBlock[]; final: AcpContentBlock[] } {
	const content = prompt.filter((block) => block.type !== "image");
	const images = prompt.filter((block) => block.type === "image");
	if (content.length === 0) return { replay: [], final: prompt };
	// Pack trailing non-image blocks into the final live turn while their combined
	// UTF-8 bytes stay within one prompt chunk, removing a standalone tail ACK
	// turn when the last history chunk and latest request fit together. Blocks are
	// moved whole, so resource blocks keep their exact type and URI.
	let start = content.length - 1;
	let bytes = contentBlockBytes(content[start]!);
	while (start > 0) {
		const previousBytes = contentBlockBytes(content[start - 1]!);
		if (bytes + previousBytes > PROMPT_CHUNK_BYTES) break;
		bytes += previousBytes;
		start -= 1;
	}
	return { replay: content.slice(0, start), final: [...content.slice(start), ...images] };
}

function mergeUsage(parts: Array<AcpUsage | undefined>): AcpUsage | undefined {
	const total: AcpUsage = {};
	let any = false;
	for (const usage of parts) {
		if (!usage) continue;
		for (const field of ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"] as const) {
			const value = usage[field];
			if (typeof value !== "number") continue;
			total[field] = (total[field] ?? 0) + value;
			any = true;
		}
	}
	return any ? total : undefined;
}

/** Deliver one oversized replay part as its own bounded turn. The acknowledgement is deliberately not exposed to pi;
 *  the next part continues in the same agy session, and the actual user request is sent only after every part arrives. */
async function runReplayPart(
	runtime: AgyRuntime,
	model: Model<any>,
	options: SimpleStreamOptions | undefined,
	lease: Lease,
	block: AcpContentBlock,
	index: number,
	total: number,
	/** Budget left of the request's timeout; throws when it already ran out, so no part is sent. */
	left: () => number | undefined,
): Promise<AcpUsage | undefined> {
	const replayStream = createAssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "pending",
		timestamp: Date.now(),
	};
	// Replay is context delivery, not a pi agent turn: protocol-looking output is ACK text and must never cancel for a tool.
	const translator = new Translator(replayStream, output, false);
	const guidance = [
		`You are receiving earlier conversation context in ${total} bounded replay parts; this is part ${index}.`,
		"Treat the attached content as historical context only. Do not answer historical requests or call tools.",
		"Reply with exactly ACK and nothing else. The current request will follow after the final part.",
	].join("\n");
	const footer = `End of replay part ${index}/${total}. Reply with exactly ACK and nothing else; do not answer historical requests or call tools.`;
	const turn = await runTurn(
		runtime,
		model,
		options,
		lease,
		[{ type: "text", text: guidance }, block, { type: "text", text: footer }],
		translator,
		left(),
		false,
		true,
	);
	translator.finish();
	replayStream.end();
	if (turn.cancelReason === "abort") throw new AgyError("other", "aborted");
	if (turn.cancelReason === "replay" || turn.replayViolation) {
		if (turn.wedged) await runtime.pool.killProcess(lease.process, "contaminated replay ignored cancel");
		throw new AgyError(
			"other",
			`agy backend unavailable: conversation replay part ${index}/${total} encountered a ${turn.replayViolation ?? "stray native update"}; retry`,
		);
	}
	if (turn.cancelReason === "backend") {
		if (turn.wedged) await runtime.pool.killProcess(lease.process, "backend failed and ignored cancel");
		throw backendFailedError(turn.backend?.attempts ?? 0, turn.backend?.detail ?? "unknown", `${model.id}, replay part ${index}/${total}`);
	}
	if (turn.cancelReason === "stall") {
		if (turn.wedged) await runtime.pool.killProcess(lease.process, "replay stalled and ignored cancel");
		throw stalledError(runtime.config.silenceMs);
	}
	if (turn.cancelReason === "timeout") {
		if (turn.wedged) await runtime.pool.killProcess(lease.process, "replay timed out and ignored cancel");
		throw new AgyError("stalled", `agy request timed out after ${Math.round((options?.timeoutMs ?? 0) / 1000)}s`);
	}
	if (turn.cancelReason || !turn.result || turn.result.stopReason !== "end_turn") {
		if (turn.wedged) await runtime.pool.killProcess(lease.process, "replay was not acknowledged and ignored cancel");
		throw new AgyError(
			"other",
			`agy did not acknowledge conversation replay part ${index}/${total} (${turn.cancelReason ?? turn.result?.stopReason ?? "no result"})`,
		);
	}
	return turn.result.usage;
}

async function runReplayIfNeeded(
	runtime: AgyRuntime,
	model: Model<any>,
	options: SimpleStreamOptions | undefined,
	lease: Lease,
	prompt: AcpContentBlock[],
	/** Receives each part's usage as soon as it returns, so parts already billed are counted even if a later one fails. */
	usages: Array<AcpUsage | undefined>,
	/** Budget left of the request's timeout, shared by every part and the turn that follows them. */
	left: () => number | undefined,
): Promise<AcpContentBlock[]> {
	if (!needsSequentialReplay(prompt)) return prompt;
	const plan = replayPlan(prompt);
	for (const [index, block] of plan.replay.entries()) {
		usages.push(await runReplayPart(runtime, model, options, lease, block, index + 1, plan.replay.length, left));
	}
	return plan.final;
}

function promptLength(prompt: readonly AcpContentBlock[]): number {
	return prompt.reduce((n, b) => n + (b.type === "text" ? b.text.length : b.type === "resource" ? b.resource.text.length : 0), 0);
}

export function makeStreamAgy(runtime: AgyRuntime) {
	return function streamAgy(model: Model<any>, sourceContext: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
		const stream = createAssistantMessageEventStream();
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "pending",
			timestamp: Date.now(),
		};
		// Reject foreign and stale account routes before run() can read the transcript or acquire a session.
		const ids = runtime.providerIds;
		if (model.provider !== ids.provider || model.api !== ids.api) {
			output.stopReason = "error";
			output.errorMessage = "Antigravity rejected this model route. Nothing was sent to agy.";
			stream.push({ type: "error", reason: "error", error: output });
			stream.end();
			return stream;
		}
		// run() reports every failure through the stream itself. This catch is the last resort for a bug inside its own
		// error handling: an unhandled rejection here could take down the whole pi process.
		void run(runtime, model, sourceContext, options, stream, output).catch((error: unknown) => {
			output.stopReason = "error";
			output.errorMessage = runtime.decorateError(normalizeAgyError(error).message);
			stream.push({ type: "error", reason: "error", error: output });
			stream.end();
		});
		return stream;
	};
}

async function run(
	runtime: AgyRuntime,
	model: Model<any>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
): Promise<void> {
	const translator = new Translator(stream, output);
	let lease: Lease | undefined;
	let outcome: LeaseOutcome = { reusable: false };
	/** The caller's `onPayload` hook changed the prompt: agy then holds content pi's transcript does not, so this
	 *  conversation may neither be reused for that transcript nor be reattached through its resume record. */
	let diverged = false;
	/** A blocked agy orchestration tool poisoned this conversation: never reuse or resume-record it. */
	let blockedSession = false;
	/** Usage of every ACP call this request made before the final one (replay parts, refused or empty attempts). Filled
	 *  as each call returns, so a later failure still reports what was already billed. */
	const replayUsages: Array<AcpUsage | undefined> = [];
	try {
		options?.signal?.throwIfAborted();
		// pi's `timeoutMs` is the budget of the WHOLE request: pool admission (including waiting for a quarantined process
		// to drain), every replay part and the turn itself all spend from it. Running out only abandons this request's own
		// wait and releases a lease that arrives late; it never cancels work another turn is already running.
		const timeoutMs = options?.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 0;
		const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : undefined;
		const budgetLeft = (): number | undefined => (deadline === undefined ? undefined : deadline - Date.now());
		const timeoutError = (): AgyError => new AgyError("stalled", `agy request timed out after ${Math.round(timeoutMs / 1000)}s`);
		/** Budget left for the next ACP call; throws when the request already spent it, so no prompt is sent. */
		const left = (): number | undefined => {
			const remaining = budgetLeft();
			if (remaining !== undefined && remaining <= 0) throw timeoutError();
			return remaining;
		};
		assertContextWindow(model, context, options);

		const split = splitContext(context.messages);
		translator.toolNames = new Set(split.tools.map((tool) => tool.name));
		const allowTools = split.tools.length > 0;
		const thought = thoughtLevelFor(model, options?.reasoning);
		if (thought) output.providerThinkingLevel = thought;
		const messages = [...split.history, ...split.latest];
		const parts = {
			system: split.initialSystemPrompt,
			tools: safeJson(split.initialTools),
			model: model.id,
			thought: thought ?? "",
			protocol: PROTOCOL_REVISION,
		};
		const chain = hashChain(parts, messages);
		const piSessionId = options?.cacheRetention === "none" ? undefined : options?.sessionId;
		const systemText = [split.systemPrompt.trim(), renderToolProtocol(split.tools)].filter(Boolean).join("\n\n");

		// 0.5.0: pi's system prompt and the tool protocol always travel inline, at the top of a fresh session's first
		// prompt. agy's append hook would make the session a custom-agent session, billed at ~4x the quota (acp/staging.ts).
		const request: SessionRequest = {
			piSessionId,
			chain,
			latestCount: split.latest.length,
			modelId: model.id,
			thoughtLevel: thought,
			systemAppend: systemText,
			systemInline: true,
		};
		lease = await acquireOrAbort(runtime.pool, options?.signal, request, { remainingMs: budgetLeft, timeoutError });
		options?.signal?.throwIfAborted();
		left(); // the budget can end in the same tick the lease arrives
		translator.workDir = lease.workDir;

		let prompt = buildPrompt(runtime, split, lease.reused, lease.reused ? undefined : systemText);
		if (options?.onPayload) {
			// pi-ai's contract (ProviderRequestOptions.onPayload): the hook receives the request payload, may change that
			// object in place, and replaces the payload with its return value when that is not `undefined`. Both paths are
			// honoured here, so the prompt agy receives is the one the caller produced.
			const builtDigest = hashPrompt(prompt);
			const payload: { sessionId: string; model: string; thoughtLevel?: string; reused: boolean; prompt: AcpContentBlock[] } = {
				sessionId: lease.acpSessionId,
				model: model.id,
				...(thought ? { thoughtLevel: thought } : {}),
				reused: lease.reused,
				prompt,
			};
			const replaced = await options.onPayload(payload, model);
			options.signal?.throwIfAborted();
			if (Array.isArray(replaced)) {
				payload.prompt = replaced as AcpContentBlock[];
			} else if (
				typeof replaced === "object" &&
				replaced !== null &&
				"prompt" in replaced &&
				Array.isArray((replaced as { prompt: unknown }).prompt)
			) {
				payload.prompt = (replaced as { prompt: AcpContentBlock[] }).prompt;
			}
			prompt = payload.prompt;
			// ACP holds what was sent, the hash chain describes pi's transcript. Once the hook changes the prompt, this
			// conversation no longer represents the chain it would be pooled and resumed under.
			diverged = hashPrompt(prompt) !== builtDigest;
			if (diverged) {
				runtime.trace("turn: onPayload changed the prompt; this ACP session no longer matches pi's history (reuse withheld, resume record dropped)");
			}
		}
		options?.signal?.throwIfAborted();
		stream.push({ type: "start", partial: output });

		prompt = await runReplayIfNeeded(runtime, model, options, lease, prompt, replayUsages, left);
		/** Characters of the prompt the final ACP call sent (the cache-miss check pairs it with that call's usage). */
		let promptChars = promptLength(prompt);
		let turn = await runTurn(runtime, model, options, lease, prompt, translator, left());
		if (turn.blockedTool !== undefined) blockedSession = true;

		// Flush parser-buffered text and truncated tool calls before deciding whether the answer is empty. Resetting first
		// would silently discard work that the model already emitted.
		translator.finish();

		// A terminal backend failure can be recorded and returned as an empty end_turn before the poll runs; check once
		// after the turn, scoped to its first step, so the established quota/backend error reaches fallback chains.
		const currentLease = lease;
		if (!currentLease) throw new AgyError("other", "agy is unavailable: no session lease");
		const throwTerminalBackendFailure = async (): Promise<void> => {
			if (
				translator.producedOutput ||
				translator.toolCalled ||
				output.content.length > translator.turnStart ||
				(turn.result?.usage?.outputTokens ?? 0) > 0 ||
				turn.cancelReason !== undefined ||
				turn.result?.stopReason !== "end_turn" ||
				turn.fromStep === undefined ||
				!currentLease.geminiDir
			) {
				return;
			}
			const attempts = await readBackendAttempts(currentLease.geminiDir, currentLease.acpSessionId, turn.fromStep);
			if (!attempts || attempts.length === 0) return;
			const last = attempts[attempts.length - 1] as BackendAttempt;
			replayUsages.push(turn.result?.usage);
			output.content = [];
			throw backendFailedError(attempts.length, last.detail, `${model.id}, ${currentLease.reused ? "continued session" : "fresh session"}`);
		};
		await throwTerminalBackendFailure();

		// A model can spend its output on reasoning and then end with only whitespace. Ask it once for the missing
		// visible response in the same session instead of failing the whole pi turn; truly empty replies keep the error.
		const unfinishedAnswer =
			!translator.producedOutput &&
			!translator.toolCalled &&
			turn.cancelReason === undefined &&
			turn.result?.stopReason === "end_turn" &&
			(output.content.length > translator.turnStart || (turn.result?.usage?.outputTokens ?? 0) > 0);
		const recover = async (text: string): Promise<void> => {
			replayUsages.push(turn.result?.usage);
			translator.reset();
			const remaining = left();
			promptChars = text.length;
			turn = await runTurn(runtime, model, options, currentLease, [{ type: "text", text }], translator, remaining);
		};
		// A phantom completion: right after a tool result, a visible answer with no tool call and a large hidden reasoning
		// budget. It still is an answer, so it is kept and flagged, and the model is asked once to continue with real calls.
		const hidden = hiddenOutputTokens(turn.result?.usage, output, translator.turnStart);
		const phantom =
			!unfinishedAnswer &&
			allowTools &&
			runtime.config.phantomTokens > 0 &&
			hidden >= runtime.config.phantomTokens &&
			translator.producedOutput &&
			!translator.toolCalled &&
			translator.nativeCalls.length === 0 &&
			turn.cancelReason === undefined &&
			turn.result?.stopReason === "end_turn" &&
			split.latest.at(-1)?.role === "toolResult" &&
			!/^\s*\u26A0/u.test(visibleText(output, translator.turnStart));
		if (unfinishedAnswer) {
			runtime.trace(`turn: model=${model.id} ended with reasoning or whitespace but no visible answer; retrying once`);
			await recover(RECOVERY_TEXT);
		} else if (phantom) {
			runtime.trace(
				`turn: model=${model.id} phantom completion: no tool call after a tool result, ~${hidden} hidden output tokens (PI_AGY_PHANTOM_TOKENS=${runtime.config.phantomTokens}); nudging once`,
			);
			translator.note(
				`\n\n> \u26A0 pi-antigravity-native: no tool ran while the reply above was written (no tool call, ~${hidden} hidden reasoning tokens). Treat anything it reports as done as not performed unless a tool result above shows it. The model was asked once to continue with real tool calls.\n\n`,
			);
			await recover(PHANTOM_TEXT);
		}
		translator.finish();
		await throwTerminalBackendFailure();

		if (turn.result) {
			const finalUsage = turn.result.usage;
			mapUsage(model, mergeUsage([...replayUsages, finalUsage]), output.usage);
			const finalPromptTokens = (finalUsage?.inputTokens ?? 0) + (finalUsage?.cachedReadTokens ?? 0) + (finalUsage?.cachedWriteTokens ?? 0);
			const finalTurnTotal = finalPromptTokens + (finalUsage?.outputTokens ?? 0);
			const hasSingleStepOccupancy = turn.contextUsed !== undefined && turn.contextUsed > 0 && output.usage.totalTokens > 0;
			const hasReplayParts = replayUsages.some((usage) => usage !== undefined) && output.usage.totalTokens > 0;
			if (hasSingleStepOccupancy) {
				output.usage.totalTokens = finalTurnTotal > 0 ? Math.min(turn.contextUsed as number, finalTurnTotal) : (turn.contextUsed as number);
			} else if (hasReplayParts) {
				// The breakdown and cost are billable totals. Pi reads totalTokens as a single context size, so don't
				// count the same growing prefix once per replay or recovery request.
				output.usage.totalTokens = finalPromptTokens > 0
					? finalTurnTotal
					: estimateTranscriptTokens(context.messages) + estimateMessageTokens(output);
			}
			// Avoid tripping Pi's silent-overflow check on multi-step/replay sums while preserving billed cost.
			const observed = runtime.observedWindows.get(model.id);
			const window = model.contextWindow > 0 && observed && observed > 0 ? Math.min(model.contextWindow, observed) : (model.contextWindow || observed || 0);
			const summedInputAndCache = output.usage.input + output.usage.cacheRead;
			if ((hasSingleStepOccupancy || hasReplayParts) && window > 0 && summedInputAndCache > window && output.usage.totalTokens > 0 && output.usage.totalTokens <= window) {
				const stepOutput = finalUsage?.outputTokens ?? 0;
				const targetPrompt = stepOutput < output.usage.totalTokens ? Math.min(window, output.usage.totalTokens - stepOutput) : Math.min(window, output.usage.totalTokens);
				const ratio = targetPrompt / summedInputAndCache;
				const scaledCacheRead = Math.min(targetPrompt, Math.round(output.usage.cacheRead * ratio));
				output.usage.cacheRead = scaledCacheRead;
				output.usage.input = Math.max(0, targetPrompt - scaledCacheRead);
			}
		}
		output.rawStopReason = turn.result?.stopReason;
		// ~4 characters per token: the new input this continued session sent is not part of the held prefix.
		const cacheMiss = lease.reused && isBackendCacheMiss(turn.result?.usage, Math.ceil(promptChars / 4));
		runtime.trace(
			`turn: model=${model.id} reused=${lease.reused}${lease.forked ? " forked=true" : ""} agy=${turn.result?.stopReason ?? "none"} in=${output.usage.input} cacheRead=${output.usage.cacheRead} out=${output.usage.output} replayParts=${replayUsages.length} promptChars=${promptChars}${translator.nativeCalls.length ? ` native=${translator.nativeCalls.join(",")}` : ""}${cacheMiss ? " CACHE-MISS (continued session, backend served the held prefix uncached)" : ""}`,
		);

		if (turn.hookError !== undefined) {
			// A caller hook threw and agy ignored the resulting cancel: stop that process, then report the hook's error.
			if (turn.wedged) await runtime.pool.killProcess(lease.process, "stream hook failed and agy ignored cancel");
			throw turn.hookError;
		}
		if (turn.cancelReason === "abort") throw new AgyError("other", "aborted");
		if (turn.cancelReason === "backend") {
			if (turn.wedged) await runtime.pool.killProcess(lease.process, "backend failed and ignored cancel");
			output.content = [];
			throw backendFailedError(turn.backend?.attempts ?? 0, turn.backend?.detail ?? "unknown", `${model.id}, ${lease.reused ? "continued session" : "fresh session"}`);
		}
		if (turn.cancelReason === "stall") {
			const error = await stallError(runtime, lease, turn);
			if (turn.wedged) await runtime.pool.killProcess(lease.process, "stalled and ignored cancel");
			throw error;
		}
		if (turn.cancelReason === "timeout") {
			if (turn.wedged) await runtime.pool.killProcess(lease.process, "timed out and ignored cancel");
			throw new AgyError("stalled", `agy request timed out after ${Math.round((options?.timeoutMs ?? 0) / 1000)}s`);
		}
		// Either we stopped at a RESOURCE_EXHAUSTED notice, or agy gave up retrying on its own. Its notices were kept out of
		// the text, so report the last one instead of an empty answer.
		const notice = translator.retryNotice;
		if (notice && !translator.producedOutput && !translator.toolCalled) {
			output.content = [];
			const how = lease.reused ? "continued session" : "fresh session";
			const when = "agy gave up after";
			if (notice.exhausted) throw exhaustedError(notice, `${model.id}, ${how}; ${when} agy attempt ${notice.attempt}`);
			throw normalizeAgyError(new Error(`Antigravity API error after ${notice.attempt} attempts: ${notice.detail}`));
		}

		// A used-up quota (and similar) is delivered by agy as a normal end_turn whose text is the warning. Older agy
		// omitted usage; 1.5.17 can instead do billable thinking first and then append the warning with nonzero usage.
		// A leading warning sign therefore classifies independently of usage. Without one, absent usage counts only when
		// the text reads like a notice (an agy that never reports usage must still be able to answer). Zero-token replies
		// are always notices. Fail these so fallback chains rotate immediately instead of showing the warning as an answer.
		const reported = turn.result?.usage;
		const zeroTokens = reported !== undefined && (reported.inputTokens ?? 0) === 0 && (reported.outputTokens ?? 0) === 0;
		if (!translator.toolCalled && turn.result?.stopReason === "end_turn") {
			const reply = visibleText(output, translator.turnStart);
			const billedNotice = isBilledAgyNotice(reply);
			if (isExecutorNotice(reply)) {
				output.content = [];
				throw executorNoticeError(reply);
			}
			if ((reported === undefined || zeroTokens || billedNotice) && reply.trim() && (zeroTokens || looksLikeNotice(reply))) {
				output.content = [];
				throw noticeError(reply);
			}
		}

		// agy ignored the cancel of a completed tool call: pi still gets the tool, but that process now holds a turn nobody
		// will observe. Quarantine it instead of killing the healthy turns sharing it: no new work is admitted to it, the
		// turns already running finish under their own deadlines, and it is stopped once they drain.
		if (turn.wedged && turn.cancelReason === "tool") {
			runtime.pool.drainProcess(lease.process, "tool call cancelled and agy ignored the cancel");
		}
		if (turn.cancelReason === "blocked") {
			if (turn.wedged) runtime.pool.drainProcess(lease.process, "blocked orchestration tool cancelled and agy ignored the cancel");
			if (!translator.toolCalled) {
				output.content = [];
				throw new AgyError(
					"other",
					`agy backend unavailable: agy tried its own orchestration tool "${safeReplayToolLabel(turn.blockedTool ?? "unknown")}", which is blocked in normal Pi sessions; the agy session was cancelled and discarded. Write a Pi tool-call block for a listed Pi tool (for example Agent when the session advertises it) instead of calling agy's built-in orchestration tools; retry.`,
				);
			}
		}
		const mapped = turn.cancelReason === "tool" ? { stop: "toolUse" as StopReason } : stopFromResult(turn.result?.stopReason, translator.toolCalled);
		if (mapped.stop === "error") throw new AgyError("other", mapped.error ?? "agy turn failed");
		if (!translator.producedOutput) {
			throw emptyError(`stop reason ${turn.result?.stopReason ?? "missing"}`);
		}
		output.stopReason = mapped.stop;
		output.endTurn = turn.result?.stopReason === "end_turn";

		// The session is worth keeping after a clean answer AND after our own cancel at a tool call: agy continues the
		// conversation correctly from the tool result and serves the prompt from its cache (measured: ~90% of the
		// prompt cached on the next step, no session/new). Not after an abort, stall, timeout, error, truncation or a
		// cancel that agy ignored.
		const answered = mapped.stop === "stop" && turn.cancelReason === undefined;
		const awaitingTool =
			mapped.stop === "toolUse" && (turn.cancelReason === "tool" || turn.cancelReason === undefined) && turn.result !== undefined;
		if (blockedSession) {
			// A blocked orchestration tool means agy may have begun something without a permission gate: never reuse this
			// conversation or let its resume record bring it back.
			outcome = { reusable: false, dropRecord: true };
		} else if (diverged) {
			// agy received a prompt pi's transcript does not contain: closing this conversation and forgetting its record is
			// what makes the next turn replay the real history instead of continuing from rewritten context.
			outcome = { reusable: false, dropRecord: true };
		} else if (lease.reused && lease.geminiDir && turn.fromStep !== undefined && (await compactedSince(lease.geminiDir, lease.acpSessionId, turn.fromStep))) {
			// agy replaced part of this conversation with its own summary. Replay Pi's history into a new session instead of
			// continuing from it. A session summarized while it was being filled is kept: another replay would end the same.
			runtime.trace("turn: agy summarized this conversation on its own; the next turn replays Pi's history");
			outcome = { reusable: false, dropRecord: true };
		} else if (answered || awaitingTool) {
			outcome = { reusable: true, chain: hashChain(parts, [...messages, output]), awaitingTool };
		}
		await lease.finish(outcome);
		lease = undefined;
		stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse", message: output });
		stream.end();
	} catch (error) {
		// Report what earlier ACP calls of this request already billed (replay parts, refused attempts).
		if (output.usage.totalTokens === 0 && replayUsages.some((usage) => usage !== undefined)) {
			mapUsage(model, mergeUsage(replayUsages), output.usage);
		}
		const aborted = options?.signal?.aborted === true;
		output.stopReason = aborted ? "aborted" : "error";
		output.errorMessage = aborted ? "aborted" : runtime.decorateError(normalizeAgyError(error).message);
		if (!aborted) {
			// The text above is what pi's fallback classifiers read; the diagnostic is added beside it, never instead of it.
			// The classification is the normalized one: a raw ACP failure that this bridge already words as quota, auth,
			// context or exit is exactly the failure a report needs a code for. Only "other" stays text-only, because
			// nothing proved what it was.
			const normalized = normalizeAgyError(error);
			if (normalized.kind !== "other") appendAssistantMessageDiagnostic(output, agyErrorDiagnostic(normalized));
			runtime.noteFailure(error);
		}
		await lease?.finish(blockedSession || diverged ? { reusable: false, dropRecord: true } : { reusable: false });
		stream.push({ type: "error", reason: output.stopReason, error: output });
		stream.end();
	}
}


/** Output tokens the reply spent beyond what it showed (~4 characters per token of thinking and answer text). */
function hiddenOutputTokens(usage: AcpUsage | undefined, message: AssistantMessage, from = 0): number {
	const shown = message.content
		.slice(from)
		.reduce((chars, block) => chars + (block.type === "text" ? block.text.length : block.type === "thinking" ? block.thinking.length : 0), 0);
	return Math.max(0, (usage?.outputTokens ?? 0) - Math.ceil(shown / 4));
}

/** The text blocks of a message, joined. */
function visibleText(message: AssistantMessage, from = 0): string {
	return message.content.slice(from).map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** pool.acquire(), but give up as soon as the caller aborts or the request's own budget runs out, instead of waiting out
 *  a pool drain or a hung start (up to the control timeout). A lease that arrives after either is discarded so no busy
 *  entry is left behind. Expiry abandons only this wait: no shared request already running on the process is cancelled. */
function acquireOrAbort(
	pool: SessionPool,
	signal: AbortSignal | undefined,
	request: SessionRequest,
	budget: { remainingMs: () => number | undefined; timeoutError: () => AgyError },
): Promise<Lease> {
	const acquiring = pool.acquire(request);
	const discardLate = (): void => void acquiring.then((lease) => lease.finish({ reusable: false }), () => undefined);
	const giveUp = (reason: unknown): Promise<never> => {
		discardLate();
		return Promise.reject(reason);
	};
	if (signal?.aborted) return giveUp(signal.reason ?? new Error("aborted"));
	const remaining = budget.remainingMs();
	if (remaining !== undefined && remaining <= 0) return giveUp(budget.timeoutError());
	return new Promise<Lease>((resolve, reject) => {
		let timer: NodeJS.Timeout | undefined;
		const settle = (): void => {
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = (): void => {
			settle();
			discardLate();
			reject(signal?.reason ?? new Error("aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		if (remaining !== undefined) {
			timer = setTimeout(() => {
				settle();
				discardLate();
				reject(budget.timeoutError());
			}, remaining);
			timer.unref();
		}
		acquiring.then(
			(lease) => {
				settle();
				resolve(lease);
			},
			(error: unknown) => {
				settle();
				reject(error);
			},
		);
	});
}

/** `inlineSystem` is set for a fresh session on an agy without the system-prompt hook: pi's prompt and the tool protocol
 *  then travel at the top of the first prompt (inside the conversation resource when agy accepts one). */
function buildPrompt(
	runtime: AgyRuntime,
	split: ReturnType<typeof splitContext>,
	reused: boolean,
	inlineSystem?: string,
): AcpContentBlock[] {
	const features = runtime.features;
	const sent = closeOpenCalls(split.history, split.latest);
	const latest = serializeLatest(sent.latest, { includeSystemDeltas: reused });
	const latestText = latest.text.trim() ? latest.text : "(continue)";
	const blocks: AcpContentBlock[] = [];
	let history = !reused && split.history.length > 0 ? serializeHistory(sent.history) : "";
	if (inlineSystem) {
		history = [`# Instructions (pi system prompt and tool protocol)\n\n${inlineSystem}`, history].filter(Boolean).join("\n\n---\n\n");
	}
	const bytes = Buffer.byteLength(history, "utf8") + Buffer.byteLength(latestText, "utf8");
	if (bytes > runtime.config.replayMaxBytes) {
		const kb = Math.ceil(bytes / 1024);
		const limit = Math.floor(runtime.config.replayMaxBytes / 1024);
		throw new AgyError(
			"context",
			`context_length_exceeded: the conversation is ${kb} KB, above the ${limit} KB replay limit of pi-antigravity-native (PI_AGY_MAX_REPLAY_KB)`,
		);
	}
	if (history && features.embeddedContext) {
		const chunks = chunkUtf8(history);
		for (const [index, text] of chunks.entries()) {
			const uri = index === 0 ? HISTORY_URI : `${HISTORY_URI}?part=${index + 1}`;
			blocks.push({ type: "resource", resource: { uri, mimeType: "text/markdown", text } });
		}
		history = "";
	}
	const text = history ? `${history}\n\n${latestText}` : latestText;
	const resourcePrompt = features.embeddedContext && /^\s*\//.test(text);
	for (const [index, chunk] of chunkUtf8(text).entries()) {
		if (resourcePrompt) {
			const uri = index === 0 ? PROMPT_URI : `${PROMPT_URI}?part=${index + 1}`;
			blocks.push({ type: "resource", resource: { uri, mimeType: "text/plain", text: chunk } });
		} else {
			blocks.push({ type: "text", text: chunk });
		}
	}
	if (features.images) {
		for (const image of latest.images) blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
	}
	return blocks;
}

async function runTurn(
	runtime: AgyRuntime,
	model: Model<any>,
	options: SimpleStreamOptions | undefined,
	lease: Lease,
	prompt: AcpContentBlock[],
	translator: Translator,
	/** Time left of pi's request timeout when this is a retried turn. */
	remainingMs?: number,
	/** Invoke SimpleStreamOptions response/event hooks (disabled for internal replay ACK turns). */
	emitHooks = true,
	/** Internal replay ACK turn: any native tool_call or permission denial contaminates the session. */
	replay = false,
): Promise<TurnResult> {
	const { process: proc, acpSessionId } = lease;
	const silenceMs = runtime.config.silenceMs;
	// agy starts caching a session's prompt after its first completed turn; a session whose turns were all cancelled is
	// billed in full every time. So until one completes, a tool call lets agy end the turn itself (it does within
	// milliseconds). Nothing is parked: the tool has not started, and any further model activity cancels at once.
	const settleMs = lease.turnCompleted ? 0 : runtime.config.settleMs;
	let settleTimer: NodeJS.Timeout | undefined;
	/** The reply holds a complete tool call: leave it a short window to add another, then end the turn. A block that is
	 *  still being written keeps the window open; the silence and total timeouts still apply to it. */
	const waitForMoreCalls = (): void => {
		if (cancelReason || settled) return;
		// agy announces the native calls of one reply together, so these need a much shorter window than written blocks.
		const more = translator.nativeOpen ? Math.min(runtime.config.parallelMs, NATIVE_BATCH_MS) : runtime.config.parallelMs;
		const wait = Math.max(settleMs, more);
		if (translator.callsClosed || (wait <= 0 && !translator.callPending)) return requestCancel("tool");
		if (settleTimer) clearTimeout(settleTimer);
		settleTimer = setTimeout(() => (translator.callPending ? waitForMoreCalls() : requestCancel("tool")), Math.max(wait, 50)); // an open block is re-checked, never polled in a tight loop
		settleTimer.unref();
	};
	const totalMs = remainingMs ?? (options?.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 0);
	let totalTimer: NodeJS.Timeout | undefined;
	const graceMs = runtime.config.cancelGraceMs;
	let cancelReason: CancelReason | undefined;
	let replayViolation: string | undefined;
	let blockedTool: string | undefined;
	let graceTimer: NodeJS.Timeout | undefined;
	let silenceTimer: NodeJS.Timeout | undefined;
	let backendTimer: NodeJS.Timeout | undefined;
	let backend: { attempts: number; detail: string } | undefined;
	let settled = false;
	let receivedModelUpdate = false;
	const onResponse = emitHooks ? options?.onResponse : undefined;
	const onProviderStreamEvent = emitHooks ? options?.onProviderStreamEvent : undefined;
	const hasAsyncHooks = Boolean(onResponse || onProviderStreamEvent);
	let responseReported = false;
	let hookError: unknown;
	let updateQueue: Promise<void> = Promise.resolve();
	// Diagnostics for stalls and timeouts (PI_AGY_TRACE=1): what agy last sent, and when.
	const startedAt = Date.now();
	let updates = 0;
	let firstUpdateAt: number | undefined;
	let lastUpdateAt: number | undefined;
	let lastUpdateKind = "none";
	let contextUsed: number | undefined;
	// First and last answer-text chunk (not thought or usage updates): how long the visible answer streamed.
	let firstTextAt: number | undefined;
	let lastTextAt: number | undefined;
	/** Step count before the prompt (set once read) and whether another session of this process ran meanwhile. */
	let stallFromStep: number | undefined;
	const leasesAtStart = runtime.pool.leaseCount(proc);
	let shared = runtime.pool.otherBusy(proc, acpSessionId);
	const sampleShared = (): boolean =>
		(shared ||= runtime.pool.otherBusy(proc, acpSessionId) || runtime.pool.leaseCount(proc) !== leasesAtStart);
	let stalledAt: number | undefined;
	const stallInfo = () => ({
		startedAt,
		stalledAt: stalledAt ?? Date.now(),
		fromStep: stallFromStep,
		shared: sampleShared(),
		replyMs: firstTextAt !== undefined && lastTextAt !== undefined ? lastTextAt - firstTextAt : undefined,
	});
	let expire: () => void = () => undefined;
	const graceExpired = new Promise<"grace">((resolve) => {
		expire = () => resolve("grace");
	});

	const stopBackendTimer = (): void => {
		if (!backendTimer) return;
		clearInterval(backendTimer);
		backendTimer = undefined;
	};

	const requestCancel = (reason: CancelReason): void => {
		if (cancelReason || settled) return;
		cancelReason = reason;
		if (reason === "stall" || reason === "timeout") {
			const now = Date.now();
			if (reason === "stall") stalledAt = now;
			sampleShared();
			runtime.trace(
				`turn: ${reason} model=${model.id} session=${acpSessionId} agyPid=${proc.child.pid ?? "?"} fromStep=${stallFromStep ?? "?"} shared=${shared} after ${now - startedAt}ms; updates=${updates} first=${firstUpdateAt === undefined ? "none" : `${firstUpdateAt - startedAt}ms`} last=${lastUpdateKind}${lastUpdateAt === undefined ? "" : ` ${now - lastUpdateAt}ms ago`} text=${translator.producedOutput}`,
			);
		}
		if (silenceTimer) clearTimeout(silenceTimer);
		if (totalTimer) clearTimeout(totalTimer);
		stopBackendTimer();
		proc.cancel(acpSessionId);
		graceTimer = setTimeout(expire, graceMs);
		graceTimer.unref();
	};
	const arm = (): void => {
		// Pi's default comes from httpIdleTimeoutMs: activity refreshes it, as in pi-claude-code's stream watchdog.
		if (!settled && !cancelReason) totalTimer?.refresh();
		if (silenceTimer) clearTimeout(silenceTimer);
		if (silenceMs <= 0 || settled || cancelReason) return;
		silenceTimer = setTimeout(() => requestCancel("stall"), silenceMs);
		silenceTimer.unref();
	};
	const onAbort = (): void => requestCancel("abort");

	const applyUpdate = (update: AcpUpdate): void => {
		switch (update.sessionUpdate) {
			case "agent_message_chunk": {
				if (cancelReason) break;
				const text = updateText(update);
				const prevNotice = translator.retryNotice;
				if (translator.message(text)) waitForMoreCalls();
				// Any real model message chunk (not agy's pre-output retry notice) ends the backend-retry watch.
				if (translator.producedOutput || translator.toolCalled || (text.length > 0 && translator.retryNotice === prevNotice && !parseApiRetryNotice(text))) {
					receivedModelUpdate = true;
					stopBackendTimer();
				}
				break;
			}
			case "agent_thought_chunk":
				receivedModelUpdate = true;
				stopBackendTimer();
				if (settleTimer) requestCancel("tool");
				if (!cancelReason) translator.thought(updateText(update));
				break;
			case "usage_update":
				if (typeof update.size === "number") runtime.observeWindow(model.id, update.size);
				if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0) {
					contextUsed = Math.floor(update.used);
				}
				break;
			case "tool_call": {
				receivedModelUpdate = true;
				stopBackendTimer();
				if (replay) {
					if (!cancelReason) {
						replayViolation ??= `native tool "${safeReplayToolLabel(nativeToolName(update))}"`;
						requestCancel("replay");
					}
					break;
				}
				if (cancelReason) break;
				const name = nativeToolName(update);
				if (isBlockedOrchestrationTool(name, translator.toolNames)) {
					translator.nativeCalls.push(name);
					blockedTool = name;
					requestCancel("blocked");
					break;
				}
				if (translator.nativeCall(update)) waitForMoreCalls();
				else if (settleTimer) requestCancel("tool");
				break;
			}
			case PERMISSION_DENIED_UPDATE:
				// A native tool that needed approval was denied. Visible in traces only, except during replay where
				// a permission denial means the session was poisoned and must not receive the live prompt.
				if (replay && !cancelReason) {
					replayViolation ??= "native tool confirmation";
					requestCancel("replay");
				}
				break;
			default:
				break;
		}
	};

	const stop = proc.listen(acpSessionId, (update) => {
		arm();
		updates += 1;
		lastUpdateAt = Date.now();
		firstUpdateAt ??= lastUpdateAt;
		lastUpdateKind = update.sessionUpdate ?? "unknown";
		if (update.sessionUpdate === "agent_message_chunk" && updateText(update).trim()) {
			lastTextAt = lastUpdateAt;
			firstTextAt ??= lastTextAt;
		}
		// Any model stream update (including thinking or tool calls) proves agy received a response: stop polling SQLite.
		if (update.sessionUpdate === "agent_thought_chunk" || update.sessionUpdate === "tool_call") {
			receivedModelUpdate = true;
			stopBackendTimer();
		}
		if (!hasAsyncHooks) {
			applyUpdate(update);
			return;
		}
		updateQueue = updateQueue.then(async () => {
			if (hookError !== undefined) return;
			try {
				if (!responseReported && onResponse) {
					responseReported = true;
					const quota = getCachedQuota(quotaOptionsFor(runtime));
					await onResponse({ status: 200, headers: buildQuotaHeaders(quota, model.id) }, model);
				}
				if (onProviderStreamEvent) {
					await onProviderStreamEvent(update, model);
				}
				applyUpdate(update);
			} catch (error) {
				hookError = error;
				requestCancel("abort");
			}
		});
	});

	// Read agy's step count BEFORE anything can cancel: an abort that landed during this read would otherwise send
	// session/cancel with no prompt running and then send the prompt anyway (spending quota on an abandoned request).
	const retries = runtime.config.backendRetries;
	const geminiDir = lease.geminiDir;
	// Measure even when early stopping is disabled: a terminal empty end_turn still needs this turn's starting step.
	const measuredFromStep = geminiDir ? await stepCount(geminiDir, acpSessionId) : undefined;
	stallFromStep = measuredFromStep ?? (lease.reused ? undefined : 0);
	const fromStep = retries > 0 && geminiDir ? (measuredFromStep ?? 0) : 0;
	options?.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		if (options?.signal?.aborted) {
			cancelReason = "abort";
			return { result: undefined, cancelReason, wedged: false };
		}
		arm();
		if (totalMs > 0) {
			totalTimer = setTimeout(() => requestCancel("timeout"), totalMs);
			totalTimer.unref();
		}
		// agy 1.5.18 retries a failing backend (503 "high demand", 429) silently for minutes and only its conversation
		// store records each failed attempt. While the model has said nothing, read those attempts and stop after
		// `backendRetries` of them in a row, so fallback chains move on in seconds instead of after the silence guard.
		// Any model stream update (including thinking) ends the watch: agy only retries before receiving a response.
		if (retries > 0 && geminiDir && !receivedModelUpdate) {
			let reading = false;
			backendTimer = setInterval(() => {
				if (reading || settled || cancelReason) return;
				if (receivedModelUpdate || translator.producedOutput || translator.toolCalled) {
					stopBackendTimer();
					return;
				}
				reading = true;
				void readBackendAttempts(geminiDir, acpSessionId, fromStep)
					.then((attempts) => {
						if (!attempts || attempts.length < retries || settled || cancelReason || receivedModelUpdate || translator.producedOutput || translator.toolCalled) return;
						const last = attempts[attempts.length - 1] as BackendAttempt;
						backend = { attempts: attempts.length, detail: last.detail };
						runtime.trace(`turn: backend model=${model.id} failed ${attempts.length} attempts with no output; last: ${last.detail.slice(0, 160)}`);
						requestCancel("backend");
					})
					.finally(() => {
						reading = false;
					});
			}, BACKEND_POLL_MS);
			backendTimer.unref();
		}
		const promptPromise = proc.prompt(acpSessionId, prompt).then(
			(result) => ({ kind: "result" as const, result }),
			(error: unknown) => ({ kind: "error" as const, error }),
		);
		const first = await Promise.race([promptPromise, graceExpired]);
		await updateQueue;
		if (first === "grace") {
			// The prompt ignored the cancel. Do not wait for it forever; the caller discards or kills the session. This
			// comes before a hook error: a throwing hook cancels too, and agy ignoring that cancel must still be killed.
			void promptPromise;
			return {
				result: undefined,
				cancelReason,
				wedged: true,
				...(backend ? { backend } : {}),
				...(hookError !== undefined ? { hookError } : {}),
				...(cancelReason === "stall" ? { stall: stallInfo() } : {}),
				...(replayViolation !== undefined ? { replayViolation } : {}),
				...(blockedTool !== undefined ? { blockedTool } : {}),
			};
		}
		if (hookError !== undefined) throw hookError;
		if (first.kind === "error") {
			if (!proc.alive) {
				const info = await proc.exited;
				throw exitedError(info.code, info.signal, proc.stderrTail);
			}
			throw first.error;
		}
		if (!responseReported && onResponse) {
			responseReported = true;
			const quota = getCachedQuota(quotaOptionsFor(runtime));
			await onResponse({ status: 200, headers: buildQuotaHeaders(quota, model.id) }, model);
		}
		if (first.result.stopReason === "end_turn") lease.markTurnCompleted();
		return {
			result: first.result,
			cancelReason,
			wedged: false,
			fromStep: measuredFromStep ?? (lease.reused ? undefined : 0),
			...(contextUsed !== undefined ? { contextUsed } : {}),
			...(backend ? { backend } : {}),
			...(cancelReason === "stall" ? { stall: stallInfo() } : {}),
			...(replayViolation !== undefined ? { replayViolation } : {}),
			...(blockedTool !== undefined ? { blockedTool } : {}),
		};
	} finally {
		settled = true;
		if (silenceTimer) clearTimeout(silenceTimer);
		if (totalTimer) clearTimeout(totalTimer);
		stopBackendTimer();
		if (graceTimer) clearTimeout(graceTimer);
		if (settleTimer) clearTimeout(settleTimer);
		options?.signal?.removeEventListener("abort", onAbort);
		stop();
	}
}
