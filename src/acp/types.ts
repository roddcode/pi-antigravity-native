// Minimal ACP (Agent Client Protocol) shapes used by pi-agy-bridge.
// Only fields this package reads are typed; everything else stays `unknown` so an agy upgrade that adds
// fields never breaks type-checking or parsing (the upgrade path relies on feature negotiation, not on
// exhaustive types).

export interface AcpAgentInfo {
	name?: string;
	version?: string;
}

export interface AcpInitializeResult {
	protocolVersion?: number;
	agentInfo?: AcpAgentInfo;
	agentCapabilities?: Record<string, unknown>;
	authMethods?: Array<{ id?: string; name?: string }>;
}

export interface AcpConfigOptionValue {
	value?: string;
	name?: string;
	options?: AcpConfigOptionValue[];
}

export interface AcpConfigOption {
	id?: string;
	type?: string;
	name?: string;
	currentValue?: string;
	options?: AcpConfigOptionValue[];
}

export interface AcpNewSessionResult {
	sessionId?: string;
	configOptions?: AcpConfigOption[];
	models?: { currentModelId?: string; availableModels?: Array<{ modelId?: string; name?: string }> };
	modes?: { currentModeId?: string; availableModes?: Array<{ id?: string; name?: string }> };
	_meta?: Record<string, unknown>;
}

export type AcpContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
	| { type: "resource"; resource: { uri: string; mimeType?: string; text: string } };

export interface AcpUsage {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
}

export interface AcpPromptResult {
	stopReason?: string;
	usage?: AcpUsage;
}

/** One `session/update` payload. `sessionUpdate` discriminates; the rest is kept loosely typed. */
export interface AcpUpdate {
	sessionUpdate?: string;
	content?: { type?: string; text?: string };
	toolCallId?: string;
	title?: string;
	kind?: string;
	status?: string;
	rawInput?: unknown;
	[key: string]: unknown;
}

export interface AcpPermissionOption {
	optionId?: string;
	name?: string;
	kind?: string;
}
