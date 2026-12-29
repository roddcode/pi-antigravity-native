import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	type AssistantMessage,
	type Message,
	type Model,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { AcpProcess, PERMISSION_DENIED_UPDATE } from "../src/acp/connection.ts";
import type { AcpUpdate } from "../src/acp/types.ts";
import { AgyRuntime, type RuntimeOptions } from "../src/runtime.ts";
import { makeStreamAgy } from "../src/stream.ts";
import { createAgyProvider } from "../src/provider.ts";
import { setCachedQuota, parseQuotaJson } from "../src/quota.ts";
import type { AccountRecord } from "../src/accounts.ts";
import { buildDoctor } from "../src/doctor.ts";

const FAKE_ACP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers", "fake-acp.mjs");
/** A model shape a host obtains from ACP discovery; the bridge ships no static catalog. */
const testModel = (id: string, name: string, levels: string[]): Model<any> => ({
	id,
	name,
	api: "agy-acp",
	provider: "agy",
	baseUrl: "process://agy-acp",
	reasoning: true,
	thinkingLevelMap: {
		off: null,
		minimal: null,
		low: levels.includes("low") ? "low" : null,
		medium: levels.includes("medium") ? "medium" : null,
		high: levels.includes("high") ? "high" : null,
		xhigh: levels.includes("xhigh") ? "xhigh" : null,
		max: null,
	},
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 64_000,
});
const MODEL = testModel("gemini-4-neon", "Gemini 4 Neon", ["low", "medium", "high", "xhigh"]);
const ctx = (messages: Message[]): TranscriptContext => ({ messages } as unknown as TranscriptContext);

async function withRuntime(
	fn: (runtime: AgyRuntime, home: string) => Promise<void>,
	runtimeOptions: Partial<RuntimeOptions> = {},
	env: Record<string, string> = {},
): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-int-test-"));
	const runtime = new AgyRuntime({
		env: {
			PI_AGY_COMMAND: process.execPath,
			PI_AGY_HOME: home,
			PI_AGY_RESUME: "0",
			...env,
		},
		pool: {
			buildArgs: () => [FAKE_ACP],
		},
		...runtimeOptions,
	});
	try {
		await fn(runtime, home);
	} finally {
		await runtime.dispose();
		await rm(home, { recursive: true, force: true });
	}
}

async function collectEvents(stream: ReturnType<ReturnType<typeof makeStreamAgy>>) {
	const events = [];
	for await (const e of stream) events.push(e);
	return events;
}

