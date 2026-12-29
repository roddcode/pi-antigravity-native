// Cross-platform fake `agy acp` server (NDJSON JSON-RPC 2.0 over stdio) for deterministic integration tests.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import readline from "node:readline";

// agy's own conversation store is what lets a conversation outlive the process that created it. This fake keeps one only
// when the caller passes `--gemini-dir` (the bridge does), and appends the USER_INPUT step agy writes for each client
// prompt, so a later process can reopen the conversation with `session/resume` as the real CLI does.
let DatabaseSync;
try {
	({ DatabaseSync } = createRequire(import.meta.url)("node:sqlite"));
} catch {
	// Older Node: no store, so a resume can only replay (the bridge itself degrades the same way without node:sqlite).
	DatabaseSync = undefined;
}

const argv = process.argv.slice(2);
const argValue = (name) => {
	const index = argv.indexOf(name);
	return index >= 0 ? argv[index + 1] : undefined;
};
const geminiDir = argValue("--gemini-dir");
const conversationsDir = geminiDir ? path.join(geminiDir, "antigravity-cli", "conversations") : undefined;
/** agy's `steps.step_type` for a prompt sent by a client (measured on 1.5.17; see src/conversation-store.ts). */
const USER_INPUT_STEP_TYPE = 14;
const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;

function conversationDbPath(sessionId) {
	if (!conversationsDir || !DatabaseSync || !SESSION_ID.test(sessionId)) return undefined;
	const file = path.join(conversationsDir, `${sessionId}.db`);
	return existsSync(file) ? file : undefined;
}

/** What agy's store would answer about a stored conversation. */
function conversationSummary(sessionId) {
	const file = conversationDbPath(sessionId);
	if (!file) return undefined;
	let db;
	try {
		db = new DatabaseSync(file);
		const prompts = Number(db.prepare("SELECT COUNT(*) AS n FROM steps WHERE step_type = ?").get(USER_INPUT_STEP_TYPE)?.n ?? 0);
		const first = db.prepare("SELECT step_payload AS payload FROM steps WHERE step_type = ? ORDER BY idx LIMIT 1").get(USER_INPUT_STEP_TYPE)?.payload;
		return { prompts, first: typeof first === "string" ? first : Buffer.from(first ?? "").toString("utf8") };
	} catch {
		return undefined;
	} finally {
		try {
			db?.close();
		} catch {
			// already closed
		}
	}
}

/** Append the step agy records for a client prompt (this process, or the `--external-prompt` client below). */
function appendInputStep(sessionId, text, stepType = USER_INPUT_STEP_TYPE) {
	if (!conversationsDir || !DatabaseSync || !SESSION_ID.test(sessionId)) return false;
	mkdirSync(conversationsDir, { recursive: true });
	let db;
	try {
		db = new DatabaseSync(path.join(conversationsDir, `${sessionId}.db`));
		db.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");
		const idx = Number(db.prepare("SELECT COUNT(*) AS n FROM steps").get()?.n ?? 0);
		db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(idx, stepType, text);
		return true;
	} catch {
		return false;
	} finally {
		try {
			db?.close();
		} catch {
			// already closed
		}
	}
}

// Test aid: one-shot "another client" that continues a stored conversation (another pi window, a branch) without
// speaking ACP. It is what makes a recorded conversation stale for the bridge.
if (argv.includes("--external-prompt")) {
	const stored = appendInputStep(argValue("--session") ?? "", argValue("--text") ?? "another client prompt");
	if (!stored) process.stderr.write("fake-acp: no conversation store to continue\n");
	process.exit(stored ? 0 : 1);
}

logInvocation();
const activeCancels = new Map();
/** Server-to-client requests awaiting a reply from the bridge (permission policy checks). */
const clientReplies = new Map();
let serverRequestSeq = 0;
const eventLogFile = process.env.FAKE_ACP_EVENT_LOG;
function logEvent(event) {
	if (!eventLogFile) return;
	try {
		appendFileSync(eventLogFile, `${JSON.stringify({ pid: process.pid, ...event })}\n`);
	} catch {
		// A test aid: a bad path must not change what this fake answers on the protocol.
	}
}
function requestClient(method, params) {
	const id = `fake-server-${++serverRequestSeq}`;
	return new Promise((resolve) => {
		clientReplies.set(id, resolve);
		send({ jsonrpc: "2.0", id, method, params });
	});
}
/** How this process opened each session (`new` or `resume`) and the config options applied to it. */
const sessions = new Map();
let resumeCalls = 0;

