// Transcript handling for the agy provider.
//
// pi owns the loop: every turn it hands us the whole message list. agy has no
// way to receive native tool calls, so the history is replayed as markdown
// (tool calls in protocol form) and the trailing input becomes the prompt.
// Nothing here does I/O; the same input always produces the same output, which
// is what lets the session pool decide whether a warm ACP session may be reused.

import { createHash } from "node:crypto";
import {
	getCurrentSystemPrompt,
	getCurrentTools,
	type AssistantMessage,
	type ImageContent,
	type Message,
	type SystemMessage,
	type TextContent,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { jsonSafe, renderToolSection, safeJson, TOOL_TAG, type ToolDef } from "./tool-protocol.ts";
import type { AcpContentBlock } from "./acp/types.ts";

export interface SplitContext {
	/** Effective current system prompt (all system messages folded) — used for fresh sessions. */
	systemPrompt: string;
	/** Effective current tool declarations — used for fresh sessions and tool-name recognition. */
	tools: ToolDef[];
	/** Leading system prompt before the first non-system message — anchors hashChain[0] so mid-conversation deltas keep the warm session cache. */
	initialSystemPrompt: string;
	/** Leading tool declarations before the first non-system message — anchors hashChain[0]. */
	initialTools: ToolDef[];
	history: Message[];
	latest: Message[];
}

export interface SerializedLatest {
	text: string;
	images: ImageContent[];
}

export interface HashParts {
	system: string;
	tools: string;
	model: string;
	thought: string;
	/** Revision of the bridge's static tool-protocol text (`PROTOCOL_REVISION`). A pooled or resumed agy session holds the
	 *  protocol it was started with and is never sent it again, so a protocol change must start sessions afresh (0.5.18). */
	protocol: string;
}

const HISTORY_HEADING = "# Conversation so far (replayed by pi)";
const IMAGE_OMITTED = "[image omitted]";
const REASONING_OMITTED = "[reasoning omitted]";

type ImageMarker = (image: ImageContent) => string;

const omittedImage: ImageMarker = () => IMAGE_OMITTED;

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function isDeadAssistant(message: Message): boolean {
	return (
		message.role === "assistant" &&
		(message.stopReason === "error" || message.stopReason === "aborted") &&
		message.content.length === 0
	);
}

/** Drop failed assistant turns (error/aborted) that emitted tool calls and whose calls all have stale toolResults,
 *  together with those results. A failed turn with an unanswered call stays so closeOpenCalls still closes it, and
 *  partial prose from an aborted assistant without tool calls stays. Results belonging to live earlier calls or
 *  standalone results are never dropped. */
function dropFailedToolTurns(messages: readonly Message[]): Message[] {
	const lastResultIndex = new Map<string, number>();
	for (const [index, message] of messages.entries()) {
		if (message.role === "toolResult") lastResultIndex.set(message.toolCallId, index);
	}
	const droppedAssistants = new Set<number>();
	const droppedCallIds = new Set<string>();
	for (const [index, message] of messages.entries()) {
		if (isDeadAssistant(message)) {
			droppedAssistants.add(index);
			continue;
		}
		if (message.role !== "assistant" || (message.stopReason !== "error" && message.stopReason !== "aborted")) continue;
		const calls = message.content.filter((block) => block.type === "toolCall");
		if (calls.length === 0) continue;
		if (!calls.every((call) => (lastResultIndex.get(call.id) ?? -1) > index)) continue;
		droppedAssistants.add(index);
		for (const call of calls) droppedCallIds.add(call.id);
	}
	if (droppedAssistants.size === 0) return messages.filter((message) => !isDeadAssistant(message));
	const liveCallIds = new Set<string>();
	for (const [index, message] of messages.entries()) {
		if (droppedAssistants.has(index) || message.role !== "assistant") continue;
		for (const block of message.content) if (block.type === "toolCall") liveCallIds.add(block.id);
	}
	const staleCallIds = new Set([...droppedCallIds].filter((id) => !liveCallIds.has(id)));
	return messages.filter((message, index) => {
		if (droppedAssistants.has(index)) return false;
		if (message.role === "toolResult" && staleCallIds.has(message.toolCallId)) return false;
		return true;
	});
}

/**
 * Split pi's message list into the prompt/tool state, the replayable history
 * (up to and including the last usable assistant message) and the trailing
 * input that becomes the next prompt. Leading system messages anchor
 * `initialSystemPrompt`/`initialTools` for hash-chain stability; mid-conversation
 * system deltas stay in place so a reused agy session can receive them inline
 * without breaking the backend prompt cache.
 */
export function splitContext(messages: readonly Message[]): SplitContext {
	let leadingEnd = 0;
	while (leadingEnd < messages.length && messages[leadingEnd]?.role === "system") leadingEnd += 1;
	const leading = messages.slice(0, leadingEnd);
	const initialSystemPrompt = getCurrentSystemPrompt(leading);
	const initialTools = getCurrentTools(leading).map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
	}));
	const systemPrompt = getCurrentSystemPrompt(messages);
	const tools = getCurrentTools(messages).map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
	}));

	// A failed assistant turn carries nothing usable to replay: dead turns and failed tool-call
	// turns with their stale results must not move the split point or reach either half.
	const usable = dropFailedToolTurns(messages.slice(leadingEnd));
	let splitAt = -1;
	for (let index = usable.length - 1; index >= 0; index -= 1) {
		if (usable[index]?.role === "assistant") {
			splitAt = index;
			break;
		}
	}

	if (splitAt < 0) return { systemPrompt, tools, initialSystemPrompt, initialTools, history: [], latest: usable };
	return {
		systemPrompt,
		tools,
		initialSystemPrompt,
		initialTools,
		history: usable.slice(0, splitAt + 1),
		latest: usable.slice(splitAt + 1),
	};
}