/** Await one promise with a deadline, so a broken bound fails this test instead of hanging the suite. */
async function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms}ms`)), ms);
		timer.unref();
	});
	try {
		return await Promise.race([work, deadline]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** `MODEL` with a foreign identity: what a host mis-dispatch hands to the Antigravity handler. */
const modelFor = (overrides: Partial<Model<any>>): Model<any> => ({ ...MODEL, ...overrides } as Model<any>);

/** A context that fails the test as soon as anything reads it. */
function unreadContext(): TranscriptContext {
	const reject = (what: string): never => {
		throw new Error(`context ${what} was read before the provider check`);
	};
	return new Proxy({} as TranscriptContext, {
		get: (_target, property) => reject(`property ${String(property)}`),
		has: () => reject("membership"),
	});
}

function visibleText(message: AssistantMessage): string {
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

test("ACP integration: native thinking + text streaming + onResponse quota headers", async () => {
	await withRuntime(async (runtime) => {
		setCachedQuota(
			parseQuotaJson(
				JSON.stringify({
					status: "SUCCESS",
					command: {
						name: "usage",
						data: {
							groups: [
								{
									name: "Gemini Models",
									buckets: [{ name: "5h", window: "5h", remaining_fraction: 0.88 }],
								},
							],
						},
					},
				}),
			),
			{ command: runtime.config.command },
		);

		let seenHeaders: Record<string, string> | undefined;
		const streamAgy = makeStreamAgy(runtime);
		const stream = streamAgy(
			MODEL,
			ctx([{ role: "user", content: "[SCENARIO:THINK] hello", timestamp: Date.now() }]),
			{
				sessionId: "sess-think-1",
				onResponse: (res) => {
					seenHeaders = res.headers;
				},
			},
		);
		const events = await collectEvents(stream);
		const types = events.map((e) => e.type);
		assert.ok(types.includes("thinking_start"), "should emit native thinking_start");
		assert.ok(types.includes("thinking_delta"), "should emit native thinking_delta");
		assert.ok(types.includes("thinking_end"), "should emit native thinking_end");
		assert.ok(types.includes("text_delta"), "should emit text_delta");
		const done = events.find((e) => e.type === "done");
		assert.ok(done && done.type === "done");
		assert.equal(done.reason, "stop");
		assert.equal(seenHeaders?.["x-provider"], "antigravity-native");
		assert.equal(seenHeaders?.["x-antigravity-transport"], "acp");
		assert.equal(seenHeaders?.["x-antigravity-quota-5h"], "88");

		setCachedQuota(undefined, { command: runtime.config.command });
	});
});

test("ACP integration: tool call cancels ACP turn (nothing parked) and reuses session on toolResult", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const firstMsg = { role: "user" as const, content: "[SCENARIO:TOOL] inspect README", timestamp: Date.now() };
		const events1 = await collectEvents(
			streamAgy(MODEL, ctx([firstMsg]), { sessionId: "sess-tool-1" }),
		);
		const done1 = events1.find((e) => e.type === "done");
		assert.ok(done1 && done1.type === "done");
		assert.equal(done1.reason, "toolUse");
		const toolCall = done1.message.content.find((b) => b.type === "toolCall");
		assert.ok(toolCall && toolCall.type === "toolCall");
		assert.equal(toolCall.name, "read");
		assert.deepEqual(toolCall.arguments, { path: "README.md" });

		// Session must be pooled (idle=1, busy=0) while pi executes the tool.
		assert.equal(runtime.pool.status().idle, 1);
		assert.equal(runtime.pool.status().busy, 0);
		// An answered cancel is not a quarantine: the shared process keeps serving.
		const pid = runtime.pool.status().pid;

		// Second request carries toolResult and continues cleanly.
		const events2 = await collectEvents(
			streamAgy(
				MODEL,
				ctx([
					firstMsg,
					done1.message,
					{
						role: "toolResult",
						toolCallId: toolCall.id,
						toolName: "read",
						content: [{ type: "text", text: "TOOL_RESULT_MARKER: # README" }],
						isError: false,
						timestamp: Date.now(),
					},
				]),
				{ sessionId: "sess-tool-1" },
			),
		);
		const done2 = events2.find((e) => e.type === "done");
		assert.ok(done2 && done2.type === "done");
		assert.equal(done2.reason, "stop");
		const text2 = done2.message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
		assert.ok(text2.includes("Tool result received cleanly."));
		assert.equal(runtime.pool.status().pid, pid, "an answered tool cancel keeps the shared process");
	});
});

test("ACP adversarial: user abort mid-reasoning cancels cleanly without poisoning next turn", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const ac = new AbortController();
		const stream = streamAgy(
			MODEL,
			ctx([{ role: "user", content: "[SCENARIO:SLOW_ABORT]", timestamp: Date.now() }]),
			{ sessionId: "sess-abort-1", signal: ac.signal },
		);
		// Abort once agy has actually started reasoning. A fixed timer raced admission on a cold pool: when it fired
		// during spawn/handshake the process did not exist yet, so the pid comparison below proved nothing.
		const events: Awaited<ReturnType<typeof collectEvents>> = [];
		for await (const event of stream) {
			events.push(event);
			if (event.type === "thinking_start") ac.abort();
		}
		assert.ok(runtime.pool.status().pid !== undefined, "the process existed before the abort");
		const err = events.find((e) => e.type === "error");
		assert.ok(err && err.type === "error");
		assert.equal(err.reason, "aborted");
		// An answered abort is not a quarantine either.
		const pid = runtime.pool.status().pid;

		// Next turn on same session recovers cleanly.
		const events2 = await collectEvents(
			streamAgy(
				MODEL,
				ctx([{ role: "user", content: "[SCENARIO:THINK] after abort", timestamp: Date.now() }]),
				{ sessionId: "sess-abort-1" },
			),
		);
		const done2 = events2.find((e) => e.type === "done");
		assert.ok(done2 && done2.type === "done");
		assert.equal(done2.reason, "stop");
		assert.equal(runtime.pool.status().pid, pid, "an answered abort keeps the shared process");
	});
});

test("ACP post-mutation disconnect: a mutating tool turn that dies with agy errors once and never replays the prompt", async () => {
	const cases = [
		{
			marker: "[SCENARIO:MUTATING_TOOL_CANCEL_DISCONNECT]",
			toolName: "bash",
			arguments: { command: "echo mutated > marker.txt" },
		},
		{
			marker: "[SCENARIO:MUTATING_TOOL_MIDTURN_DISCONNECT]",
			toolName: "write",
			arguments: { path: "marker.txt", content: "mutated" },
		},
	];
	for (const { marker, toolName, arguments: toolArguments } of cases) {
		await withRuntime(
			async (runtime, home) => {
				const promptLog = path.join(home, "work", "prompts.log");
				const invocationLog = path.join(home, "work", "invocations.log");
				const prompt = `${marker} mutate marker.txt exactly once`;
				const events = await withDeadline(
					collectEvents(
						makeStreamAgy(runtime)(
							MODEL,
							ctx([{ role: "user", content: prompt, timestamp: Date.now() }]),
							{ sessionId: `sess-post-mutation-${toolName}` },
						),
					),
					10_000,
					`${marker} turn`,
				);

				const error = events.find((event) => event.type === "error");
				assert.ok(error && error.type === "error", `${marker}: the disconnect surfaces as an explicit error`);
				assert.equal(error.reason, "error", `${marker}: the disconnect is not reported as a normal stop or abort`);
				assert.match(
					error.error.errorMessage ?? "",
					/agy exited with status 43/,
					`${marker}: the error names the process exit that cut the turn off`,
				);
				assert.equal(events.some((event) => event.type === "done"), false, `${marker}: no completed toolUse/stop is reported`);

				const toolEnd = events.find((event) => event.type === "toolcall_end");
				assert.ok(toolEnd && toolEnd.type === "toolcall_end", `${marker}: the mutating tool call was observed before the disconnect`);
				assert.equal(toolEnd.toolCall.name, toolName, `${marker}: the mutating tool call keeps its name`);
				assert.deepEqual(toolEnd.toolCall.arguments, toolArguments, `${marker}: the mutating tool call keeps its arguments`);

				const logLines = async (file: string): Promise<string[]> => {
					const text = await readFile(file, "utf8").catch(() => "");
					return text.trim() ? text.trim().split(/\r?\n/) : [];
				};
				const prompts = await logLines(promptLog);
				assert.equal(prompts.length, 1, `${marker}: the mutating prompt reached agy exactly once (no replay or re-execution)`);
				const sent = JSON.parse(prompts[0] ?? "{}") as { text?: string };
				assert.ok(sent.text?.includes(prompt), `${marker}: the single prompt is the original mutating request`);
				const invocations = await logLines(invocationLog);
				assert.equal(invocations.length, 1, `${marker}: exactly one fake agy process served the disconnected turn`);
			},
			{
				pool: {
					buildArgs: () => [FAKE_ACP],
					env: {
						...process.env,
						FAKE_ACP_PROMPT_LOG: "prompts.log",
						FAKE_ACP_INVOCATION_LOG: "invocations.log",
					},
				},
			},
		);
	}
});

test("ACP adversarial: ACP process crash mid-turn reports error and pool recovers on next turn", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const events1 = await collectEvents(
			streamAgy(
				MODEL,
				ctx([{ role: "user", content: "[SCENARIO:CRASH]", timestamp: Date.now() }]),
				{ sessionId: "sess-crash-1" },
			),
		);
		const err = events1.find((e) => e.type === "error");
		assert.ok(err && err.type === "error");
		assert.equal(err.reason, "error");

		// Pool respawns cleanly on next turn.
		const events2 = await collectEvents(
			streamAgy(
				MODEL,
				ctx([{ role: "user", content: "[SCENARIO:THINK] recovered", timestamp: Date.now() }]),
				{ sessionId: "sess-crash-1" },
			),
		);
		const done2 = events2.find((e) => e.type === "done");
		assert.ok(done2 && done2.type === "done");
		assert.equal(done2.reason, "stop");
	});
});

test("ACP adversarial: quota exhaustion (429) surfaces explicit quota error", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const events = await collectEvents(
			streamAgy(
				MODEL,
				ctx([{ role: "user", content: "[SCENARIO:QUOTA]", timestamp: Date.now() }]),
				{ sessionId: "sess-quota-1" },
			),
		);
		const err = events.find((e) => e.type === "error");
		assert.ok(err && err.type === "error");
		assert.match(err.error.errorMessage ?? "", /quota|429|RESOURCE_EXHAUSTED/i);
	});
});

test("ACP adversarial: two concurrent sessions on different tabs stay isolated", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const [e1, e2] = await Promise.all([
			collectEvents(
				streamAgy(
					MODEL,
					ctx([{ role: "user", content: "[SCENARIO:THINK] tab A", timestamp: Date.now() }]),
					{ sessionId: "tab-A" },
				),
			),
			collectEvents(
				streamAgy(
					MODEL,
					ctx([{ role: "user", content: "[SCENARIO:THINK] tab B", timestamp: Date.now() }]),
					{ sessionId: "tab-B" },
				),
			),
		]);
		const t1 = e1.find((e) => e.type === "done")?.message.content.filter((b) => b.type === "text").map((b) => b.text).join("") ?? "";
		const t2 = e2.find((e) => e.type === "done")?.message.content.filter((b) => b.type === "text").map((b) => b.text).join("") ?? "";
		assert.ok(t1.includes("Session "));
		assert.ok(t2.includes("Session "));
		assert.notEqual(t1, t2, "concurrent tabs must get distinct ACP sessions");
	});
});

test("ACP adversarial: provider routing rejects a foreign provider, api and account before ACP", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		let payloadCalls = 0;
		const cases = [
			{ what: "foreign provider", model: modelFor({ provider: "codex", api: "openai-codex-responses", id: "gpt-6.2-sol" }) },
			{ what: "foreign api", model: modelFor({ provider: "agy", api: "opencode-go-chat", id: "go-coder" }) },
			{ what: "another account", model: modelFor({ provider: "agy-work", api: "agy-acp-work" }) },
		];
		for (const { what, model } of cases) {
			const events = await collectEvents(
				streamAgy(model, unreadContext(), {
					sessionId: "sess-foreign-routing",
					onPayload: () => {
						payloadCalls += 1;
						return undefined;
					},
				}),
			);
			assert.equal(events.length, 1, `${what}: exactly one terminal event`);
			const error = events[0];
			assert.ok(error && error.type === "error", `${what}: terminates as a normal assistant error`);
			assert.equal(error.reason, "error", `${what}: not an abort`);
			assert.equal(error.error.provider, model.provider, `${what}: reports the attempted provider`);
			assert.equal(error.error.api, model.api, `${what}: reports the attempted api`);
			assert.equal(error.error.model, model.id, `${what}: reports the attempted model`);
			assert.equal(error.error.content.length, 0, `${what}: no content`);
			assert.equal(error.error.usage.totalTokens, 0, `${what}: no usage`);
			assert.equal(error.error.stopReason, "error");
			assert.equal(error.error.errorMessage, "Antigravity rejected this model route. Nothing was sent to agy.");
		}
		assert.equal(payloadCalls, 0, "no payload callback runs for a rejected model");
		const status = runtime.pool.status();
		assert.equal(status.pid, undefined, "no agy process was started");
		assert.equal(status.idle + status.busy, 0, "no ACP session was acquired");

		// The runtime's own model still reaches agy exactly as before.
		const owned = await collectEvents(
			streamAgy(MODEL, ctx([{ role: "user", content: "owned route", timestamp: Date.now() }]), { sessionId: "sess-owned-route" }),
		);
		const done = owned.find((event) => event.type === "done");
		assert.ok(done && done.type === "done");
		assert.equal(done.reason, "stop");
		assert.match(visibleText(done.message), /^Session .+ ok\.$/);
	});
});

test("ACP adversarial: provider routing refuses a stale account alias but accepts the current one", async () => {
	const account: AccountRecord = { id: "work", alias: "work", enabled: true, createdAt: 0 };
	await withRuntime(
		async (runtime) => {
			const streamAgy = makeStreamAgy(runtime);
			assert.deepEqual(runtime.providerIds, { provider: "agy-work", api: "agy-acp-work" });
			runtime.updateAccount({ ...account, alias: "renamed" });
			assert.deepEqual(runtime.providerIds, { provider: "agy-renamed", api: "agy-acp-renamed" });

			// A model pi registered under the old alias and kept after the rename is not this runtime's route.
			const stale = modelFor({ provider: "agy-work", api: "agy-acp-work" });
			const events = await collectEvents(streamAgy(stale, unreadContext(), { sessionId: "sess-stale-alias" }));
			assert.equal(events.length, 1);
			const error = events[0];
			assert.ok(error && error.type === "error");
			assert.equal(error.reason, "error");
			assert.equal(error.error.errorMessage, "Antigravity rejected this model route. Nothing was sent to agy.");
			assert.equal(runtime.pool.status().pid, undefined, "the stale alias never reached agy");

			// The current alias is this runtime's own route: it passes the check and stops only at the aborted signal.
			const current = modelFor({ provider: "agy-renamed", api: "agy-acp-renamed" });
			const aborted = new AbortController();
			aborted.abort();
			const accepted = await collectEvents(
				streamAgy(current, unreadContext(), { sessionId: "sess-stale-alias", signal: aborted.signal }),
			);
			const acceptedError = accepted[0];
			assert.ok(acceptedError && acceptedError.type === "error");
			assert.equal(acceptedError.reason, "aborted", "the current alias is not refused by the routing guard");
			assert.equal(acceptedError.error.errorMessage, "aborted");
		},
		{ account },
	);
});

test("ACP integration: quota exhaustion stays isolated from Codex and OpenCode Go replies", async () => {
	await withRuntime(async (runtime, home) => {
		const codex = fauxProvider({ provider: "codex", api: "openai-codex-responses", models: [{ id: "gpt-6.2-sol" }] });
		const openCodeGo = fauxProvider({ provider: "opencode-go", api: "opencode-go-chat", models: [{ id: "go-coder" }] });
		// No static catalog: the provider's baseline models come from the handshake the fake serves.
		await runtime.pool.discover();
		const agy = createAgyProvider(runtime);
		const testEnv: Record<string, string> = { PI_AGY_COMMAND: process.execPath, PI_AGY_HOME: home, PI_AGY_RESUME: "0" };
		const models = createModels({
			authContext: { env: async (name) => testEnv[name], fileExists: async () => false },
		});
		models.setProvider(codex.provider);
		models.setProvider(openCodeGo.provider);
		models.setProvider(agy);
		codex.setResponses([fauxAssistantMessage("codex reply before quota"), fauxAssistantMessage("codex reply after quota")]);
		openCodeGo.setResponses([fauxAssistantMessage("opencode go reply")]);
		const session = { sessionId: "sess-mixed-providers-1" };
		const ask = async (provider: string, id: string, content = "hello"): Promise<AssistantMessage> => {
			const model = models.getModel(provider, id);
			assert.ok(model, `${provider}/${id} is registered`);
			return models.completeSimple(model, ctx([{ role: "user", content, timestamp: Date.now() }]), session);
		};

		const codexBefore = await ask("codex", "gpt-6.2-sol");
		assert.equal(visibleText(codexBefore), "codex reply before quota");
		assert.equal(codexBefore.provider, "codex");
		assert.equal(codexBefore.stopReason, "stop");

		// Antigravity's own turn hits its exhausted quota.
		const agyModel = models.getModel("agy", MODEL.id);
		assert.ok(agyModel, "agy model is registered");
		const agyEvents = await collectEvents(
			models.streamSimple(agyModel, ctx([{ role: "user", content: "[SCENARIO:QUOTA] Antigravity quota", timestamp: Date.now() }]), session),
		);
		const agyError = agyEvents.find((event) => event.type === "error");
		assert.ok(agyError && agyError.type === "error");
		assert.match(agyError.error.errorMessage ?? "", /agy quota exhausted/i);

		// The other providers answer with the same session options, before and after that quota failure.
		const codexAfter = await ask("codex", "gpt-6.2-sol");
		const goAfter = await ask("opencode-go", "go-coder");
		assert.equal(visibleText(codexAfter), "codex reply after quota");
		assert.equal(visibleText(goAfter), "opencode go reply");
		for (const message of [codexAfter, goAfter]) {
			assert.equal(message.stopReason, "stop");
			assert.doesNotMatch(message.errorMessage ?? "", /agy|quota|exhausted/i);
		}

		// A host that hands the Codex model to the Antigravity handler gets the bridge's refusal, not agy's quota error,
		// even though that request's prompt would trigger the exhausted backend.
		const codexModel = models.getModel("codex", "gpt-6.2-sol");
		assert.ok(codexModel, "codex model is registered");
		const foreignEvents = await collectEvents(
			agy.streamSimple(
				codexModel,
				ctx([{ role: "user", content: "[SCENARIO:QUOTA] must not reach agy", timestamp: Date.now() }]),
				session,
			),
		);
		assert.equal(foreignEvents.length, 1);
		const foreignError = foreignEvents[0];
		assert.ok(foreignError && foreignError.type === "error");
		assert.equal(foreignError.error.provider, "codex");
		assert.equal(foreignError.error.api, "openai-codex-responses");
		assert.equal(foreignError.error.model, "gpt-6.2-sol");
		assert.equal(foreignError.error.errorMessage, "Antigravity rejected this model route. Nothing was sent to agy.");
	});
});

test("ACP adversarial: routing refusal covers a missing api and precedes an aborted signal", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const refusal = "Antigravity rejected this model route. Nothing was sent to agy.";
		const aborted = new AbortController();
		aborted.abort();
		let payloads = 0;
		// A model without an api, and a caller that already aborted: the route check runs first, so the turn still ends
		// as a routing refusal rather than as an abort that would hide the mis-dispatch.
		for (const model of [modelFor({ api: undefined as unknown as string }), modelFor({ provider: "codex", api: "openai-codex-responses" })]) {
			const events = await collectEvents(
				streamAgy(model, unreadContext(), {
					sessionId: "sess-neutral-refusal",
					signal: aborted.signal,
					onPayload: () => {
						payloads += 1;
						return undefined;
					},
				}),
			);
			assert.equal(events.length, 1);
			const error = events[0];
			assert.ok(error && error.type === "error");
			assert.equal(error.reason, "error", "a routing refusal is not reported as an abort");
			assert.equal(error.error.errorMessage, refusal);
			assert.equal(error.error.provider, model.provider);
			assert.equal(error.error.api, model.api);
			assert.equal(error.error.model, model.id);
		}
		assert.equal(payloads, 0);
		assert.equal(runtime.pool.status().pid, undefined);
	});
});

test("ACP adversarial: an unresolved account identity is not recorded as a compat isolation failure", async () => {
	const account: AccountRecord = { id: "work", alias: "work", enabled: true, createdAt: 0 };
	await withRuntime(
		async (runtime, home) => {
			// The fake agy writes no sign-in line and the wait is zero: the guard ends with nothing observed about the
			// account, which is an unknown, not evidence of a keyring fallback.
			const events = await collectEvents(
				makeStreamAgy(runtime)(
					modelFor({ provider: "agy-work", api: "agy-acp-work" }),
					ctx([{ role: "user", content: "hello", timestamp: Date.now() }]),
					{ sessionId: "sess-unresolved-identity" },
				),
			);
			const error = events.find((event) => event.type === "error");
			assert.ok(error && error.type === "error");
			const message = error.error.errorMessage ?? "";
			// Nothing was observed about token storage, so the guard must not assert the keyring fallback it never saw.
			assert.doesNotMatch(message, /did not switch to per-account token storage/);
			assert.match(message, /could not confirm/i);
			// The retry hint must name a command this bridge actually registers.
			assert.match(message, /\/agy-native login work/);
			assert.doesNotMatch(message, /\/agy-bridge login/);
			// An unknown identity is not a compat isolation verdict: the account stays offered, not hidden for 5 minutes.
			const state = await readFile(path.join(home, "accounts", "work", "state.json"), "utf8").catch(() => "");
			assert.doesNotMatch(state, /unusable/);
			assert.equal((await runtime.availability()).available, true);
		},
		{ account, identityTimeoutMs: 0 },
	);
});

test("ACP regression: an API-key runtime never serves the previous Google mode's cached quota", async () => {
	await withRuntime(
		async (runtime, home) => {
			// A stored key is what puts the default account in api-key mode (agy's own gemini-api-key auth method).
			await writeFile(path.join(home, "api-key"), "test-key-0123456789abcdef");
			// The account was in Google mode moments ago and its report is still inside the 120 s TTL.
			setCachedQuota(
				parseQuotaJson(
					JSON.stringify({
						status: "SUCCESS",
						command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [{ name: "5h", window: "5h", remaining_fraction: 0.88 }] }] } },
					}),
				),
				{ command: runtime.config.command, authMode: "google" },
			);

			let seenHeaders: Record<string, string> | undefined;
			const events = await collectEvents(
				makeStreamAgy(runtime)(MODEL, ctx([{ role: "user", content: "hello", timestamp: Date.now() }]), {
					sessionId: "sess-api-key-scope",
					onResponse: (res) => {
						seenHeaders = res.headers;
					},
				}),
			);
			const done = events.find((event) => event.type === "done");
			assert.ok(done && done.type === "done", "the API-key turn itself succeeds");
			assert.equal(seenHeaders?.["x-provider"], "antigravity-native");
			assert.equal(
				seenHeaders?.["x-antigravity-quota-5h"],
				undefined,
				"the Google report must not answer for the API-key account",
			);

			const doctor = await buildDoctor(runtime);
			assert.equal(doctor.lines.some((line) => line.startsWith("quota (cached)")), false);
			assert.ok(doctor.lines.includes("quota: not queried yet (run /agy-native quota)"));

			setCachedQuota(undefined, { command: runtime.config.command, authMode: "google" });
		},
		{ defaultAuth: "api-key" },
	);
});

test("ACP lifecycle: a stopped pool process reports no handshake", async () => {
	await withRuntime(async (runtime) => {
		await runtime.pool.discover();
		const running = runtime.pool.status();
		assert.equal(running.alive, true);
		assert.equal(running.init?.agentInfo?.version, "1.5.25", "the running process reports its handshake");

		await runtime.pool.reset();
		const stopped = runtime.pool.status();
		assert.equal(stopped.alive, false);
		assert.equal(stopped.init, undefined, "a stopped process must not keep reporting a handshake");
	});
});

test("ACP adversarial: a tool cancel agy ignores quarantines that process and keeps a healthy peer", async () => {
	await withRuntime(
		async (runtime) => {
			const streamAgy = makeStreamAgy(runtime);
			// A retained session from an earlier turn on the same process: it must not keep that process alive.
			const retained = await collectEvents(
				streamAgy(MODEL, ctx([{ role: "user", content: "[SCENARIO:THINK] warm the shared process", timestamp: Date.now() }]), {
					sessionId: "sess-retained",
				}),
			);
			assert.equal(retained.at(-1)?.type, "done");
			assert.equal(runtime.pool.status().idle, 1, "the earlier turn left a retained idle session");
			const wedgedPid = runtime.pool.status().pid;
			assert.equal(typeof wedgedPid, "number", "one process serves every session");

			// The wedged turn and a healthy peer are both admitted to that process; the wedge lands while the peer runs.
			const firstMsg = { role: "user" as const, content: "[SCENARIO:WEDGED_TOOL] inspect README", timestamp: Date.now() };
			const wedgedTurn = collectEvents(streamAgy(MODEL, ctx([firstMsg]), { sessionId: "sess-wedged" }));
			const peerTurn = collectEvents(
				streamAgy(MODEL, ctx([{ role: "user", content: "[SCENARIO:SLOW_OK] healthy peer", timestamp: Date.now() }]), {
					sessionId: "sess-peer",
				}),
			);
			const wedgedEvents = await withDeadline(wedgedTurn, 10_000, "the wedged tool turn");
			assert.ok(runtime.pool.status().busy >= 1, "the healthy peer is still running when the wedged turn returns");
			const done1 = wedgedEvents.find((event) => event.type === "done");
			assert.ok(done1 && done1.type === "done");
			assert.equal(done1.reason, "toolUse", "the tool call still reaches pi: nothing is parked");
			const toolCall = done1.message.content.find((block) => block.type === "toolCall");
			assert.ok(toolCall && toolCall.type === "toolCall");
			const wedgedSession = /WEDGED_SESSION (\S+)/.exec(visibleText(done1.message))?.[1];
			assert.ok(wedgedSession, "the fake named the ACP session whose cancel it ignored");

			// New work for the wedged pi session must not land on that process: it waits for the peer to drain it.
			const replacementTurn = collectEvents(
				streamAgy(
					MODEL,
					ctx([
						firstMsg,
						done1.message,
						{
							role: "toolResult",
							toolCallId: toolCall.id,
							toolName: "read",
							content: [{ type: "text", text: "[SCENARIO:PID_REPORT]" }],
							isError: false,
							timestamp: Date.now(),
						},
					]),
					{ sessionId: "sess-wedged" },
				),
			);
			const peerEvents = await withDeadline(peerTurn, 10_000, "the healthy peer");
			const peerDone = peerEvents.find((event) => event.type === "done");
			assert.ok(peerDone && peerDone.type === "done", "the healthy peer is not aborted by the quarantine");
			assert.equal(peerDone.reason, "stop");
			assert.match(
				visibleText(peerDone.message),
				new RegExp(`pid=${wedgedPid}\\b`),
				"the peer's already-admitted turn stayed on the shared process",
			);

			const replacementEvents = await withDeadline(replacementTurn, 10_000, "the replacement turn");
			const done2 = replacementEvents.find((event) => event.type === "done");
			assert.ok(done2 && done2.type === "done");
			assert.equal(done2.reason, "stop");
			const report = /PidReport pid=(\d+) sid=(\S+)/.exec(visibleText(done2.message));
			assert.ok(report, "the replacement turn reports the process that served it");
			assert.notEqual(Number(report[1]), wedgedPid, "no new work lands on the quarantined process");
			assert.notEqual(report[2], wedgedSession, "the wedged ACP session is never reused");
			assert.equal(runtime.pool.status().pid, Number(report[1]), "the pool now serves from the replacement process");

			// Tracked shutdown must stay bounded even though the wedged prompt never settled.
			const stopping = Date.now();
			await withDeadline(runtime.dispose(), 10_000, "shutdown after a wedged turn");
			assert.ok(Date.now() - stopping < 10_000);
			assert.equal(runtime.pool.status().alive, false);
		},
		{},
		{ PI_AGY_CANCEL_GRACE_MS: "500", PI_AGY_SETTLE_MS: "0" },
	);
});

test("ACP lifecycle: shutdown during a quarantine stays bounded", async () => {
	await withRuntime(
		async (runtime) => {
			const streamAgy = makeStreamAgy(runtime);
			const wedged = collectEvents(
				streamAgy(MODEL, ctx([{ role: "user", content: "[SCENARIO:WEDGED_TOOL]", timestamp: Date.now() }]), { sessionId: "sess-wedged-stop" }),
			);
			const peer = collectEvents(
				streamAgy(MODEL, ctx([{ role: "user", content: "[SCENARIO:SLOW_OK]", timestamp: Date.now() }]), { sessionId: "sess-peer-stop" }),
			);
			await withDeadline(wedged, 10_000, "the wedged turn");
			// The quarantine keeps the peer's admitted turn running; shutdown must still end in bounded time.
			const stopping = Date.now();
			await withDeadline(runtime.dispose(), 10_000, "shutdown during quarantine");
			assert.ok(Date.now() - stopping < 10_000);
			assert.equal(runtime.pool.status().alive, false);
			const peerEvents = await withDeadline(peer, 10_000, "the shutdown peer turn");
			assert.ok(peerEvents.length > 0, "a turn cut off by shutdown ends instead of hanging");
		},
		{},
		{ PI_AGY_CANCEL_GRACE_MS: "50" },
	);
});
/** Wait until the fake ACP log shows a prompt containing `marker`: pool admission is asynchronous, so a peer must be
 *  provably running before a test starts a turn that depends on it. */
async function waitForPromptLog(file: string, marker: string, ms = 30_000): Promise<void> {
	const deadline = Date.now() + ms;
	for (;;) {
		const log = await readFile(file, "utf8").catch(() => "");
		if (log.includes(marker)) return;
		if (Date.now() > deadline) throw new Error(`the fake ACP never received a prompt containing ${marker}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** The ACP session id a fake reply names ("Session <sid> ok."). */
