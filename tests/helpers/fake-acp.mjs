// Cross-platform fake `agy acp` server (NDJSON JSON-RPC 2.0 over stdio) for deterministic integration tests.
import readline from "node:readline";

let sessionSeq = 0;
const activeCancels = new Map();

function send(msg) {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendUpdate(sessionId, update) {
	send({
		jsonrpc: "2.0",
		method: "session/update",
		params: { sessionId, update },
	});
}

function extractPromptText(params) {
	const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
	return blocks
		.map((b) => (typeof b?.text === "string" ? b.text : typeof b?.resource?.text === "string" ? b.resource.text : ""))
		.join("\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let msg;
	try {
		msg = JSON.parse(trimmed);
	} catch {
		return;
	}
	const { id, method, params } = msg;

	if (method === "initialize") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" },
				agentCapabilities: {
					promptCapabilities: { embeddedContext: true, image: true },
					sessionCapabilities: { close: {}, resume: {} },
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
		sessionSeq += 1;
		const sessionId = `10000000-0000-4000-8000-${String(sessionSeq).padStart(12, "0")}`;
		send({
			jsonrpc: "2.0",
			id,
			result: {
				sessionId,
				configOptions: [
					{
						id: "model",
						name: "Model",
						category: "model",
						currentValue: "gemini-4-neon",
						options: [
							{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
							{ value: "claude-opus-5-5", name: "Claude Opus 5.5" },
						],
					},
					{
						id: "thought_level",
						name: "Thinking",
						category: "thought_level",
						currentValue: "medium",
						options: [
							{ value: "low", name: "Low" },
							{ value: "medium", name: "Medium" },
							{ value: "high", name: "High" },
						],
					},
				],
			},
		});
		return;
	}

	if (method === "session/set_config_option" || method === "session/close") {
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/cancel") {
		const sid = params?.sessionId;
		const cancel = activeCancels.get(sid);
		if (cancel) cancel();
		if (id !== undefined) send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/prompt") {
		const sid = params?.sessionId;
		const text = extractPromptText(params);

		if (text.includes("[SCENARIO:QUOTA]")) {
			send({
				jsonrpc: "2.0",
				id,
				error: { code: -32000, message: "RESOURCE_EXHAUSTED (code 429): quota exceeded" },
			});
			return;
		}

		if (text.includes("[SCENARIO:CRASH]")) {
			sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Starting..." } });
			setTimeout(() => process.exit(42), 20);
			return;
		}

		if (text.includes("[SCENARIO:SLOW_ABORT]")) {
			sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Deep reasoning..." } });
			const timer = setTimeout(() => {
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}, 10_000);
			activeCancels.set(sid, () => {
				clearTimeout(timer);
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
			});
			return;
		}

		if (text.includes("[SCENARIO:TOOL]")) {
			sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Need to read README." } });
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `Reading now.\n<pi_tool_call name="read">{"path":"README.md"}</pi_tool_call>` },
			});
			const timer = setTimeout(() => {
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}, 5_000);
			activeCancels.set(sid, () => {
				clearTimeout(timer);
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", usage: { inputTokens: 100, outputTokens: 20 } } });
			});
			return;
		}

		// Default / [SCENARIO:THINK] / continuation
		sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Analyzing request." } });
		const reply = text.includes("TOOL_RESULT_MARKER") ? "Tool result received cleanly." : `Session ${sid} ok.`;
		sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
		send({
			jsonrpc: "2.0",
			id,
			result: {
				stopReason: "end_turn",
				usage: { inputTokens: 120, outputTokens: 15, thoughtTokens: 10, cachedReadTokens: 80 },
			},
		});
		return;
	}

	if (id !== undefined) {
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } });
	}
});