function renderUserContent(content: UserMessage["content"], marker: ImageMarker): string {
	if (typeof content === "string") return content.trim();
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") {
			const text = block.text.trim();
			if (text) parts.push(text);
		} else {
			parts.push(marker(block));
		}
	}
	return parts.join("\n");
}

function renderTextResult(content: readonly (TextContent | ImageContent)[], marker: ImageMarker): string {
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") {
			const text = block.text.trimEnd();
			if (text) parts.push(text);
		} else {
			parts.push(marker(block));
		}
	}
	return parts.join("\n");
}

/** Attribute values in the tags we write must not be able to end the attribute or the tag. */
function attr(value: string): string {
	// eslint-disable-next-line no-control-regex
	return value.replace(/["<>\u0000-\u001f]/g, "_");
}

/** A Markdown fence longer than any run of backticks in `text`, so the text can never close it. */
function fenceFor(text: string): string {
	let longest = 0;
	for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
	return "`".repeat(Math.max(3, longest + 1));
}

function renderToolCall(name: string, args: Record<string, unknown>): string {
	return `<${TOOL_TAG} name="${attr(name)}">${safeJson(args)}</${TOOL_TAG}>`;
}

function renderAssistant(message: AssistantMessage, marker: ImageMarker): string {
	const lines: string[] = [];
	for (const block of message.content) {
		if (block.type === "text") {
			const text = block.text.trim();
			if (text) lines.push(text);
		} else if (block.type === "toolCall") {
			lines.push(renderToolCall(block.name, block.arguments));
		}
		// Thinking is not replayed: agy would read it as visible reply text.
	}
	if (lines.length === 0) lines.push(REASONING_OMITTED);
	return ["[assistant]", ...lines].join("\n");
}

/** Tool output is untrusted data (files, command output, web pages). It is put inside a code fence that the content
 *  cannot close, so a result cannot forge its own terminator, a `[user]` header or a second result, and the fenced
 *  text reaches the model byte for byte. The protocol prompt also tells the model to treat it as data. */
function renderToolResult(message: ToolResultMessage, marker: ImageMarker): string {
	const status = message.isError ? "error" : "ok";
	const open = `<pi_tool_result name="${attr(message.toolName)}" id="${attr(message.toolCallId)}" status="${status}">`;
	// Error tool results never attach binary images (they flatten to [image omitted]).
	const body = renderTextResult(message.content, message.isError ? omittedImage : marker);
	const fence = fenceFor(body);
	return `${open}\n${fence}\n${body}\n${fence}\n</pi_tool_result>`;
}

function renderHistoryMessage(message: Message, marker: ImageMarker): string {
	if (message.role === "user") return ["[user]", renderUserContent(message.content, marker)].join("\n").trimEnd();
	if (message.role === "assistant") return renderAssistant(message, marker);
	if (message.role === "toolResult") return renderToolResult(message, marker);
	return "";
}

/** Markdown replay of the history, tool calls written the way the model writes them. */
export function serializeHistory(history: readonly Message[]): string {
	const blocks = history
		.map((message) => renderHistoryMessage(message, omittedImage))
		.filter((block) => block !== "");
	if (blocks.length === 0) return "";
	return [HISTORY_HEADING, ...blocks].join("\n\n");
}

const NOT_RUN = "No result: this call was interrupted before it returned. Do not assume that it ran.";

/** Give every tool call that never got a result (an aborted or failed turn) an explicit one, right where the
 *  conversation goes on. For the text sent to agy only: Pi's messages and their hash chain stay as they are. */
export function closeOpenCalls(history: readonly Message[], latest: readonly Message[]): { history: Message[]; latest: Message[] } {
	const open = new Map<string, string>();
	const close = (messages: readonly Message[], atEnd: boolean): Message[] => {
		const out: Message[] = [];
		const flush = (): void => {
			for (const [toolCallId, toolName] of open) {
				out.push({ role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: NOT_RUN }], isError: true, timestamp: 0 });
			}
			open.clear();
		};
		for (const message of messages) {
			if (message.role === "toolResult") open.delete(message.toolCallId);
			else if (message.role !== "system") flush();
			out.push(message);
			if (message.role === "assistant") for (const block of message.content) if (block.type === "toolCall") open.set(block.id, block.name);
		}
		if (atEnd) flush();
		return out;
	};
	return { history: close(history, false), latest: close(latest, true) };
}