function sessionOf(text: string): string | undefined {
	return /Session (\S+) ok\./.exec(text)?.[1];
}

test("ACP history: an onPayload replacement reaches agy and that session is never reused for pi's transcript", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const firstMsg = { role: "user" as const, content: "original request", timestamp: Date.now() };
		const events1 = await collectEvents(
			streamAgy(MODEL, ctx([firstMsg]), {
				sessionId: "sess-payload-replace",
				onPayload: () => ({ prompt: [{ type: "text", text: "[SCENARIO:ECHO] replaced by the caller" }] }),
			}),
		);
		const done1 = events1.find((event) => event.type === "done");
		assert.ok(done1 && done1.type === "done");
		assert.equal(done1.reason, "stop");
		const echoed = visibleText(done1.message);
		assert.match(echoed, /replaced by the caller/, "the callback's replacement is what agy receives");
		assert.doesNotMatch(echoed, /original request/);
		const replacedSession = /Echo sid=(\S+)/.exec(echoed)?.[1];
		assert.ok(replacedSession, "the fake named the ACP session that received the replacement");

		// The next turn carries pi's own transcript again: agy's conversation holds the caller's text, not that transcript.
		const secondMsg = { role: "user" as const, content: "second question", timestamp: Date.now() };
		const events2 = await collectEvents(
			streamAgy(MODEL, ctx([firstMsg, done1.message, secondMsg]), { sessionId: "sess-payload-replace" }),
		);
		const done2 = events2.find((event) => event.type === "done");
		assert.ok(done2 && done2.type === "done");
		assert.equal(done2.reason, "stop");
		const replayedSession = sessionOf(visibleText(done2.message));
		assert.ok(replayedSession, "the original transcript is served by a fresh ACP session");
		assert.notEqual(replayedSession, replacedSession, "a conversation holding a rewritten prompt is not reused");

		// Reuse of healthy sessions is untouched: the fresh conversation is reused by its own continuation.
		const thirdMsg = { role: "user" as const, content: "third question", timestamp: Date.now() };
		const events3 = await collectEvents(
			streamAgy(MODEL, ctx([firstMsg, done1.message, secondMsg, done2.message, thirdMsg]), { sessionId: "sess-payload-replace" }),
		);
		const done3 = events3.find((event) => event.type === "done");
		assert.ok(done3 && done3.type === "done");
		assert.equal(sessionOf(visibleText(done3.message)), replayedSession, "a healthy continuation still reuses its session");
	});
});

