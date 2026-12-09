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
	type TextContent,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import type { AcpContentBlock } from "./acp/types.ts";
import { jsonSafe, safeJson, TOOL_TAG, type ToolDef } from "./tool-protocol.ts";

export interface SplitContext {
	systemPrompt: string;
	tools: ToolDef[];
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

/**
 * Split pi's message list into the prompt/tool state, the replayable history
 * (up to and including the last usable assistant message) and the trailing
 * input that becomes the next prompt. System messages never reach either half:
 * their effect is already folded into `systemPrompt` and `tools`.
 */
export function splitContext(messages: readonly Message[]): SplitContext {
	const systemPrompt = getCurrentSystemPrompt(messages);
	const tools = getCurrentTools(messages).map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
	}));

	const nonSystem = messages.filter((message) => message.role !== "system");
	// An assistant turn that failed before producing content carries nothing to
	// replay: it must not move the split point and must not reach either half.
	const usable = nonSystem.filter((message) => !isDeadAssistant(message));
	let splitAt = -1;
	for (let index = usable.length - 1; index >= 0; index -= 1) {
		if (usable[index]?.role === "assistant") {
			splitAt = index;
			break;
		}
	}

	if (splitAt < 0) return { systemPrompt, tools, history: [], latest: usable };
	return {
		systemPrompt,
		tools,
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
	const body = renderTextResult(message.content, marker);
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

/**
 * Render the trailing input as the prompt. A plain user message contributes its
 * text without a header; tool results keep their protocol form. Images are
 * numbered in order of appearance and returned separately as ACP image blocks.
 */
export function serializeLatest(latest: readonly Message[]): SerializedLatest {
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
	return stableJson({ r: "system", c: canonicalContent(systemContent) });
}

/**
 * Chain of sha256 digests: one head over the request shape (prompt, tools,
 * model, thought level) and one link per message. A warm session may only be
 * reused while its chain is a strict prefix of the new one.
 */
export function hashChain(parts: HashParts, messages: readonly Message[]): string[] {
	const chain: string[] = [sha256(JSON.stringify([parts.system, parts.tools, parts.model, parts.thought]))];
	for (const message of messages) {
		const previous = chain[chain.length - 1] ?? "";
		chain.push(sha256(`${previous}\n${canonicalMessage(message)}`));
	}
	return chain;
}

/** Digest of the ACP prompt this module's caller built out of pi's transcript. The prompt is what agy adds to its
 *  conversation, so a caller hook that changes it makes that conversation hold something other than the hash chain it is
 *  reused under (see stream.ts). Array identity is irrelevant: equal content gives the same digest. */
export function hashPrompt(prompt: readonly AcpContentBlock[]): string {
	return sha256(stableJson(prompt));
}

/** True when `next` extends `prev` without rewriting any earlier link. */
export function isLinearContinuation(prev: readonly string[], next: readonly string[]): boolean {
	if (prev.length < 1 || prev.length > next.length) return false;
	for (let index = 0; index < prev.length; index += 1) {
		if (prev[index] !== next[index]) return false;
	}
	return true;
}