function renderSystemDelta(message: SystemMessage): string {
	const parts: string[] = [];
	const text =
		typeof message.content === "string"
			? message.content.trim()
			: message.content
					.map((block) => (block.type === "text" ? block.text.trim() : IMAGE_OMITTED))
					.filter(Boolean)
					.join("\n");
	if (text) parts.push(text);
	if (message.sections) {
		for (const [name, value] of Object.entries(message.sections)) {
			if (value === null) parts.push(`- System section "${name}" removed.`);
			else if (value.trim()) parts.push(`### System section "${name}" (updated)\n${value.trim()}`);
		}
	}
	if (message.toolsRemoved && message.toolsRemoved.length > 0) {
		parts.push(`Removed pi tools (no longer available): ${message.toolsRemoved.map((tool) => tool.name).join(", ")}`);
	}
	if (message.toolsAdded && message.toolsAdded.length > 0) {
		parts.push(
			[
				"Added/updated pi tools (available via <pi_tool_call>):",
				"",
				message.toolsAdded
					.map((tool) => renderToolSection({ name: tool.name, description: tool.description, parameters: tool.parameters }))
					.join("\n\n"),
			].join("\n"),
		);
	}
	return parts.length > 0 ? `# System update (pi)\n\n${parts.join("\n\n")}` : "";
}

/**
 * Render the trailing input as the prompt. A plain user message contributes its
 * text without a header; tool results keep their protocol form. Images are
 * numbered in order of appearance and returned separately as ACP image blocks.
 * When `includeSystemDeltas` is true (reused sessions), mid-conversation system
 * messages are rendered inline as compact updates; fresh sessions already fold
 * them into the top-level instructions.
 */
export function serializeLatest(
	latest: readonly Message[],
	options: { includeSystemDeltas?: boolean } = {},
): SerializedLatest {
	const images: ImageContent[] = [];
	const marker: ImageMarker = (image) => {
		images.push(image);
		return `[image ${images.length}]`;
	};
	const blocks: string[] = [];
	for (const message of latest) {
		if (message.role === "user") blocks.push(renderUserContent(message.content, marker));
		else if (message.role === "assistant") blocks.push(renderAssistant(message, marker));
		else if (message.role === "toolResult") blocks.push(renderToolResult(message, marker));
		else if (message.role === "system" && options.includeSystemDeltas) blocks.push(renderSystemDelta(message));
	}
	return { text: blocks.filter((block) => block !== "").join("\n\n"), images };
}