test("ACP history: an in-place prompt change is honoured and withholds reuse, a no-op callback keeps it", async () => {
	await withRuntime(async (runtime) => {
		const streamAgy = makeStreamAgy(runtime);
		const followUp = async (sessionId: string, firstMsg: Message, firstDone: AssistantMessage): Promise<string | undefined> => {
			const events = await collectEvents(
				streamAgy(MODEL, ctx([firstMsg, firstDone, { role: "user", content: "next", timestamp: Date.now() }]), { sessionId }),
			);
			const done = events.find((event) => event.type === "done");
			assert.ok(done && done.type === "done");
			return sessionOf(visibleText(done.message));
		};

		// (a) The hook edits the prompt block it was handed and returns undefined: pi-ai's contract is that the payload
		// object it passes is the request, so the edit is what agy must receive.
		const firstMsg = { role: "user" as const, content: "[SCENARIO:ECHO] before mutation", timestamp: Date.now() };
		const mutated = await collectEvents(
			streamAgy(MODEL, ctx([firstMsg]), {
				sessionId: "sess-payload-block",
				onPayload: (payload) => {
					const blocks = (payload as { prompt: Array<{ type: string; text?: string }> }).prompt;
					const last = blocks.at(-1);
					if (!last || last.type !== "text") throw new Error("expected a trailing text prompt block");
					last.text = "[SCENARIO:ECHO] mutated in place";
					return undefined;
				},
			}),
		);
		const mutatedDone = mutated.find((event) => event.type === "done");
		assert.ok(mutatedDone && mutatedDone.type === "done");
		const mutatedText = visibleText(mutatedDone.message);
		assert.match(mutatedText, /mutated in place/, "an in-place block edit is what agy receives");
		assert.doesNotMatch(mutatedText, /before mutation/);
		const mutatedSession = /Echo sid=(\S+)/.exec(mutatedText)?.[1];
		assert.ok(mutatedSession);
		assert.notEqual(
			await followUp("sess-payload-block", firstMsg, mutatedDone.message),
			mutatedSession,
			"an edited block diverges the conversation from pi's transcript",
		);

		// (b) The hook reassigns payload.prompt and returns undefined: the payload object is the request.
		const reassignMsg = { role: "user" as const, content: "[SCENARIO:ECHO] before reassignment", timestamp: Date.now() };
		const reassigned = await collectEvents(
			streamAgy(MODEL, ctx([reassignMsg]), {
				sessionId: "sess-payload-assign",
				onPayload: (payload) => {
					(payload as { prompt: unknown }).prompt = [{ type: "text", text: "[SCENARIO:ECHO] reassigned in place" }];
					return undefined;
				},
			}),
		);
		const reassignedDone = reassigned.find((event) => event.type === "done");
		assert.ok(reassignedDone && reassignedDone.type === "done");
		const reassignedText = visibleText(reassignedDone.message);
		assert.match(reassignedText, /reassigned in place/);
		const reassignedSession = /Echo sid=(\S+)/.exec(reassignedText)?.[1];
		assert.ok(reassignedSession);
		assert.notEqual(
			await followUp("sess-payload-assign", reassignMsg, reassignedDone.message),
			reassignedSession,
			"a reassigned prompt diverges the conversation from pi's transcript",
		);

		// (c) A callback that inspects the payload, or returns an equal copy, changes nothing about agy's context.
		const untouchedMsg = { role: "user" as const, content: "[SCENARIO:ECHO] untouched", timestamp: Date.now() };
		let sawPrompt = false;
		const untouched = await collectEvents(
			streamAgy(MODEL, ctx([untouchedMsg]), {
				sessionId: "sess-payload-noop",
				onPayload: (payload) => {
					sawPrompt = Array.isArray((payload as { prompt?: unknown }).prompt);
					return undefined;
				},
			}),
		);
		const untouchedDone = untouched.find((event) => event.type === "done");
		assert.ok(untouchedDone && untouchedDone.type === "done");
		assert.equal(sawPrompt, true, "the callback still receives the prompt");
		const untouchedSession = /Echo sid=(\S+)/.exec(visibleText(untouchedDone.message))?.[1];
		assert.ok(untouchedSession);
		const again = await collectEvents(
			streamAgy(
				MODEL,
				ctx([untouchedMsg, untouchedDone.message, { role: "user", content: "next", timestamp: Date.now() }]),
				{
					sessionId: "sess-payload-noop",
					onPayload: (payload) => {
						const blocks = (payload as { prompt: Array<Record<string, unknown>> }).prompt;
						return { prompt: blocks.map((block) => ({ ...block })) };
					},
				},
			),
		);
		const againDone = again.find((event) => event.type === "done");
		assert.ok(againDone && againDone.type === "done");
		assert.equal(
			sessionOf(visibleText(againDone.message)),
			untouchedSession,
			"an equal prompt keeps the healthy session reusable",
		);
	});
});

test("ACP history: a rewritten prompt drops the pi session's resume record and leaves other records alone", async () => {
	await withRuntime(
		async (runtime, home) => {
			const streamAgy = makeStreamAgy(runtime);
			const resumeFile = path.join(home, "gemini.resume.json");
			const record = (acpSessionId: string) => ({ acpSessionId, chainLength: 1, chainLast: "seed", steps: 0, savedAt: 0, mode: "default-agent" });
			// Prepared records that do not match these requests' chains: the pool skips them without deleting them, so what
			// this test observes is the turn's own handling of the record.
			await writeFile(
				resumeFile,
				JSON.stringify({
					version: 1,
					sessions: {
						"sess-record-diverged": record("10000000-0000-4000-8000-00000000dead"),
						"sess-record-failed": record("10000000-0000-4000-8000-00000000f00d"),
						"sess-record-kept": record("10000000-0000-4000-8000-00000000beef"),
					},
				}),
			);
			const readRecords = async (): Promise<Record<string, unknown>> =>
				(JSON.parse(await readFile(resumeFile, "utf8")) as { sessions?: Record<string, unknown> }).sessions ?? {};

			const events = await collectEvents(
				streamAgy(MODEL, ctx([{ role: "user", content: "original request", timestamp: Date.now() }]), {
					sessionId: "sess-record-diverged",
					onPayload: () => ({ prompt: [{ type: "text", text: "rewritten by the caller" }] }),
				}),
			);
			const done = events.find((event) => event.type === "done");
			assert.ok(done && done.type === "done");
			const afterDivergence = await readRecords();
			assert.equal(
				afterDivergence["sess-record-diverged"],
				undefined,
				"a conversation that took a rewritten prompt must not be reattached later",
			);
			assert.ok(afterDivergence["sess-record-kept"], "another pi session's record is untouched");
			assert.ok(afterDivergence["sess-record-failed"], "no record is dropped for a pi session this turn did not touch");

			// A divergent turn that fails must not leave a record pointing at its rewritten conversation either.
			const failed = await collectEvents(
				streamAgy(MODEL, ctx([{ role: "user", content: "doomed request", timestamp: Date.now() }]), {
					sessionId: "sess-record-failed",
					onPayload: () => ({ prompt: [{ type: "text", text: "[SCENARIO:QUOTA] rewritten by the caller" }] }),
				}),
			);
			assert.ok(failed.find((event) => event.type === "error"), "the rewritten turn fails as the backend said");
			assert.equal(
				(await readRecords())["sess-record-failed"],
				undefined,
				"a failed turn that already sent a rewritten prompt drops its record too",
			);

			// An ordinary turn leaves its own record in place.
			const healthy = await collectEvents(
				streamAgy(MODEL, ctx([{ role: "user", content: "plain request", timestamp: Date.now() }]), { sessionId: "sess-record-kept" }),
			);
			assert.equal(healthy.find((event) => event.type === "done")?.type, "done");
			assert.ok((await readRecords())["sess-record-kept"], "a healthy turn keeps the resume record");
		},
		{},
		{ PI_AGY_RESUME: "1" },
	);
});

/** A fake agy that keeps agy's own conversation store below the `--gemini-dir` the bridge stages, so a conversation
 *  can be reopened by a later process with `session/resume`, and that logs every prompt inside the session work dir. */
function fakeWithConversationStore(): Partial<RuntimeOptions> {
	return {
		pool: {
			buildArgs: (staging: { geminiDir: string }) => [FAKE_ACP, "--gemini-dir", staging.geminiDir],
			env: { ...process.env, FAKE_ACP_PROMPT_LOG: "prompts.log" },
		},
	};
}

