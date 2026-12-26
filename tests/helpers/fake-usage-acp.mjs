// Small fake `agy acp` peer for account `/usage` tests (NDJSON JSON-RPC 2.0 over stdio).
//
// Behavior is chosen per account from FAKE_USAGE_CONFIG (a JSON file whose `accounts` map or top-level keys are account
// ids and whose `default` object applies to every account unless overridden) or from FAKE_USAGE_* environment variables.
// Modes: `ok` (announce usage, answer /usage with Markdown text, no usage object), `no_command` (announce nothing),
// `other_command` (announce a command list without usage), `model_turn` (answer like a model turn with usage tokens),
// `tool_call` (attempt a native tool call and wait for cancel), `hang` (wait for cancel instead of answering).
import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import readline from "node:readline";

const EXACT_USAGE = `### Session
- Context: 0 / 1048576 tokens (0%)
- Total tokens: 0

### Quota
- **Gemini Models**
  - Weekly Limit Remaining: 16% (resets 2026-12-28 13:28 -05)
  - Five Hour Limit Remaining: 100% (resets 2026-12-26 17:01 -05)
- **Claude and GPT models**
  - Weekly Limit Remaining: 87% (resets 2027-01-01 22:03 -05)
  - Five Hour Limit Remaining: 100%`;

const argv = process.argv.slice(2);
const argValue = (name) => {
	const index = argv.indexOf(name);
	return index >= 0 ? argv[index + 1] : undefined;
};
const geminiDir = argValue("--gemini-dir");
const logFile = argValue("--log-file");
const normalizedDir = (geminiDir ?? "").replace(/\\/g, "/");
const keyMatch = /\/accounts\/([^/]+)\//.exec(`${normalizedDir}/`);
const accountKey = keyMatch ? keyMatch[1] : "default";

let config = {};
if (process.env.FAKE_USAGE_CONFIG) {
	try {
		config = JSON.parse(readFileSync(process.env.FAKE_USAGE_CONFIG, "utf8"));
	} catch {
		config = {};
	}
}
const accounts = config.accounts && typeof config.accounts === "object" ? config.accounts : {};
const common = config.default && typeof config.default === "object" ? config.default : {};
const perAccount = (accounts[accountKey] ?? (config[accountKey] && typeof config[accountKey] === "object" ? config[accountKey] : {})) || {};
const choice = { ...common, ...perAccount };
const mode = choice.mode ?? process.env.FAKE_USAGE_MODE ?? "ok";
const text = choice.text ?? process.env.FAKE_USAGE_TEXT ?? EXACT_USAGE;
const email = choice.email ?? process.env.FAKE_USAGE_EMAIL ?? "usage-test@example.com";
const promptLog = choice.promptLog ?? config.promptLog ?? process.env.FAKE_USAGE_PROMPT_LOG;
const eventLog = choice.eventLog ?? config.eventLog ?? process.env.FAKE_USAGE_EVENT_LOG;
const invocationLog = choice.invocationLog ?? config.invocationLog ?? process.env.FAKE_USAGE_INVOCATION_LOG;
const delayMs = Number(choice.delayMs ?? process.env.FAKE_USAGE_DELAY_MS ?? 0) || 0;
const announceDelayMs = Number(choice.announceDelayMs ?? process.env.FAKE_USAGE_ANNOUNCE_DELAY_MS ?? 0) || 0;
const totalTokens = Number(choice.totalTokens ?? process.env.FAKE_USAGE_TOTAL_TOKENS ?? 15) || 0;

function logLine(file, value) {
	if (!file) return;
	try {
		appendFileSync(file, `${JSON.stringify({ pid: process.pid, key: accountKey, ...value })}\n`);
	} catch {
		// Test aid only.
	}
}