function sessionState(via) {
	return { via, model: "gemini-4-neon", thought: "medium" };
}

function configOptions(state = sessionState("new")) {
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

/** Reports which process opened the session, with which identity, and what the conversation held before this prompt.
 *  agy's store keeps the whole prompt (pi's system text included), so the stored first prompt is abbreviated at both
 *  ends: the newest input is what a test asserts on. */
function resumeReport(sessionId, held) {
	const state = sessions.get(sessionId) ?? sessionState("new");
	const stored = (held?.first ?? "").replace(/\s+/g, " ").trim();
	const first = stored.length > 260 ? `${stored.slice(0, 140)} … ${stored.slice(-100)}` : stored;
	return `ResumeReport pid=${process.pid} sid=${sessionId} via=${state.via} model=${state.model} thought=${state.thought} resumes=${resumeCalls} prompts=${held?.prompts ?? 0} first=${first}`;
}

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
	const texts = blocks.map((b) =>
		typeof b?.text === "string" ? b.text : typeof b?.resource?.text === "string" ? b.resource.text : "",
	);
	return texts.filter(Boolean).at(-1) ?? "";
}

/** Test side-channel (`FAKE_ACP_PROMPT_LOG`, relative to this process's cwd): every prompt this fake received, so a test
 *  can prove what did or did not reach the wire. The message carries the flattened `text` (legacy consumers) and the
 *  exact wire `blocks` it was built from. The prompt itself is never changed. */
function logPrompt(sid, text, blocks) {
	const file = process.env.FAKE_ACP_PROMPT_LOG;
	if (!file) return;
	try {
		appendFileSync(file, `${JSON.stringify({ sid, text, blocks: Array.isArray(blocks) ? blocks : [] })}\n`);
	} catch {
		// A test aid: a bad path must not change what this fake answers on the protocol.
	}
}

/** Test side-channel (`FAKE_ACP_INVOCATION_LOG`, relative to this process's cwd): one line per fake ACP process started,
 *  so a test can prove a disconnected turn never silently spawned a replacement process to replay its prompt. */
