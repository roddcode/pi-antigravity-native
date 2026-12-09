// Cross-platform fake `agy acp` server (NDJSON JSON-RPC 2.0 over stdio) for deterministic integration tests.
import { appendFileSync } from "node:fs";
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

/** Only the newest input of a prompt: a replayed history also carries earlier scenario markers. */
function extractLatestText(params) {
	const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
	const texts = blocks.map((b) => (typeof b?.text === "string" ? b.text : ""));
	return texts.filter(Boolean).at(-1) ?? "";
}

/** Test side-channel (`FAKE_ACP_PROMPT_LOG`, relative to this process's cwd): every prompt this fake received, so a test
 *  can prove what did or did not reach the wire. The prompt itself is never changed. */
function logPrompt(sid, text) {
	const file = process.env.FAKE_ACP_PROMPT_LOG;
	if (!file) return;
	try {
		appendFileSync(file, `${JSON.stringify({ sid, text })}\n`);
	} catch {
		// A test aid: a bad path must not change what this fake answers on the protocol.
	}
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
		const latest = extractLatestText(params);
		logPrompt(sid, text);

		// One bounded replay part that spends most of the request's budget: the final turn must inherit the rest instead of
		// getting a fresh timeout.
		if (text.includes("bounded replay parts") && text.includes("this is part 1")) {
			sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Receiving context..." } });
			setTimeout(() => {
				sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACK" } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } } });
			}, 1_200);
			return;
		}

		// Reports the newest input this prompt actually carried, so a test can prove which text a caller's payload hook
		// produced (a replacement or an in-place mutation).
		if (latest.includes("[SCENARIO:ECHO]")) {
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `Echo sid=${sid} text=${latest.replace(/\s+/g, " ").slice(0, 300)}` },
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
			return;
		}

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

		// A tool call whose cancel is ignored: no cancel handler is registered, so the prompt stays open until the process
		// dies. The bridge must hand the tool call to pi anyway and quarantine this process (S13).
		if (latest.includes("[SCENARIO:WEDGED_TOOL]")) {
			sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Need to read README." } });
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `WEDGED_SESSION ${sid}\n<pi_tool_call name="read">{"path":"README.md"}</pi_tool_call>` },
			});
			return;
		}

		// A healthy turn that answers late, so a peer cancelled at a tool call is still running on the same process.
		if (latest.includes("[SCENARIO:SLOW_OK]")) {
			sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Working..." } });
			setTimeout(() => {
				sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `SLOW_OK pid=${process.pid} sid=${sid}` } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 5 } } });
			}, 1_500);
			return;
		}

		// Which OS process served this session (assertions about quarantine and replacement).
		if (latest.includes("[SCENARIO:PID_REPORT]")) {
			sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `PidReport pid=${process.pid} sid=${sid}` } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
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