/** Resume evidence needs agy's SQLite conversation store: on a Node without `node:sqlite` the bridge replays instead
 *  (by design), so these tests say they were skipped rather than claiming a resume they could not observe. */
function hasConversationStore(): boolean {
	try {
		execFileSync(process.execPath, ["-e", "require('node:sqlite')"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/** Kill the OS process agy runs in (a real restart, not a pool reset) and wait until the pool forgot everything it held
 *  there: the bug this guards against is reattaching a conversation the dead process left behind. */
async function killAgyProcess(runtime: AgyRuntime, ms = 10_000): Promise<number> {
	const pid = runtime.pool.status().pid;
	assert.equal(typeof pid, "number", "a running agy process to kill");
	process.kill(pid as number, "SIGKILL");
	const deadline = Date.now() + ms;
	for (;;) {
		const status = runtime.pool.status();
		if (!status.alive && status.idle + status.busy === 0) return pid as number;
		if (Date.now() > deadline) throw new Error("the pool did not forget the killed agy process");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

interface ResumeReport {
	pid: number;
	sid: string;
	/** How this process opened the session the prompt arrived on: `new` or `resume`. */
	via: string;
	model: string;
	thought: string;
	/** `session/resume` calls this process handled. */
	resumes: number;
	/** Prompts the conversation held before this one. */
	prompts: number;
	first: string;
}

function resumeReport(text: string): ResumeReport | undefined {
	const match = /ResumeReport pid=(\d+) sid=(\S+) via=(\S+) model=(\S+) thought=(\S+) resumes=(\d+) prompts=(\d+) first=(.*)/.exec(text);
	if (!match) return undefined;
	return {
		pid: Number(match[1]),
		sid: match[2] as string,
		via: match[3] as string,
		model: match[4] as string,
		thought: match[5] as string,
		resumes: Number(match[6]),
		prompts: Number(match[7]),
		first: match[8] as string,
	};
}

/** The last prompt the fake received (its side-channel log inside the session work dir). */
async function lastFakePrompt(home: string): Promise<string> {
	const lines = (await readFile(path.join(home, "work", "prompts.log"), "utf8")).trim().split("\n").filter(Boolean);
	return (JSON.parse(lines.at(-1) ?? "{}") as { text?: string }).text ?? "";
}

async function resumeRecordOf(home: string, piSessionId: string): Promise<{ acpSessionId?: string } | undefined> {
	const file = path.join(home, "gemini.resume.json");
	const parsed = JSON.parse(await readFile(file, "utf8").catch(() => '{"sessions":{}}')) as {
		sessions?: Record<string, { acpSessionId?: string }>;
	};
	return parsed.sessions?.[piSessionId];
}

/** Claude has its own id and levels, so a resumed session running agy's default model or thinking level is visible. */
const CLAUDE = testModel("claude-opus-5-5", "Claude Opus 5.5", ["low", "medium", "high"]);

test("ACP resume: a restarted agy reattaches the recorded conversation without replaying history", async (t) => {
	if (!hasConversationStore()) return t.skip("node:sqlite is unavailable, so agy's conversation store cannot be read");
	// Declared before the runtime exists: the pool logs while it is being built.
	const logs: string[] = [];
	await withRuntime(
		async (runtime, home) => {
			const streamAgy = makeStreamAgy(runtime);
			const options = { sessionId: "sess-resume-restart", reasoning: "high" as const };
			const firstMsg: Message = { role: "user", content: "CODENAME=pomegranate; remember it", timestamp: Date.now() };

			const events1 = await collectEvents(streamAgy(CLAUDE, ctx([firstMsg]), options));
			const done1 = events1.find((event) => event.type === "done");
			assert.ok(done1 && done1.type === "done");
			assert.equal(done1.reason, "stop");
			const sid = sessionOf(visibleText(done1.message));
			assert.ok(sid, "the first turn named the ACP session that holds it");

			// The restart depends on this record, and it must point at that conversation before the process dies.
			await runtime.pool.flushRecords();
			assert.equal((await resumeRecordOf(home, "sess-resume-restart"))?.acpSessionId, sid);

			const killedPid = await killAgyProcess(runtime);

			const secondMsg: Message = { role: "user", content: "[SCENARIO:RESUME_REPORT] and the second question", timestamp: Date.now() };
			const events2 = await collectEvents(streamAgy(CLAUDE, ctx([firstMsg, done1.message, secondMsg]), options));
			const done2 = events2.find((event) => event.type === "done");
			assert.ok(done2 && done2.type === "done");
			assert.equal(done2.reason, "stop");
			const report = resumeReport(visibleText(done2.message));
			assert.ok(report, "the continued turn reports how its session was opened");

			assert.notEqual(report.pid, killedPid, "a new agy process served the continued turn");
			assert.equal(runtime.pool.status().pid, report.pid, "the pool reports the process that answered");
			assert.equal(report.sid, sid, "the agy conversation the killed process held was reattached");
			assert.equal(report.via, "resume", "session/resume opened it instead of a new session");
			assert.equal(report.resumes, 1, "exactly one session/resume reached agy");
			assert.equal(report.prompts, 1, "the reattached conversation still holds the first turn");
			assert.match(report.first, /CODENAME=pomegranate/);
			assert.equal(report.model, CLAUDE.id, "the resumed session runs the requested model, not agy's default");
			assert.equal(report.thought, "high", "the resumed session runs the requested thinking level");
			assert.ok(
				logs.some((line) => line.startsWith("resume: reattached agy conversation")),
				"the pool reports a reattachment, not a replay that happens to look like one",
			);

			const sent = await lastFakePrompt(home);
			assert.match(sent, /and the second question/);
			assert.doesNotMatch(sent, /CODENAME=pomegranate/, "the reattached conversation receives only the new input");
		},
		{ ...fakeWithConversationStore(), log: (message: string) => logs.push(message) },
		{ PI_AGY_RESUME: "1" },
	);
});

test("ACP resume: a record whose conversation another client continued is replayed, never attached", async (t) => {
	if (!hasConversationStore()) return t.skip("node:sqlite is unavailable, so agy's conversation store cannot be read");
	// Declared before the runtime exists: the pool logs while it is being built.
	const logs: string[] = [];
	await withRuntime(
		async (runtime, home) => {
			const streamAgy = makeStreamAgy(runtime);
			const options = { sessionId: "sess-resume-stale", reasoning: "high" as const };
			const firstMsg: Message = { role: "user", content: "CODENAME=pomegranate; remember it", timestamp: Date.now() };

			const events1 = await collectEvents(streamAgy(CLAUDE, ctx([firstMsg]), options));
			const done1 = events1.find((event) => event.type === "done");
			assert.ok(done1 && done1.type === "done");
			const staleSid = sessionOf(visibleText(done1.message));
			assert.ok(staleSid);
			await runtime.pool.flushRecords();
			assert.equal((await resumeRecordOf(home, "sess-resume-stale"))?.acpSessionId, staleSid);

			const killedPid = await killAgyProcess(runtime);

			// Another client (a second pi window, a branch) prompted the recorded conversation after the record: reattaching
			// it would answer for someone else's turns.
			execFileSync(
				process.execPath,
				[FAKE_ACP, "--gemini-dir", path.join(home, "gemini"), "--external-prompt", "--session", staleSid, "--text", "another client continued this"],
				{ stdio: "ignore" },
			);

			const secondMsg: Message = { role: "user", content: "[SCENARIO:RESUME_REPORT] after the stale record", timestamp: Date.now() };
			const events2 = await collectEvents(streamAgy(CLAUDE, ctx([firstMsg, done1.message, secondMsg]), options));
			const done2 = events2.find((event) => event.type === "done");
			assert.ok(done2 && done2.type === "done");
			const report = resumeReport(visibleText(done2.message));
			assert.ok(report, "the continued turn reports how its session was opened");

			assert.notEqual(report.pid, killedPid, "a new agy process served the continued turn");
			assert.equal(report.via, "new", "the stale conversation is not attached: the turn runs in a fresh session");
			assert.notEqual(report.sid, staleSid, "the conversation another client continued is left alone");
			assert.equal(report.resumes, 0, "the stale record is refused before agy is asked to reopen it");
			assert.equal(report.prompts, 0, "the fresh session starts with no history of its own");
			assert.ok(
				logs.some((line) => line.includes("resume: skipped (agy conversation was prompted by another client or branch)")),
				"the conversation check is what refused the record, not an unrelated mismatch",
			);

			const sent = await lastFakePrompt(home);
			assert.match(sent, /CODENAME=pomegranate/, "pi's transcript is replayed in full instead");
			assert.match(sent, /after the stale record/);

			await runtime.pool.flushRecords();
			assert.equal(
				(await resumeRecordOf(home, "sess-resume-stale"))?.acpSessionId,
				report.sid,
				"the stale record is replaced by the conversation that now holds the transcript",
			);
		},
		{ ...fakeWithConversationStore(), log: (message: string) => logs.push(message) },
		{ PI_AGY_RESUME: "1" },
	);
});

test("ACP deadline: an expired request leaves the pool drain and the healthy peer untouched", async () => {
	await withRuntime(
		async (runtime, home) => {
			const promptLog = path.join(home, "work", "prompts.log");
			const streamAgy = makeStreamAgy(runtime);
			const peer = collectEvents(
				streamAgy(MODEL, ctx([{ role: "user", content: "[SCENARIO:SLOW_OK] peer", timestamp: Date.now() }]), {
					sessionId: "sess-peer-budget",
				}),
			);
			// The peer must already be running on the shared process when the quarantine starts the drain.
			await waitForPromptLog(promptLog, "SLOW_OK");
			const wedged = await withDeadline(
				collectEvents(
					streamAgy(MODEL, ctx([{ role: "user", content: "[SCENARIO:WEDGED_TOOL]", timestamp: Date.now() }]), {
						sessionId: "sess-wedged-budget",
					}),
				),
				10_000,
				"the wedged turn",
			);
			const wedgedDone = wedged.find((event) => event.type === "done");
			assert.ok(wedgedDone && wedgedDone.type === "done");
			assert.equal(wedgedDone.reason, "toolUse");
			assert.ok(runtime.pool.status().busy >= 1, "the healthy peer still holds the quarantined process");

			const startedAt = Date.now();
			const expired = await withDeadline(
				collectEvents(
					streamAgy(MODEL, ctx([{ role: "user", content: "[SCENARIO:PID_REPORT] expired-admission", timestamp: Date.now() }]), {
						sessionId: "sess-expired-budget",
						timeoutMs: 400,
					}),
				),
				10_000,
				"the expired request",
			);
			const elapsed = Date.now() - startedAt;
			const error = expired.find((event) => event.type === "error");
			assert.ok(error && error.type === "error", "a request whose budget ends while it waits for the drain fails");
			assert.match(error.error.errorMessage ?? "", /agy request timed out/);
			assert.equal(expired.some((event) => event.type === "done"), false);
			assert.ok(elapsed < 1_300, `the request ended on its own deadline (${elapsed}ms), not after the drain`);

			// The peer's already-admitted turn finishes untouched.
			const peerEvents = await withDeadline(peer, 10_000, "the healthy peer");
			const peerDone = peerEvents.find((event) => event.type === "done");
			assert.ok(peerDone && peerDone.type === "done", "the expired request did not cancel the healthy peer");
			assert.equal(peerDone.reason, "stop");
			assert.match(visibleText(peerDone.message), /SLOW_OK/);

			// The pool still serves: the replacement process takes new work.
			const after = await withDeadline(
				collectEvents(
					streamAgy(MODEL, ctx([{ role: "user", content: "[SCENARIO:PID_REPORT] after the drain", timestamp: Date.now() }]), {
						sessionId: "sess-after-drain",
					}),
				),
				10_000,
				"the turn after the drain",
			);
			const afterDone = after.find((event) => event.type === "done");
			assert.ok(afterDone && afterDone.type === "done");
			assert.match(visibleText(afterDone.message), /PidReport pid=\d+/);

			const log = await readFile(promptLog, "utf8");
			assert.doesNotMatch(log, /expired-admission/, "a request that never got its lease sends no prompt");
			assert.match(log, /after the drain/);
		},
		{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_PROMPT_LOG: "prompts.log" } } },
		{ PI_AGY_CANCEL_GRACE_MS: "500", PI_AGY_SETTLE_MS: "0" },
	);
});

test("ACP deadline: the remaining budget is carried through replay parts into the final turn", async () => {
	await withRuntime(
		async (runtime) => {
			const streamAgy = makeStreamAgy(runtime);
			// Over agy's per-prompt limit, so the history is delivered as bounded replay parts before the actual question.
			const filler = "context line\n".repeat(12_000);
			const messages: Message[] = [
				{ role: "user", content: filler, timestamp: Date.now() },
				fauxAssistantMessage("noted"),
				{ role: "user", content: "[SCENARIO:SLOW_OK] final question", timestamp: Date.now() },
			];
			// 2 s for the request: the replay part spends 1.2 s of it, leaving too little for a final turn that takes 1.5 s.
			// A turn that got a fresh timeout instead would finish, which is what this test rules out.
			const events = await withDeadline(
				collectEvents(streamAgy(MODEL, ctx(messages), { sessionId: "sess-budget-replay", timeoutMs: 2_000 })),
				20_000,
				"the bounded replay request",
			);
			const error = events.find((event) => event.type === "error");
			assert.ok(error && error.type === "error", "the final turn inherits what the replay parts did not spend");
			assert.match(error.error.errorMessage ?? "", /agy request timed out/);
			assert.equal(events.some((event) => event.type === "done"), false);
		},
		{},
		{ PI_AGY_CANCEL_GRACE_MS: "50" },
	);
});

// B05: the bridge does not rewrite the user's words. A prompt that mentions an agy command is prose, and prose reaches
// ACP exactly as pi supplied it: no zero-width fixup, no command stripped, no session operation triggered by text.
interface PromptLogBlock {
	type?: string;
	text?: string;
	resource?: { uri?: string; mimeType?: string; text?: string };
}

interface PromptLogEntry {
	sid?: string;
	text?: string;
	blocks?: PromptLogBlock[];
}

async function promptLogEntries(home: string): Promise<PromptLogEntry[]> {
	const raw = await readFile(path.join(home, "work", "prompts.log"), "utf8").catch(() => "");
	return raw
		.trim()
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => JSON.parse(line) as PromptLogEntry);
}

function assertEmbeddedPrompt(entry: PromptLogEntry | undefined, expected: string, label: string): void {
	assert.ok(entry, `${label}: prompt reached agy`);
	const blocks = entry.blocks ?? [];
	assert.equal(blocks.some((block) => block.type === "text"), false, `${label}: zero text blocks`);
	const promptBlocks = blocks.filter(
		(block) => block.type === "resource" && block.resource?.uri?.startsWith("pi://user-message.txt"),
	);
	assert.ok(promptBlocks.length > 0, `${label}: prompt sent as an embedded resource`);
	for (const [index, block] of promptBlocks.entries()) {
		const expectedUri = index === 0 ? "pi://user-message.txt" : `pi://user-message.txt?part=${index + 1}`;
		assert.equal(block.resource?.uri, expectedUri, `${label}: resource ${index} uri`);
		assert.equal(block.resource?.mimeType, "text/plain", `${label}: resource ${index} mime type`);
	}
	const sent = promptBlocks.map((block) => block.resource?.text ?? "").join("");
	assert.equal(sent, expected, `${label}: exact verbatim prompt text`);
	assert.equal(sent.startsWith("/"), true, `${label}: leading slash stays first`);
	assert.equal(JSON.stringify(blocks).includes("\u200B"), false, `${label}: no zero-width character`);
}

test("ACP prompt fidelity: command-looking user text reaches agy unchanged", async () => {
	await withRuntime(
		async (runtime, home) => {
			const promptLog = path.join(home, "work", "prompts.log");
			const original = "Explícame qué hace `/logout` y `/plan`, y por qué /usage no gasta cuota.";
			const events = await collectEvents(
				makeStreamAgy(runtime)(MODEL, ctx([{ role: "user", content: original, timestamp: Date.now() }]), {
					sessionId: "sess-prompt-fidelity",
				}),
			);
			assert.equal(events.find((event) => event.type === "error"), undefined);
			await waitForPromptLog(promptLog, "/logout");
			const wire = await readFile(promptLog, "utf8");
			assert.ok(wire.includes(original), "the user block arrived verbatim");
			assert.equal(wire.includes("\u200B"), false, "no zero-width character was inserted");
			const entry = (await promptLogEntries(home)).at(-1);
			assert.ok(
				entry?.blocks?.some((block) => block.type === "text" && block.text === original),
				"mid-sentence commands travel as a text block verbatim",
			);
			assert.equal(
				entry?.blocks?.some((block) => block.resource?.uri?.startsWith("pi://user-message.txt")),
				false,
				"normal prose does not take the leading-slash resource route",
			);
		},
		{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_PROMPT_LOG: "prompts.log" } } },
	);
});

test("ACP prompt fidelity: leading-slash prompts travel as embedded resource blocks on cold and warm sessions", async () => {
	await withRuntime(
		async (runtime, home) => {
			const streamAgy = makeStreamAgy(runtime);
			const cases = [
				{ input: "/usage", expected: "/usage" },
				// serializeLatest trims surrounding whitespace before buildPrompt; the bridge adds no bytes of its own.
				{ input: "  /compact", expected: "/compact" },
				{ input: "/plan\nstep 1", expected: "/plan\nstep 1" },
			];

			for (const [index, { input, expected }] of cases.entries()) {
				const label = `cold ${JSON.stringify(input)}`;
				const before = (await promptLogEntries(home)).length;
				const events = await collectEvents(
					streamAgy(MODEL, ctx([{ role: "user", content: input, timestamp: Date.now() }]), {
						sessionId: `sess-slash-cold-${index}`,
					}),
				);
				assert.equal(events.find((event) => event.type === "error"), undefined, `${label}: turn succeeds`);
				assert.ok(events.find((event) => event.type === "done"), `${label}: done event`);
				const entries = await promptLogEntries(home);
				assert.ok(entries.length > before, `${label}: prompt logged`);
				assertEmbeddedPrompt(entries.at(-1), expected, label);
			}

			const firstMsg: Message = { role: "user", content: "warm up", timestamp: Date.now() };
			const firstEvents = await collectEvents(streamAgy(MODEL, ctx([firstMsg]), { sessionId: "sess-slash-warm" }));
			const firstDone = firstEvents.find((event) => event.type === "done");
			assert.ok(firstDone && firstDone.type === "done", "warm setup turn succeeds");
			const warmSession = sessionOf(visibleText(firstDone.message));
			assert.ok(warmSession, "warm setup turn names its ACP session");
			let warmMessages: Message[] = [firstMsg, firstDone.message];

			for (const { input, expected } of cases) {
				const label = `warm ${JSON.stringify(input)}`;
				const before = (await promptLogEntries(home)).length;
				const userMsg: Message = { role: "user", content: input, timestamp: Date.now() };
				const events = await collectEvents(
					streamAgy(MODEL, ctx([...warmMessages, userMsg]), { sessionId: "sess-slash-warm" }),
				);
				assert.equal(events.find((event) => event.type === "error"), undefined, `${label}: turn succeeds`);
				const done = events.find((event) => event.type === "done");
				assert.ok(done && done.type === "done", `${label}: done event`);
				assert.equal(sessionOf(visibleText(done.message)), warmSession, `${label}: warm session was reused`);
				const entries = await promptLogEntries(home);
				assert.ok(entries.length > before, `${label}: prompt logged`);
				const entry = entries.at(-1);
				assertEmbeddedPrompt(entry, expected, label);
				assert.equal(
					entry?.blocks?.some((block) => block.resource?.uri === "pi://conversation.md"),
					false,
					`${label}: reused session sends no history resource`,
				);
				warmMessages = [...warmMessages, userMsg, done.message];
			}
		},
		{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_PROMPT_LOG: "prompts.log" } } },
	);
});