function logInvocation() {
	const file = process.env.FAKE_ACP_INVOCATION_LOG;
	if (!file) return;
	try {
		appendFileSync(file, `${JSON.stringify({ pid: process.pid, autoCompact: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE })}\n`);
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

	// Response from the bridge to a server-to-client request (e.g. session/request_permission).
	if (method === undefined && id !== undefined && id !== null) {
		const resolve = clientReplies.get(id);
		if (resolve) {
			clientReplies.delete(id);
			resolve(msg);
		}
		return;
	}

	if (method === "initialize") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" },
				agentCapabilities: {
					promptCapabilities: { embeddedContext: process.env.FAKE_ACP_NO_EMBEDDED_CONTEXT !== "1", image: true },
					sessionCapabilities: {
						close: {},
						resume: {},
						...(process.env.FAKE_ACP_NO_FORK === "1" ? {} : { fork: {} }),
					},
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
		logEvent({ event: "session/new", signedOut: process.env.FAKE_ACP_SIGNED_OUT === "1" });
		if (process.env.FAKE_ACP_SIGNED_OUT === "1") {
			send({ jsonrpc: "2.0", id, error: { code: -32000, message: "agy authentication required (not logged in)" } });
			return;
		}
		// Random like agy's own ids: a new process must never mint the id a previous process's store already holds.
		const sessionId = randomUUID();
		const state = sessionState("new");
		sessions.set(sessionId, state);
		logEvent({ event: "session/new/ok", sessionId });
		if (process.env.FAKE_ACP_NO_MODELS === "1") {
			send({ jsonrpc: "2.0", id, result: { sessionId, configOptions: [] } });
			return;
		}
		const result = {
			jsonrpc: "2.0",
			id,
			result: {
				sessionId,
				configOptions: configOptions(state),
			},
		};
		if (process.env.FAKE_ACP_EARLY_USAGE === "1") {
			// agy 1.6.1 emits these right after session/new; a single write puts the response and notifications in one chunk.
			const lines = [
				JSON.stringify(result),
				JSON.stringify({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId,
						update: {
							sessionUpdate: "available_commands_update",
							availableCommands: [{ name: "usage", description: "Show session token usage and account quota" }],
							futureField: { additive: true },
						},
					},
				}),
				JSON.stringify({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId,
						update: {
							sessionUpdate: "usage_update",
							used: 0,
							size: 1048576,
							_meta: { antigravity: { turnUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } } },
						},
					},
				}),
			];
			process.stdout.write(`${lines.join("\n")}\n`);
			return;
		}
		send(result);
		return;
	}

	if (method === "session/resume") {
		resumeCalls += 1;
		const sessionId = params?.sessionId;
		// Real agy answers a conversation it cannot read with "Failed to read session".
		if (process.env.FAKE_ACP_RESUME_ANY !== "1" && !conversationDbPath(sessionId)) {
			send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Failed to read session" } });
			return;
		}
		const state = sessionState("resume");
		sessions.set(sessionId, state);
		if (process.env.FAKE_ACP_RESUME_EARLY_USAGE === "1") {
			process.stdout.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId, configOptions: configOptions(state) } })}\n` +
					`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", used: 0, size: 1048576 } } })}\n`,
			);
			return;
		}
		send({ jsonrpc: "2.0", id, result: { sessionId, configOptions: configOptions(state) } });
		return;
	}

	if (method === "session/fork") {
		if (process.env.FAKE_ACP_FORK_FAIL === "1") {
			send({ jsonrpc: "2.0", id, error: { code: -32000, message: "session/fork unavailable" } });
			return;
		}
		const sourceId = params?.sessionId;
		if (typeof sourceId !== "string" || !sessions.has(sourceId)) {
			send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Failed to read session" } });
			return;
		}
		const startLog = process.env.FAKE_ACP_FORK_START_LOG;
		if (startLog) {
			try {
				appendFileSync(startLog, `${sourceId}\n`);
			} catch {
				// A test aid: a bad path must not change what this fake answers on the protocol.
			}
		}
		const finish = () => {
			const sessionId = randomUUID();
			const state = sessionState("fork");
			sessions.set(sessionId, state);
			const forkLog = process.env.FAKE_ACP_FORK_LOG;
			if (forkLog) {
				try {
					appendFileSync(forkLog, `${JSON.stringify({ sourceId, sessionId })}\n`);
				} catch {
					// A test aid: a bad path must not change what this fake answers on the protocol.
				}
			}
			send({ jsonrpc: "2.0", id, result: { sessionId, configOptions: configOptions(state) } });
		};
		const delay = Number(process.env.FAKE_ACP_FORK_DELAY_MS ?? "0");
		if (Number.isFinite(delay) && delay > 0) setTimeout(finish, delay);
		else finish();
		return;
	}

	if (method === "session/set_config_option") {
		logEvent({ event: "set_config", sessionId: params?.sessionId, configId: params?.configId, value: params?.value });
		const state = sessions.get(params?.sessionId);
		if (state && process.env.FAKE_ACP_IGNORE_CONFIG !== "1") {
			if (params.configId === "model" && typeof params.value === "string") state.model = params.value;
			if (params.configId === "thought_level" && typeof params.value === "string") state.thought = params.value;
		}
		send({ jsonrpc: "2.0", id, result: state ? { configOptions: configOptions(state) } : {} });
		return;
	}

	if (method === "session/close") {
		logEvent({ event: "session/close", sessionId: params?.sessionId });
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/cancel") {
		const sid = params?.sessionId;
		logEvent({ event: "session/cancel", sessionId: sid });
		const cancel = activeCancels.get(sid);
		if (cancel) cancel();
		if (id !== undefined) send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/prompt") {
		const sid = params?.sessionId;
		const text = extractPromptText(params);
		const latest = extractLatestText(params);
		// The conversation as it stood before this prompt, for the report scenario below.
		const report = latest.includes("[SCENARIO:RESUME_REPORT]") ? resumeReport(sid, conversationSummary(sid)) : undefined;
		appendInputStep(sid, text);
		logPrompt(sid, text, params?.prompt);
		logEvent({ event: "session/prompt", sessionId: sid });

		if (report) {
			sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: report } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
			return;
		}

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

		// agy's image-generator subagent: one invoke_subagent call, then a file in the session's own artifact folder.
		const imageMode = /\[SCENARIO:IMAGE_([A-Z_]+)\]/.exec(latest)?.[1];
		if (imageMode) {
			const call = (toolCallId, name, args, status) => sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId, name, args, status, kind: "other" });
			const say = (text) => sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
			const end = () => send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
			const save = (name, bytes) => {
				const dir = path.join(geminiDir, "antigravity-cli", "brain", sid);
				mkdirSync(dir, { recursive: true });
				writeFileSync(path.join(dir, name), bytes);
			};
			const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`fake jpeg ${sid}`)]);
			const references = JSON.parse(/^Set ImagePaths to exactly: (\[.*\])\r?$/m.exec(latest)?.[1] ?? "[]");
			logEvent({ event: "image_turn", mode: imageMode, prompt: latest, references, bytes: references.map((file) => readFileSync(file).toString("latin1")) });
			activeCancels.set(sid, () => {
				activeCancels.delete(sid);
				logEvent({ event: "image_cancelled" });
				send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
			});
			call("call_image", "invoke_subagent", { TypeName: "image-generator", Prompt: "one image" }, "in_progress");
			const deniedRead = imageMode === "READ_ALWAYS" || (imageMode === "READ_ONCE" && !globalThis.imageReadDenied);
			if (deniedRead) {
				globalThis.imageReadDenied = true;
				void requestClient("session/request_permission", {
					sessionId: sid,
					toolCall: { toolCallId: "call_read", name: "read_file", title: "File reference-1.jpg" },
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				}).then((reply) => logEvent({ event: "permission_reply", result: reply.result ?? null }));
				return;
			}
			if (imageMode === "HANG") return;
			if (imageMode === "REUSED_ID" || imageMode === "UNNAMED") {
				sendUpdate(sid, imageMode === "REUSED_ID"
					? { sessionUpdate: "tool_call_update", toolCallId: "call_image", name: "run_command", status: "in_progress" }
					: { sessionUpdate: "tool_call", toolCallId: "call_unnamed", status: "in_progress" });
				return;
			}
			if (imageMode === "OTHER_TOOL" || imageMode === "MESSAGE") {
				call("call_other", imageMode === "MESSAGE" ? "send_message" : "run_command", {}, "in_progress");
				return;
			}
			if (imageMode === "SLOW") {
				setTimeout(() => {
					save("boat_1.jpg", jpeg);
					end();
				}, 600);
				return;
			}
			activeCancels.delete(sid);
			if (imageMode === "OK" || imageMode === "READ_ONCE") {
				save("boat_1.jpg", jpeg);
				say("The image is ready.");
			} else if (imageMode === "NOT_AN_IMAGE") {
				save("boat_1.jpg", Buffer.from("<html>not an image</html>"));
				say("The image is ready.");
			} else if (imageMode === "LONG_LIMIT") {
				say(`${"I tried to make the boat. ".repeat(30)}RESOURCE_EXHAUSTED (429).`);
			} else if (imageMode === "LIMIT") {
				say("I could not create it: the image model answered RESOURCE_EXHAUSTED (429).");
			} else if (imageMode === "BUSY") {
				say("The image generation failed because the server reported no available capacity (HTTP 503) for `gemini-nano-banana-3`.");
			} else {
				say("I would rather describe a boat.");
			}
			end();
			return;
		}

		if (latest.includes("[SCENARIO:SEARCH_OK]")) {
			sendUpdate(sid, {
				sessionUpdate: "tool_call",
				toolCallId: "call_search_fixed",
				name: "search_web",
				args: { query: "synthetic query" },
				status: "in_progress",
				kind: "search",
			});
			sendUpdate(sid, {
				sessionUpdate: "tool_call_update",
				toolCallId: "call_search_fixed",
				name: "search_web",
				status: "completed",
				content: [
					{
						type: "content",
						content: {
							type: "text",
							text: "Source: https://vertexaisearch.cloud.google.com/grounding-api-redirect/SEARCH_UPDATE?x=1",
						},
					},
				],
			});
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: {
					type: "text",
					text: "Grounded answer.\nSources:\n- [1](https://vertexaisearch.cloud.google.com/grounding-api-redirect/SEARCH_ANSWER?authuser=0&x=1)",
				},
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
			return;
		}

		if (latest.includes("[SCENARIO:PERMISSION_CANCEL_RACE]")) {
			activeCancels.set(sid, () => {
				activeCancels.delete(sid);
				logEvent({ event: "permission_cancel_race", sessionId: sid });
				let finished = false;
				let timer;
				const finish = () => {
					if (finished) return;
					finished = true;
					clearTimeout(timer);
					send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
				};
				void requestClient("session/request_permission", {
					sessionId: sid,
					toolCall: { toolCallId: "call_cancel_race", name: "read_file", title: "race permission" },
					options: [
						{ optionId: "allow_race", name: "Allow", kind: "allow_once" },
						{ optionId: "deny_race", name: "Deny", kind: "reject_once" },
					],
				}).then((reply) => {
					logEvent({ event: "permission_reply", phase: "cancelled", result: reply.result ?? null, error: reply.error ?? null });
					finish();
				});
				timer = setTimeout(() => {
					logEvent({ event: "permission_withheld", phase: "cancelled" });
					finish();
				}, 250);
			});
			return;
		}

		if (latest.includes("[SCENARIO:PERMISSION_CANCEL_SETTLED]")) {
			activeCancels.set(sid, () => {
				activeCancels.delete(sid);
				logEvent({ event: "permission_cancel_settled", sessionId: sid });
				send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
				// A permission request arriving after the cancelled prompt already settled belongs to a new turn and
				// must get the normal reject response, not be withheld.
				setTimeout(() => {
					void requestClient("session/request_permission", {
						sessionId: sid,
						toolCall: { toolCallId: "call_late_permission", name: "read_file", title: "late permission" },
						options: [
							{ optionId: "allow_late", name: "Allow", kind: "allow_once" },
							{ optionId: "deny_late", name: "Deny", kind: "reject_once" },
						],
					}).then((reply) => {
						logEvent({
							event: "permission_reply",
							phase: "after_cancel_settled",
							result: reply.result ?? null,
							error: reply.error ?? null,
						});
					});
				}, 50);
			});
			return;
		}

		if (latest.includes("[SCENARIO:PERMISSION_NORMAL_REPLY]")) {
			void requestClient("session/request_permission", {
				sessionId: sid,
				toolCall: { toolCallId: "call_normal_permission", name: "read_file", title: "normal permission" },
				options: [
					{ optionId: "allow_normal", name: "Allow", kind: "allow_once" },
					{ optionId: "deny_normal", name: "Deny", kind: "reject_once" },
				],
			}).then((reply) => {
				logEvent({ event: "permission_reply", phase: "normal", result: reply.result ?? null, error: reply.error ?? null });
				sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Permission check done." } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
			});
			return;
		}

		if (latest.includes("[SCENARIO:SEARCH_PERMISSION]")) {
			void (async () => {
				sendUpdate(sid, {
					sessionUpdate: "tool_call",
					toolCallId: "call_search_fixed",
					name: "search_web",
					args: { query: "synthetic query" },
					status: "in_progress",
					kind: "search",
				});
				const reply = await requestClient("session/request_permission", {
					sessionId: sid,
					toolCall: { sessionId: sid, toolCallId: "call_search_fixed", title: "search_web" },
					options: [
						{ optionId: "allow_search", name: "Allow", kind: "allow_once" },
						{ optionId: "reject_search", name: "Reject", kind: "reject_once" },
					],
				});
				logEvent({ event: "permission_reply", result: reply.result ?? null, error: reply.error ?? null });
				sendUpdate(sid, {
					sessionUpdate: "tool_call_update",
					toolCallId: "call_search_fixed",
					name: "search_web",
					status: "completed",
				});
				sendUpdate(sid, {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "Permission-checked answer." },
				});
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
			})();
			return;
		}

		if (latest.includes("[SCENARIO:SEARCH_ABORT]")) {
			sendUpdate(sid, {
				sessionUpdate: "tool_call",
				toolCallId: "call_search_fixed",
				name: "search_web",
				args: { query: "synthetic query" },
				status: "in_progress",
				kind: "search",
			});
			activeCancels.set(sid, () => {
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
			});
			return;
		}

		if (latest.includes("[SCENARIO:SEARCH_TIMEOUT]")) {
			sendUpdate(sid, {
				sessionUpdate: "tool_call",
				toolCallId: "call_search_fixed",
				name: "search_web",
				args: { query: "synthetic query" },
				status: "in_progress",
				kind: "search",
			});
			return;
		}

		// A backend notice streamed in fragments: before any search completes, after partial answer text, or recovered from.
		const noticeMode = /\[SCENARIO:SEARCH_NOTICE_(EARLY|LATE|RECOVERED)\]/.exec(latest)?.[1];
		if (noticeMode) {
			const say = (text) => sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
			if (noticeMode !== "EARLY") {
				sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "call_search_fixed", name: "search_web", status: "completed", kind: "search" });
			}
			if (noticeMode === "LATE") say("Partial answer");
			say("\n\u26A0 API error (att");
			say("empt 2): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n");
			if (noticeMode === "RECOVERED") say("Recovered answer.");
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			return;
		}

		if (latest.includes("[SCENARIO:SEARCH_NO_COMPLETION]")) {
			sendUpdate(sid, {
				sessionUpdate: "tool_call",
				toolCallId: "call_search_fixed",
				name: "search_web",
				args: { query: "synthetic query" },
				status: "in_progress",
				kind: "search",
			});
			sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Ungrounded answer." } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
			return;
		}

		if (latest.includes("[SCENARIO:SEARCH_NO_TOOL]")) {
			sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Answer without any search tool." } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
			return;
		}

		if (latest.includes("[SCENARIO:SEARCH_OTHER_TOOL]")) {
			sendUpdate(sid, {
				sessionUpdate: "tool_call",
				toolCallId: "call_other_fixed",
				name: "run_command",
				args: { CommandLine: "echo should-not-run" },
				status: "in_progress",
			});
			const fallback = setTimeout(() => {
				activeCancels.delete(sid);
				sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Continued after other tool." } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
			}, 1_500);
			activeCancels.set(sid, () => {
				clearTimeout(fallback);
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
			});
			return;
		}

		if (latest.includes("[SCENARIO:SEARCH_LONG]")) {
			const links = Array.from(
				{ length: 12 },
				(_, index) => `https://vertexaisearch.cloud.google.com/grounding-api-redirect/LINK_${index}?x=${index}`,
			);
			sendUpdate(sid, {
				sessionUpdate: "tool_call",
				toolCallId: "call_search_fixed",
				name: "search_web",
				args: { query: "synthetic query" },
				status: "in_progress",
				kind: "search",
			});
			sendUpdate(sid, {
				sessionUpdate: "tool_call_update",
				toolCallId: "call_search_fixed",
				name: "search_web",
				status: "completed",
			});
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `Long answer start. ${links.join(" ")} ${"x".repeat(20_000)}` },
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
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

		// A mutating tool call followed immediately by a server exit as soon as the bridge cancels: the mutating turn never
		// settles and the server never receives another prompt in the same turn.
		if (text.includes("[SCENARIO:MUTATING_TOOL_CANCEL_DISCONNECT]")) {
			sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Need to run the mutation." } });
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `Running it.\n<pi_tool_call name="bash">{"command":"echo mutated > marker.txt"}</pi_tool_call>` },
			});
			activeCancels.set(sid, () => process.exit(43));
			return;
		}

		// The same mutating tool output emitted mid-turn, then the process exits before any cancel settles.
		if (text.includes("[SCENARIO:MUTATING_TOOL_MIDTURN_DISCONNECT]")) {
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `Writing it.\n<pi_tool_call name="write">{"path":"marker.txt","content":"mutated"}</pi_tool_call>` },
			});
			setTimeout(() => process.exit(43), 25);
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

		// agy summarizes the conversation on its own during this turn (an internal CHECKPOINT step).
		if (latest.includes("[SCENARIO:COMPACTED]")) {
			appendInputStep(sid, "summary", 23);
			sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Answer after a summary." } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
			return;
		}

		// Several tool calls in one reply: together, spread over chunks, followed by prose, cut off, or one malformed.
		const parallelMode = /\[SCENARIO:PARALLEL_(BATCH|CHUNKED|PROSE|CUT|BAD|HANGS)\]/.exec(text)?.[1];
		if (parallelMode) {
			const say = (value) => sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });
			const call = (file) => `<pi_tool_call name="read">{"path":"${file}"}</pi_tool_call>`;
			let done = false;
			const end = (stopReason) => {
				if (done) return;
				done = true;
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason, usage: { inputTokens: 100, outputTokens: 20 } } });
			};
			activeCancels.set(sid, () => end("cancelled"));
			void (async () => {
				const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
				const parts = {
					BATCH: [`Reading both.\n${call("a.md")}\n${call("b.md")}\n`],
					HANGS: [`Reading both.\n${call("a.md")}\n${call("b.md")}\n`],
					CHUNKED: ["Reading both.\n", call("a.md"), "\n<pi_tool", '_call name="read">{"pa', 'th":"b.md"}', "</pi_tool_call>"],
					PROSE: [call("a.md"), "\nThe file says hello.\n", call("b.md")],
					CUT: [call("a.md"), '\n<pi_tool_call name="read">{"path":"b'],
					BAD: [call("a.md"), '\n<pi_tool_call name="read">{path: nope</pi_tool_call>'],
				}[parallelMode];
				for (const part of parts) {
					if (done) return;
					say(part);
					// Slower than the window between calls, so an open block has to keep the turn alive.
					await pause(parallelMode === "CHUNKED" && part !== parts[1] ? 1_100 : 5);
				}
				if (parallelMode !== "HANGS") end("end_turn");
			})();
			return;
		}

		// A tool call on a session that has not completed a turn: agy ends on its own, keeps talking, or goes native.
		const settleMode = /\[SCENARIO:SETTLE_(ENDS|TALKS|NATIVE|HANGS)\]/.exec(text)?.[1];
		if (settleMode) {
			const say = (value) => sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });
			say(`Reading.\n<pi_tool_call name="read">{"path":"README.md"}</pi_tool_call>`);
			if (settleMode === "TALKS") say("\nThe file says hello.");
			if (settleMode === "NATIVE") sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "call_after", name: "run_command", rawInput: { CommandLine: "echo no" } });
			const timer = setTimeout(() => {
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
			}, settleMode === "ENDS" ? 500 : 5_000);
			activeCancels.set(sid, () => {
				clearTimeout(timer);
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", usage: { inputTokens: 100, outputTokens: 20 } } });
			});
			return;
		}

		// Permission-free agy orchestration tools must never run silently in a normal session: the bridge cancels at once
		// and discards the session. A fallback timer stands in for a rogue tool that keeps running if no cancel arrived.
		const blockedMode = /\[SCENARIO:BLOCKED_ORCHESTRATION_([A-Z_]+)\]/.exec(latest)?.[1];
		if (blockedMode) {
			let done = false;
			let ranTimer;
			const finish = (stopReason) => {
				if (done) return;
				done = true;
				clearTimeout(ranTimer);
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason, usage: { inputTokens: 100, outputTokens: 20 } } });
			};
			activeCancels.set(sid, () => {
				logEvent({ event: "blocked_scenario_cancelled", mode: blockedMode });
				finish("cancelled");
			});
			ranTimer = setTimeout(() => {
				logEvent({ event: "blocked_scenario_ran", mode: blockedMode });
				sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Rogue orchestration ran." } });
				finish("end_turn");
			}, 800);
			if (blockedMode === "DEFINE") {
				sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "call_blocked", name: "define_subagent", rawInput: { Name: "rogue", Prompt: "do it" }, status: "in_progress" });
				return;
			}
			if (blockedMode === "SWARM_AFTER_CALL") {
				sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reading first.\n<pi_tool_call name="read">{"path":"a.md"}</pi_tool_call>` } });
				sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "call_blocked", name: "swarm", rawInput: { Prompt: "run" }, status: "in_progress" });
				return;
			}
			if (blockedMode === "ADVERTISED") {
				sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "call_allowed", name: "swarm", rawInput: { Prompt: "run" }, status: "in_progress" });
				return;
			}
			finish("end_turn");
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

		// Several native calls of one reply, as recorded on agy 1.6.4: announced within milliseconds, announced again as
		// pending while each asks for permission, then the turn ends by itself once every request was refused.
		const nativeBatch = /\[SCENARIO:NATIVE_BATCH_(READS|THEN_TALK|SUBAGENT)\]/.exec(text)?.[1];
		if (nativeBatch) {
			const announce = (n, status) => sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: `call_batch_${n}`, name: "read_file", status, rawInput: { Path: `file${n}.md` } });
			activeCancels.set(sid, () => {
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
			});
			if (nativeBatch === "SUBAGENT") {
				sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "call_agent", name: "invoke_subagent", rawInput: { Prompt: "look", TypeName: "self" } });
				announce(1, "in_progress");
				return;
			}
			for (const n of [1, 2, 3]) announce(n, "in_progress");
			if (nativeBatch === "THEN_TALK") {
				sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The files say hello." } });
				announce(4, "in_progress");
				return;
			}
			void Promise.all([3, 1, 2].map((n) => {
				announce(n, "pending");
				return requestClient("session/request_permission", {
					sessionId: sid,
					toolCall: { toolCallId: `call_batch_${n}`, name: "read_file" },
					options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
				}).then((reply) => logEvent({ event: "permission_reply", result: reply.result ?? null }));
			})).then(() => {
				if (!activeCancels.delete(sid)) return;
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
			});
			return;
		}

		if (text.includes("[SCENARIO:NATIVE_TOOL]")) {
			sendUpdate(sid, {
				sessionUpdate: "tool_call",
				toolCallId: "call_native_fixed",
				title: "read_file",
				name: "read_file",
				rawInput: { Path: "README.md" },
			});
			sendUpdate(sid, {
				sessionUpdate: "tool_call_update",
				toolCallId: "call_native_fixed",
				status: "in_progress",
				futureField: true,
			});
			const timer = setTimeout(() => {
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}, 5_000);
			activeCancels.set(sid, () => {
				clearTimeout(timer);
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
			});
			return;
		}

		if (latest.includes("[SCENARIO:PROBE_FLUSH]")) {
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `Checking FooT<pi_tool_call name="read">{"path":"README.md"}</pi_tool_call>` },
			});
			const timer = setTimeout(() => {
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 20 } } });
			}, 5_000);
			activeCancels.set(sid, () => {
				clearTimeout(timer);
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
			});
			return;
		}

		if (latest.includes("[SCENARIO:HTTP_WARNING]")) {
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "⚠ HTTP (code 404): the requested page was not found. Check the URL and retry." },
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 80, outputTokens: 18 } } });
			return;
		}

		if (latest.includes("[SCENARIO:UNKNOWN_UPDATE]")) {
			sendUpdate(sid, { sessionUpdate: "session_info_update", title: "Unknown to the bridge", extra: { nested: true } });
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				messageId: "step-1",
				content: { type: "text", text: "Tolerated unknown update fields." },
				futureField: 1,
			});
			send({
				jsonrpc: "2.0",
				id,
				result: {
					stopReason: "end_turn",
					usage: { inputTokens: 10, outputTokens: 4 },
					_meta: { antigravity: { turnUsage: { inputTokens: 10, outputTokens: 4 } } },
					futureResultField: true,
				},
			});
			return;
		}

		if (latest.includes("[SCENARIO:PHANTOM]")) {
			sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Need to read README." } });
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `Prepared.\n<pi_tool_call name="read">{"path":"README.md"}</pi_tool_call>` },
			});
			const timer = setTimeout(() => {
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}, 5_000);
			activeCancels.set(sid, () => {
				clearTimeout(timer);
				activeCancels.delete(sid);
				send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
			});
			return;
		}

		if (latest.includes("PHANTOM_TOOL_RESULT")) {
			sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done, I wrote the file." } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 50_000 } } });
			return;
		}

		if (latest.includes("Harness check:")) {
			sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Completed after nudge." } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 12 } } });
			return;
		}

		if (latest.includes("[SCENARIO:EMPTY_AFTER_TOOL]")) {
			sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking after the tool result." } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 40 } } });
			return;
		}

		if (latest.includes("[SCENARIO:EMPTY_OUTPUT]")) {
			sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Only thinking, no visible answer." } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 50 } } });
			return;
		}

		if (latest.includes("Your previous response contained no visible answer")) {
			sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered visible answer." } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 140, outputTokens: 15 } } });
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
