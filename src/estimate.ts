// Token estimates for the context guard, ported from pi-ai 1.7 `dist/utils/estimate.js` (MIT, earendil-works).
//
// Why a copy: pi maps only some pi-ai entry points for extensions (the root, `/compat`, `/models`, `/oauth`,
// `/providers/all`; see pi-coding-agent `core/extensions/loader.js`). `pi install` uses `--omit=peer`, so an npm-installed
// copy of this package has no pi-ai of its own and `@earendil-works/pi-ai/utils/estimate` fails to load
// ("Cannot find module"). `tests/imports.test.ts` keeps every import on a mapped entry point.

import { getSystemMessageText, type Message, type Usage } from "@earendil-works/pi-ai";

const CHARS_PER_TOKEN = 3.5;
const ESTIMATED_IMAGE_CHARS = 4800;

type Content = string | ReadonlyArray<{ type: string; text?: string }>;
type EstimatedMessage = Message | { role: "system"; content: Content; sections?: Record<string, string | null>; toolsAdded?: unknown; toolsRemoved?: unknown };

export interface ContextEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
}

function safeJson(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "undefined";
	} catch {
		return "[unserializable]";
	}
}

function contentChars(content: Content): number {
	if (typeof content === "string") return content.length;
	let chars = 0;
	for (const block of content) chars += block.type === "text" ? (block.text?.length ?? 0) : ESTIMATED_IMAGE_CHARS;
	return chars;
}

function textTokens(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function toolsTokens(tools: unknown): number {
	return Array.isArray(tools) && tools.length > 0 ? textTokens(safeJson(tools)) : 0;
}

function contextTokensOf(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

export function estimateMessageTokens(message: EstimatedMessage): number {
	if (message.role === "system") {
		const text = getSystemMessageText(message as Parameters<typeof getSystemMessageText>[0]);
		return textTokens(text) + toolsTokens(message.toolsAdded) + toolsTokens(message.toolsRemoved);
	}
	if (message.role === "user" || message.role === "toolResult") return Math.ceil(contentChars(message.content as Content) / CHARS_PER_TOKEN);
	let chars = 0;
	for (const block of message.content) {
		if (block.type === "text") chars += block.text.length;
		else if (block.type === "thinking") chars += block.thinking.length;
		else if (block.type === "toolCall") chars += block.name.length + safeJson(block.arguments).length;
	}
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** The last assistant usage that still describes the current prefix (not aborted, errored or followed by an older insert). */
function lastUsage(messages: readonly EstimatedMessage[]): { usage: Usage; index: number } | undefined {
	let latestPrefix = Number.NEGATIVE_INFINITY;
	let found: { usage: Usage; index: number } | undefined;
	messages.forEach((message, index) => {
		const timestamp = "timestamp" in message && typeof message.timestamp === "number" ? message.timestamp : latestPrefix;
		if (
			message.role === "assistant" &&
			timestamp >= latestPrefix &&
			message.stopReason !== "aborted" &&
			message.stopReason !== "error" &&
			contextTokensOf(message.usage) > 0
		) {
			found = { usage: message.usage, index };
		}
		latestPrefix = Math.max(latestPrefix, timestamp);
	});
	return found;
}

export function estimateContextTokens(context: { messages: readonly EstimatedMessage[] } | readonly EstimatedMessage[]): ContextEstimate {
	const messages = "messages" in context ? context.messages : context;
	const info = lastUsage(messages);
	if (info) {
		const usageTokens = contextTokensOf(info.usage);
		let trailingTokens = 0;
		for (let i = info.index + 1; i < messages.length; i++) trailingTokens += estimateMessageTokens(messages[i]!);
		return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: info.index };
	}
	let tokens = 0;
	for (const message of messages) tokens += estimateMessageTokens(message);
	return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
}