test("ACP prompt fidelity: leading-slash prompts fall back to text without embeddedContext", async () => {
	await withRuntime(
		async (runtime, home) => {
			const streamAgy = makeStreamAgy(runtime);
			const firstMsg: Message = { role: "user", content: "warm up", timestamp: Date.now() };
			const firstEvents = await collectEvents(streamAgy(MODEL, ctx([firstMsg]), { sessionId: "sess-slash-fallback" }));
			const firstDone = firstEvents.find((event) => event.type === "done");
			assert.ok(firstDone && firstDone.type === "done");
			assert.equal(runtime.features.embeddedContext, false, "the fake advertised no embedded context");

			const prompt = "/usage";
			const events = await collectEvents(
				streamAgy(MODEL, ctx([firstMsg, firstDone.message, { role: "user", content: prompt, timestamp: Date.now() }]), {
					sessionId: "sess-slash-fallback",
				}),
			);
			assert.equal(events.find((event) => event.type === "error"), undefined);
			const done = events.find((event) => event.type === "done");
			assert.ok(done && done.type === "done");
			assert.equal(sessionOf(visibleText(done.message)), sessionOf(visibleText(firstDone.message)), "warm session reused");

			const entry = (await promptLogEntries(home)).at(-1);
			assert.ok(entry, "prompt reached agy");
			const blocks = entry.blocks ?? [];
			assert.equal(blocks.some((block) => block.type === "resource"), false, "no resource block without embedded context");
			assert.equal(
				blocks.filter((block) => block.type === "text").map((block) => block.text ?? "").join(""),
				prompt,
				"the fallback text block carries the prompt verbatim",
			);
			assert.equal(JSON.stringify(blocks).includes("\u200B"), false, "no zero-width character");
		},
		{
			pool: {
				buildArgs: () => [FAKE_ACP],
				env: {
					...process.env,
					FAKE_ACP_PROMPT_LOG: "prompts.log",
					FAKE_ACP_NO_EMBEDDED_CONTEXT: "1",
				},
			},
		},
	);
});