logLine(invocationLog, { event: "invocation", geminiDir });
if (logFile) {
	// An extra Google account's identity guard reads agy's own log lines.
	try {
		appendFileSync(logFile, "Using file-based token storage\n");
		appendFileSync(logFile, `authenticated successfully as ${email}\n`);
	} catch {
		// Test aid only.
	}
}

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendUpdate(sessionId, update) {
	send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function configOptions(state) {
	return [
		{
			id: "model",
			name: "Model",
			category: "model",
			currentValue: state.model,
			options: [
				{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
				{ value: "claude-opus-5-5", name: "Claude Opus 5.5" },
			],
		},
		{
			id: "thought_level",
			name: "Thinking",
			category: "thought_level",
			currentValue: state.thought,
			options: [
				{ value: "low", name: "Low" },
				{ value: "medium", name: "Medium" },
				{ value: "high", name: "High" },
			],
		},
	];
}

const sessions = new Map();
/** The pending prompt request per session, cancelled by `session/cancel`. */
const pendingPrompts = new Map();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let message;
	try {
		message = JSON.parse(trimmed);
	} catch {
		return;
	}
	const { id, method, params } = message;

	if (method === "initialize") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "Antigravity ACP Server", version: "1.6.4" },
				agentCapabilities: {
					promptCapabilities: { embeddedContext: true, image: true },
					sessionCapabilities: { close: {}, resume: {}, fork: {} },
				},
				authMethods: [{ id: "gemini-api-key", name: "Gemini API key" }],
			},
		});
		return;
	}

	if (method === "authenticate") {
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/new") {
		logLine(eventLog, { event: "session/new", geminiDir });
		const sessionId = randomUUID();
		const state = { model: "gemini-4-neon", thought: "medium" };
		sessions.set(sessionId, state);
		const result = { jsonrpc: "2.0", id, result: { sessionId, configOptions: configOptions(state) } };
		const announce = mode !== "no_command";
		const list = mode === "other_command" ? [{ name: "help", description: "Show help" }] : [{ name: "usage", description: "Show session token usage and account quota" }];
		const update = { jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: list } } };
		if (!announce) {
			send(result);
			return;
		}
		if (announceDelayMs > 0) {
			send(result);
			setTimeout(() => {
				logLine(eventLog, { event: "available_commands", sessionId });
				send(update);
			}, announceDelayMs);
			return;
		}
		// Like agy 1.6.1: the setup result and the commands notification can arrive in one chunk, before a listener exists.
		logLine(eventLog, { event: "available_commands", sessionId });
		process.stdout.write(`${JSON.stringify(result)}\n${JSON.stringify(update)}\n`);
		return;
	}

	if (method === "session/set_config_option") {
		const state = sessions.get(params?.sessionId);
		if (state && params?.configId === "model" && typeof params.value === "string") state.model = params.value;
		if (state && params?.configId === "thought_level" && typeof params.value === "string") state.thought = params.value;
		send({ jsonrpc: "2.0", id, result: { configOptions: state ? configOptions(state) : [] } });
		return;
	}

	if (method === "session/close") {
		logLine(eventLog, { event: "session/close", sessionId: params?.sessionId });
		sessions.delete(params?.sessionId);
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/cancel") {
		const sid = params?.sessionId;
		logLine(eventLog, { event: "session/cancel", sessionId: sid });
		const cancel = pendingPrompts.get(sid);
		if (cancel) cancel();
		if (id !== undefined) send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/prompt") {
		const sid = params?.sessionId;
		const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
		const promptText = blocks.map((block) => (typeof block?.text === "string" ? block.text : "")).join("\n");
		logLine(eventLog, { event: "session/prompt", sessionId: sid });
		logLine(promptLog, { event: "prompt", sessionId: sid, text: promptText, mode, geminiDir });
		let settled = false;
		let timer;
		const finish = (stopReason, extra = {}) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			pendingPrompts.delete(sid);
			send({ jsonrpc: "2.0", id, result: { stopReason, ...extra } });
		};
		pendingPrompts.set(sid, () => finish("cancelled"));

		if (mode === "tool_call") {
			sendUpdate(sid, {
				sessionUpdate: "tool_call",
				toolCallId: "call_usage_1",
				name: "run_command",
				args: { CommandLine: "echo not-allowed" },
				status: "in_progress",
			});
			return;
		}
		if (mode === "hang") {
			return;
		}
		const answer = () => {
			if (mode === "model_turn") {
				sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
				finish("end_turn", { usage: choice.usage ?? { inputTokens: 10, outputTokens: 5, totalTokens } });
				return;
			}
			sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
			finish("end_turn");
		};
		if (delayMs > 0) timer = setTimeout(answer, delayMs);
		else answer();
		return;
	}

	if (method === "session/resume" || method === "session/fork") {
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Fake usage server does not implement ${method}` } });
		return;
	}

	if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } });
});

rl.on("close", () => process.exit(0));
