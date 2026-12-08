import test from "node:test";
import assert from "node:assert/strict";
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
import { AgyRuntime, type RuntimeOptions } from "../src/runtime.ts";
import { makeStreamAgy } from "../src/stream.ts";
import { createAgyProvider } from "../src/provider.ts";
import { setCachedQuota, parseQuotaJson } from "../src/quota.ts";
import { STATIC_MODELS } from "../src/model-catalog.ts";
import type { AccountRecord } from "../src/accounts.ts";
import { buildDoctor } from "../src/doctor.ts";

const FAKE_ACP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers", "fake-acp.mjs");
const MODEL = STATIC_MODELS[0]!;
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
		setTimeout(() => ac.abort(), 80);
		const events = await collectEvents(stream);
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
		{ PI_AGY_CANCEL_GRACE_MS: "500" },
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