// agy 1.6.4 serves a session from its prompt cache only after one of its turns has completed (measured 2026-12-25: a first
// turn cancelled at a tool call left every later turn uncached; letting it end, ~145 ms later, gave 92-94% from turn 2).
test("ACP cache: a session's first tool turn ends on its own, and later tool turns are cancelled as before", async () => {
	const body = async (runtime: AgyRuntime): Promise<void> => {
		const streamAgy = makeStreamAgy(runtime);
		const messages: Message[] = [{ role: "user", content: "[SCENARIO:SETTLE_ENDS] one", timestamp: Date.now() }];
		const reasons: Array<string | undefined> = [];
		for (let turn = 0; turn < 3; turn += 1) {
			const done = (await collectEvents(streamAgy(MODEL, ctx(messages), { sessionId: "sess-settle" }))).find((event) => event.type === "done");
			assert.ok(done && done.type === "done");
			assert.equal(done.reason, "toolUse");
			const calls = done.message.content.filter((block) => block.type === "toolCall");
			assert.equal(calls.length, 1);
			reasons.push(done.message.rawStopReason);
			messages.push(done.message, {
				role: "toolResult",
				toolCallId: calls[0]!.id,
				toolName: "read",
				content: [{ type: "text", text: "[SCENARIO:SETTLE_ENDS] again" }],
				isError: false,
				timestamp: Date.now(),
			} as Message);
		}
		assert.deepEqual(reasons, ["end_turn", "cancelled", "cancelled"]);
		assert.deepEqual([runtime.pool.status().idle, runtime.pool.status().busy], [1, 0]);
	};
	// No window for parallel calls: only the first-turn rule may delay a cancel here.
	await withRuntime(body, {}, { PI_AGY_PARALLEL_MS: "0", PI_AGY_SETTLE_MS: "4000" });
});

test("ACP cache: waiting for the first turn stops at once when agy goes on, and at the limit when it does not end", async () => {
	for (const [mode, settleMs, maxMs] of [["TALKS", "4000", 2_000], ["NATIVE", "4000", 2_000], ["HANGS", "300", 2_500]] as const) {
		await withRuntime(
			async (runtime) => {
				await runtime.pool.discover(false);
				const started = Date.now();
				const message = { role: "user" as const, content: `[SCENARIO:SETTLE_${mode}]`, timestamp: Date.now() };
				const done = (await collectEvents(makeStreamAgy(runtime)(MODEL, ctx([message]), { sessionId: `sess-${mode}` }))).find((event) => event.type === "done");
				assert.ok(done && done.type === "done", mode);
				assert.equal(done.reason, "toolUse", mode);
				assert.equal(done.message.rawStopReason, "cancelled", mode);
				assert.deepEqual(done.message.content.map((block) => block.type), ["text", "toolCall"], mode);
				assert.doesNotMatch(JSON.stringify(done.message.content), /says hello/, mode);
				assert.ok(Date.now() - started < maxMs, `${mode} took ${Date.now() - started} ms`);
			},
			{},
			{ PI_AGY_SETTLE_MS: settleMs },
		);
	}
});

test("ACP cache: PI_AGY_SETTLE_MS=0 cancels the first tool turn at once", async () => {
	await withRuntime(
		async (runtime) => {
			const message = { role: "user" as const, content: "[SCENARIO:SETTLE_ENDS]", timestamp: Date.now() };
			const done = (await collectEvents(makeStreamAgy(runtime)(MODEL, ctx([message]), { sessionId: "sess-off" }))).find((event) => event.type === "done");
			assert.ok(done && done.type === "done");
			assert.equal(done.message.rawStopReason, "cancelled");
		},
		{},
		{ PI_AGY_SETTLE_MS: "0", PI_AGY_PARALLEL_MS: "0" },
	);
});

const parallelTurn = async (runtime: AgyRuntime, mode: string) => {
	const user = { role: "user" as const, content: `[SCENARIO:PARALLEL_${mode}]`, timestamp: Date.now() };
	const events = await collectEvents(makeStreamAgy(runtime)(MODEL, ctx([user]), { sessionId: `sess-parallel-${mode}` }));
	const done = events.find((event) => event.type === "done");
	assert.ok(done && done.type === "done", `${mode}: ${JSON.stringify(events.at(-1))}`);
	assert.equal(done.reason, "toolUse", mode);
	const calls = done.message.content.filter((block) => block.type === "toolCall");
	return { user, events, message: done.message, calls };
};