/** Canonical JSON: sorted keys, no whitespace. The value is made JSON-safe first (BigInt, cycles, toJSON) so a strange
 *  argument can neither throw nor overflow the stack while hashing. */
function stableJson(value: unknown): string {
	return stableJsonOf(jsonSafe(value));
}

function stableJsonOf(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((item) => stableJsonOf(item)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter((entry) => entry[1] !== undefined)
		.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJsonOf(item)}`).join(",")}}`;
}

function imageDigest(image: ImageContent): string {
	return sha256(`${image.mimeType}\u0000${image.data}`);
}

function canonicalContent(content: readonly (TextContent | ImageContent)[]): unknown[] {
	const items: unknown[] = [];
	for (const block of content) {
		if (block.type === "text") items.push({ t: "text", x: block.text });
		else items.push({ t: "image", mime: block.mimeType, sha256: imageDigest(block) });
	}
	return items;
}

function canonicalUserContent(content: UserMessage["content"]): unknown[] {
	if (typeof content === "string") return [{ t: "text", x: content }];
	return canonicalContent(content);
}

function canonicalAssistantContent(message: AssistantMessage): unknown[] {
	const items: unknown[] = [];
	for (const block of message.content) {
		if (block.type === "text") items.push({ t: "text", x: block.text });
		else if (block.type === "toolCall") items.push({ t: "toolCall", name: block.name, arguments: block.arguments });
		// Thinking, signatures and timestamps are volatile and never hashed.
	}
	return items;
}

/**
 * Stable JSON for one message: sorted keys, no timestamps, usage, diagnostics,
 * response ids or model metadata, images reduced to a digest. Two messages that
 * differ only in volatile fields produce the same string.
 */
export function canonicalMessage(message: Message): string {
	if (message.role === "user") {
		return stableJson({ r: "user", c: canonicalUserContent(message.content) });
	}
	if (message.role === "assistant") {
		return stableJson({ r: "assistant", c: canonicalAssistantContent(message) });
	}
	if (message.role === "toolResult") {
		return stableJson({
			r: "toolResult",
			id: message.toolCallId,
			name: message.toolName,
			error: message.isError,
			c: canonicalContent(message.content),
		});
	}
	const systemContent = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
	const payload: Record<string, unknown> = { r: "system", c: canonicalContent(systemContent) };
	if (message.sections && Object.keys(message.sections).length > 0) payload.sections = message.sections;
	if (message.toolsAdded && message.toolsAdded.length > 0) {
		payload.toolsAdded = message.toolsAdded.map((tool) => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
		}));
	}
	if (message.toolsRemoved && message.toolsRemoved.length > 0) {
		payload.toolsRemoved = message.toolsRemoved.map((tool) => tool.name);
	}
	return stableJson(payload);
}

/**
 * Chain of sha256 digests: one head over the request shape (prompt, tools,
 * model, thought level) and one link per message. A warm session may only be
 * reused while its chain is a strict prefix of the new one.
 */
export function hashChain(parts: HashParts, messages: readonly Message[]): string[] {
	const chain: string[] = [sha256(JSON.stringify([parts.system, parts.tools, parts.model, parts.thought, parts.protocol]))];
	for (const message of messages) {
		const previous = chain[chain.length - 1] ?? "";
		chain.push(sha256(`${previous}\n${canonicalMessage(message)}`));
	}
	return chain;
}

/** True when `next` extends `prev` without rewriting any earlier link. */
export function isLinearContinuation(prev: readonly string[], next: readonly string[]): boolean {
	if (prev.length < 1 || prev.length > next.length) return false;
	for (let index = 0; index < prev.length; index += 1) {
		if (prev[index] !== next[index]) return false;
	}
	return true;
}

/** Digest of the ACP prompt this module's caller built out of pi's transcript. The prompt is what agy adds to its
 *  conversation, so a caller hook that changes it makes that conversation hold something other than the hash chain it is
 *  reused under (see stream.ts). Array identity is irrelevant: equal content gives the same digest. */
export function hashPrompt(prompt: readonly AcpContentBlock[]): string {
	return sha256(stableJson(prompt));
}