async function eventLogEntries(home: string): Promise<Array<Record<string, unknown>>> {
	const raw = await readFile(path.join(home, "work", "events.log"), "utf8").catch(() => "");
	return raw
		.trim()
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("ACP permission race: a request during session/cancel gets no reply, and a later turn is rejected again", async () => {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-perm-cancel-"));
	const proc = AcpProcess.start({
		command: process.execPath,
		args: [FAKE_ACP],
		cwd: home,
		controlTimeoutMs: 10_000,
		env: { ...process.env, FAKE_ACP_EVENT_LOG: "events.log" },
	});
	const readEvents = async (): Promise<Array<Record<string, unknown>>> => {
		const raw = await readFile(path.join(home, "events.log"), "utf8").catch(() => "");
		return raw.trim() ? raw.trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
	};
	try {
		await proc.initialize();
		const session = await proc.newSession({ cwd: home });
		const sid = session.sessionId;
		assert.equal(typeof sid, "string");
		if (typeof sid !== "string") return;
		const updates: AcpUpdate[] = [];
		proc.listen(sid, (update) => updates.push(update));

		// Both frames are written in order: the prompt registers the fake's cancel handler, then cancel triggers
		// a permission request while the cancellation is still in flight on this session.
		const first = proc.prompt(sid, [{ type: "text", text: "[SCENARIO:PERMISSION_CANCEL_RACE]" }]);
		proc.cancel(sid);
		const firstResult = await withDeadline(first, 10_000, "cancelled permission turn");
		assert.equal(firstResult.stopReason, "cancelled");

		const events = await readEvents();
		assert.ok(events.some((event) => event.event === "permission_cancel_race"));
		assert.ok(
			events.some((event) => event.event === "permission_withheld" && event.phase === "cancelled"),
			"the pending permission request during cancel received no reply",
		);
		assert.equal(
			events.some((event) => event.event === "permission_reply" && event.phase === "cancelled"),
			false,
			"no reply was sent while session/cancel was in flight",
		);
		const denied = updates.filter((update) => update.sessionUpdate === PERMISSION_DENIED_UPDATE);
		assert.equal(denied.length, 1);
		assert.equal(denied[0]?.cancelled, true, "the denied update is marked cancelled");
		assert.deepEqual(denied[0]?.toolCall, { toolCallId: "call_cancel_race", name: "read_file", title: "race permission" });

		// A new prompt clears the in-flight cancel: its permission request gets the usual reject option.
		const second = await withDeadline(
			proc.prompt(sid, [{ type: "text", text: "[SCENARIO:PERMISSION_NORMAL_REPLY]" }]),
			10_000,
			"normal permission turn",
		);
		assert.equal(second.stopReason, "end_turn");
		const after = await readEvents();
		const normalReply = after.find((event) => event.event === "permission_reply" && event.phase === "normal");
		assert.deepEqual(
			normalReply?.result,
			{ outcome: { outcome: "selected", optionId: "deny_normal" } },
			"an active turn is rejected with the reject option, never approved",
		);
		const activeDenied = updates.filter((update) => update.sessionUpdate === PERMISSION_DENIED_UPDATE);
		assert.equal(activeDenied.length, 2);
		assert.equal(
			Object.prototype.hasOwnProperty.call(activeDenied[1], "cancelled"),
			false,
			"an active turn's denial is not marked cancelled",
		);
	} finally {
		await proc.dispose();
		await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test("ACP permission race: a late permission request after the cancelled prompt settles is rejected normally", async () => {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-perm-late-"));
	const proc = AcpProcess.start({
		command: process.execPath,
		args: [FAKE_ACP],
		cwd: home,
		controlTimeoutMs: 10_000,
		env: { ...process.env, FAKE_ACP_EVENT_LOG: "events.log" },
	});
	const readEvents = async (): Promise<Array<Record<string, unknown>>> => {
		const raw = await readFile(path.join(home, "events.log"), "utf8").catch(() => "");
		return raw.trim() ? raw.trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
	};
	const waitForEvent = async (predicate: (event: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			const found = (await readEvents()).find(predicate);
			if (found) return found;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		throw new Error(`event did not arrive within 30000ms; saw ${JSON.stringify(await readEvents())}`);
	};
	try {
		await proc.initialize();
		const session = await proc.newSession({ cwd: home });
		const sid = session.sessionId;
		assert.equal(typeof sid, "string");
		if (typeof sid !== "string") return;
		const updates: AcpUpdate[] = [];
		proc.listen(sid, (update) => updates.push(update));

		const first = proc.prompt(sid, [{ type: "text", text: "[SCENARIO:PERMISSION_CANCEL_SETTLED]" }]);
		proc.cancel(sid);
		const firstResult = await withDeadline(first, 10_000, "cancelled settled prompt");
		assert.equal(firstResult.stopReason, "cancelled");
		// Synchronize after prompt() settles without starting a new prompt, so this proves prompt() itself cleared #cancelling.
		await withDeadline(proc.setConfigOption(sid, "trigger_late_permission", "1"), 10_000, "trigger late permission");

		const late = await waitForEvent(
			(event) => event.event === "permission_reply" && event.phase === "after_cancel_settled",
		);
		assert.deepEqual(
			late.result,
			{ outcome: { outcome: "selected", optionId: "deny_late" } },
			"a permission request arriving after the cancelled prompt settled gets the normal reject response",
		);
		const denied = updates.filter(
			(update) =>
				update.sessionUpdate === PERMISSION_DENIED_UPDATE &&
				(update.toolCall as { toolCallId?: string } | undefined)?.toolCallId === "call_late_permission",
		);
		assert.equal(denied.length, 1);
		assert.equal(
			Object.prototype.hasOwnProperty.call(denied[0], "cancelled"),
			false,
			"a late permission denial is not marked cancelled",
		);
	} finally {
		await proc.dispose();
		await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test("ACP blocked orchestration: a permission-free agy tool is cancelled at once, poisons reuse and fails the turn", async () => {
	await withRuntime(
		async (runtime, home) => {
			const events = await withDeadline(
				collectEvents(
					makeStreamAgy(runtime)(
						MODEL,
						ctx([{ role: "user", content: "[SCENARIO:BLOCKED_ORCHESTRATION_DEFINE]", timestamp: Date.now() }]),
						{ sessionId: "sess-blocked-define" },
					),
				),
				10_000,
				"blocked orchestration turn",
			);
			const error = events.find((event) => event.type === "error");
			assert.ok(error && error.type === "error", "the turn must fail instead of silently succeeding");
			assert.match(error.error.errorMessage ?? "", /define_subagent/);
			assert.match(error.error.errorMessage ?? "", /Pi tool-call block|Pi tools|Agent/);
			assert.equal(events.some((event) => event.type === "done"), false);
			assert.equal(runtime.pool.status().idle, 0, "the poisoned session is not pooled");
			assert.equal(runtime.pool.status().busy, 0);
			const log = await eventLogEntries(home);
			assert.ok(log.some((entry) => entry.event === "session/cancel"), "session/cancel was sent");
			assert.ok(log.some((entry) => entry.event === "blocked_scenario_cancelled"), "the blocked turn was cancelled before it ran");
			assert.equal(log.some((entry) => entry.event === "blocked_scenario_ran"), false, "agy never kept running the blocked tool");
		},
		{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_EVENT_LOG: "events.log" } } },
	);
});

test("ACP blocked orchestration: a valid Pi call in the same reply still reaches Pi, but the session is discarded", async () => {
	await withRuntime(
		async (runtime, home) => {
			const events = await withDeadline(
				collectEvents(
					makeStreamAgy(runtime)(
						MODEL,
						ctx([{ role: "user", content: "[SCENARIO:BLOCKED_ORCHESTRATION_SWARM_AFTER_CALL]", timestamp: Date.now() }]),
						{ sessionId: "sess-blocked-swarm" },
					),
				),
				10_000,
				"blocked orchestration after a valid call",
			);
			const done = events.find((event) => event.type === "done");
			assert.ok(done && done.type === "done");
			assert.equal(done.reason, "toolUse");
			assert.match(visibleText(done.message), /Reading first\./);
			const calls = done.message.content.filter((block) => block.type === "toolCall");
			assert.equal(calls.length, 1);
			assert.equal(calls[0]!.name, "read");
			assert.deepEqual(calls[0]!.arguments, { path: "a.md" });
			assert.equal(runtime.pool.status().idle, 0, "the session is never reused after blocked orchestration");
			assert.equal(runtime.pool.status().busy, 0);
			const log = await eventLogEntries(home);
			assert.ok(log.some((entry) => entry.event === "blocked_scenario_cancelled"));
			assert.equal(log.some((entry) => entry.event === "blocked_scenario_ran"), false);
		},
		{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_EVENT_LOG: "events.log" } } },
	);
});

test("ACP blocked orchestration: a tool explicitly advertised by Pi is not blocked", async () => {
	await withRuntime(
		async (runtime, home) => {
			const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
			const system = { role: "system", content: "Work.", toolsAdded: [tool("read"), tool("swarm")], timestamp: 1 } as unknown as Message;
			const events = await withDeadline(
				collectEvents(
					makeStreamAgy(runtime)(
						MODEL,
						ctx([
							system,
							{ role: "user", content: "[SCENARIO:BLOCKED_ORCHESTRATION_ADVERTISED]", timestamp: Date.now() },
						]),
						{ sessionId: "sess-blocked-advertised" },
					),
				),
				10_000,
				"advertised orchestration tool",
			);
			const done = events.find((event) => event.type === "done");
			assert.ok(done && done.type === "done");
			assert.equal(done.reason, "toolUse");
			const call = done.message.content.find((block) => block.type === "toolCall");
			assert.ok(call && call.type === "toolCall");
			assert.equal(call.name, "swarm");
			assert.deepEqual(call.arguments, { Prompt: "run" });
			const log = await eventLogEntries(home);
			assert.equal(log.some((entry) => entry.event === "blocked_scenario_ran"), false);
		},
		{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_EVENT_LOG: "events.log" } } },
	);
});

test("ACP parallel tools: native calls of one reply all reach Pi once, and the refused turn ends by itself", async () => {
	const turn = async (runtime: AgyRuntime, mode: string) => {
		const message = { role: "user" as const, content: `[SCENARIO:NATIVE_BATCH_${mode}]`, timestamp: Date.now() };
		const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
		const system = { role: "system", content: "Work.", toolsAdded: [tool("read"), tool("Agent")], timestamp: 1 } as unknown as Message;
		const done = (await collectEvents(makeStreamAgy(runtime)(MODEL, ctx([system, message]), { sessionId: `sess-native-${mode}` }))).find((event) => event.type === "done");
		assert.ok(done && done.type === "done", mode);
		assert.equal(done.reason, "toolUse", mode);
		return done.message;
	};
	await withRuntime(async (runtime) => {
		const message = await turn(runtime, "READS");
		assert.deepEqual(
			message.content.map((block) => (block.type === "toolCall" ? [block.id, block.name, block.arguments] : block)),
			[1, 2, 3].map((n) => [`call_batch_${n}`, "read", { path: `file${n}.md` }]),
		);
		assert.equal(message.rawStopReason, "end_turn", "so agy caches the session from its first tool turn");
	});
	await withRuntime(async (runtime) => {
		const message = await turn(runtime, "THEN_TALK");
		assert.equal(message.content.length, 3, "nothing after the calls is kept");
		assert.equal(message.rawStopReason, "cancelled");
	});
	await withRuntime(async (runtime) => {
		await runtime.pool.discover(false);
		const started = Date.now();
		const message = await turn(runtime, "SUBAGENT");
		assert.deepEqual(message.content.map((block) => (block.type === "toolCall" ? block.name : block.type)), ["Agent"]);
		assert.equal(message.rawStopReason, "cancelled", "agy runs this one without asking, so it is stopped at once");
		assert.ok(Date.now() - started < 10_000, "far below the 20 s a first turn could wait here");
	}, {}, { PI_AGY_SETTLE_MS: "20000" });
});

test("ACP parallel tools: every call of one reply reaches Pi, and their results continue the same session", async () => {
	for (const mode of ["BATCH", "CHUNKED"]) {
		await withRuntime(
			async (runtime, home) => {
				const { user, events, message, calls } = await parallelTurn(runtime, mode);
				assert.deepEqual(calls.map((call) => call.arguments), [{ path: "a.md" }, { path: "b.md" }], mode);
				assert.equal(new Set(calls.map((call) => call.id)).size, 2, mode);
				assert.equal(events.filter((event) => event.type === "toolcall_end").length, 2, mode);
				assert.deepEqual(message.content.map((block) => block.type), ["text", "toolCall", "toolCall"], mode);
				assert.equal(runtime.pool.status().idle, 1, mode);

				const results = calls.map((call, index) => ({
					role: "toolResult" as const,
					toolCallId: call.id,
					toolName: "read",
					content: [{ type: "text" as const, text: `TOOL_RESULT_MARKER: file ${index}` }],
					isError: false,
					timestamp: Date.now(),
				}));
				await collectEvents(makeStreamAgy(runtime)(MODEL, ctx([user, message, ...results] as Message[]), { sessionId: `sess-parallel-${mode}` }));
				const entries = await promptLogEntries(home);
				assert.equal(entries.length, 2, "one prompt carries both results");
				assert.equal(new Set(entries.map((entry) => entry.sid)).size, 1, "the session is continued, not replayed");
				const wire = JSON.stringify(entries.at(-1));
				for (const [index, call] of calls.entries()) assert.ok(wire.includes(call.id) && wire.includes(`file ${index}`), mode);
				assert.ok(!wire.includes("SCENARIO:PARALLEL"), "history is not sent again");
			},
			{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, FAKE_ACP_PROMPT_LOG: "prompts.log" } } },
			{ PI_AGY_PARALLEL_MS: "800", PI_AGY_SETTLE_MS: "800" },
		);
	}
});

test("ACP parallel tools: prose after a call ends the reply, and a cut or malformed call keeps the valid one", async () => {
	await withRuntime(async (runtime) => {
		const prose = await parallelTurn(runtime, "PROSE");
		assert.deepEqual(prose.calls.map((call) => call.arguments), [{ path: "a.md" }]);
		assert.doesNotMatch(JSON.stringify(prose.message.content), /says hello/);
		for (const mode of ["CUT", "BAD"]) {
			const { calls } = await parallelTurn(runtime, mode);
			assert.deepEqual(calls[0]!.arguments, { path: "a.md" }, mode);
			assert.equal((calls[0] as { argumentsError?: string }).argumentsError, undefined, mode);
			assert.equal(calls.length, 2, mode);
			assert.ok((calls[1] as { argumentsError?: string }).argumentsError, mode);
		}
	});
});

test("ACP parallel tools: a turn agy leaves open after its calls is cancelled after the window", async () => {
	await withRuntime(
		async (runtime) => {
			await runtime.pool.discover(false);
			const started = Date.now();
			const { calls, message } = await parallelTurn(runtime, "HANGS");
			assert.equal(calls.length, 2);
			assert.equal(message.rawStopReason, "cancelled");
			assert.ok(Date.now() - started < 15_000);
		},
		{},
		{ PI_AGY_PARALLEL_MS: "80", PI_AGY_SETTLE_MS: "80" },
	);
});

test("ACP compaction: a continued session agy summarized is replayed from Pi's transcript, a fresh one is kept", async (t) => {
	if (!hasConversationStore()) return t.skip("node:sqlite is unavailable, so agy's conversation store cannot be read");
	await withRuntime(async (runtime, home) => {
		const messages: Message[] = [];
		const send = async (text: string) => {
			messages.push({ role: "user", content: text, timestamp: Date.now() });
			const done = (await collectEvents(makeStreamAgy(runtime)(MODEL, ctx([...messages]), { sessionId: "sess-compact" }))).find((event) => event.type === "done");
			assert.ok(done && done.type === "done");
			messages.push(done.message);
			return (await promptLogEntries(home)).at(-1)!;
		};
		const first = await send("CODENAME=quince");
		const second = await send("[SCENARIO:COMPACTED] go on");
		assert.equal(second.sid, first.sid);
		const third = await send("[SCENARIO:COMPACTED] again");
		assert.notEqual(third.sid, first.sid, "the summarized session is not continued");
		assert.match(JSON.stringify(third), /CODENAME=quince/, "Pi's own history is sent again");
		const fourth = await send("last question");
		assert.equal(fourth.sid, third.sid, "a session summarized while it was being filled is kept: replaying it again would not help");
	}, fakeWithConversationStore());
});

test("ACP compaction: agy's own threshold is raised by default, and the user's setting wins", async () => {
	const seen = async (env: Record<string, string>, poolEnv: Record<string, string> = {}) => {
		let value: unknown;
		await withRuntime(
			async (runtime, home) => {
				await runtime.pool.discover(false);
				const log = await readFile(path.join(home, "work", "invocations.log"), "utf8");
				value = JSON.parse(log.trim().split("\n")[0]!).autoCompact;
			},
			{ pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, AGY_CLI_AUTO_COMPACT_OVERRIDE: undefined, FAKE_ACP_INVOCATION_LOG: "invocations.log", ...poolEnv } } },
			env,
		);
		return value;
	};
	assert.equal(await seen({}), "95%");
	assert.equal(await seen({ PI_AGY_AUTO_COMPACT: "400K" }), "400K");
	assert.equal(await seen({ PI_AGY_AUTO_COMPACT: "off" }), undefined);
	assert.equal(await seen({}, { AGY_CLI_AUTO_COMPACT_OVERRIDE: "60%" }), "60%");
});
