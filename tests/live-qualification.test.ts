// Live qualification suite: opt-in, real agy, real quota.
//
// Nothing in this file runs unless PI_AGY_QUALIFY=1. Without the gate every case is skipped with a reason that names the
// variable, and the file opens no process, socket or credential: `node --test tests/*.test.ts` keeps passing with nine
// skipped cases.
//
// Run it:
//   POSIX       PI_AGY_QUALIFY=1 node --test tests/live-qualification.test.ts
//   PowerShell  $env:PI_AGY_QUALIFY="1"; node --test tests/live-qualification.test.ts
//
// What it needs:
//   - Node >= 22.19 (package.json engines) and `npm` on PATH for the packed-install case.
//   - A real `agy` on PATH (or AGY_BIN / PI_AGY_COMMAND) at a version listed in compat/matrix.json, signed in with the
//     account under qualification. Never point the fake ACP helper at this file: every case but the packed install talks
//     to that binary.
//   - Roughly a dozen short model turns, so a small but real quota spend. There is no CI job for this file.
//   - Default PI_AGY_* settings. The suite forces only PI_AGY_HOME (a fresh temp dir per case), PI_AGY_RESUME=1,
//     PI_AGY_MAX_SESSIONS=8 and PI_AGY_FOLLOW_DIR=off, so its cases mean what they say.
//
// What the nine cases assert:
//   packed install  `npm pack` plus an install into a scratch prefix: the tarball carries the extension entry, keeps
//                   zero runtime dependencies and ships no tests/ or odd/ path.
//   identity        the handshake reports a usable agy, agy offers the interactive Google sign-in, the default account is
//                   not in API-key mode, and a real turn on its own login returns text and usage.
//   thinking        thought_level=high reaches ACP and agy either streams thinking or bills thought tokens.
//   cancel          an aborted turn ends as `aborted` and agy answers the cancel instead of being killed.
//   after cancel    the next turn on that pi session works, on the same agy process.
//   restart         pool.reset() stops agy, and the next turn answers on a new pid.
//   resume          after this runtime is replaced, the recorded conversation is reattached with session/resume (the
//                   trace says so and does not fall back to replay) and the model still knows the earlier codeword.
//   concurrent      two sessions run at the same time on one process and each answers its own prompt.
//   foreign route   a model route from another provider is rejected before any agy process starts.
//
// Isolation and credentials: each case uses its own PI_AGY_HOME under os.tmpdir(), which is also agy's private
// --gemini-dir. Nothing is written to ~/.pi/agent, ~/.gemini or the repository, and the temp home is removed afterwards.
// The suite never reads a token or any credential file; it observes the ACP handshake and stream events, the pool
// status, the bridge trace, agy's own log lines the bridge already reads, and the tarball on disk.
//
// Not asserted here: the signed-in email of the default account (agy keeps the keyring login and the bridge never reads
// it, so no Node-side surface exposes it) and the Gentle Shell Desktop (GPUI) host, which needs its own live pass. If the
// account is not eligible for Antigravity, agy answers `Eligibility check failed` and the live cases fail with that
// message: that failure is the qualification result, not a bug in this file.

import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Message,
	Model,
	SimpleStreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import { AgyRuntime } from "../src/runtime.ts";
import { buildDoctor } from "../src/doctor.ts";
import { describeModels, toPiModels, type AgyModelDescriptor } from "../src/model-catalog.ts";
import { makeStreamAgy } from "../src/stream.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Opt-in gate. Only the exact value 1 enables the suite; absent, 0 or anything else leaves every case skipped. */
const GATE = "PI_AGY_QUALIFY";
const ENABLED = process.env[GATE]?.trim() === "1";
const SKIP: string | false = ENABLED
	? false
	: `${GATE}=1 is not set: the live qualification suite needs a real, signed-in agy and spends real quota`;
const CASE_TIMEOUT_MS = 300_000;
const TURN_TIMEOUT_MS = 180_000;
const NPM_TIMEOUT_MS = 180_000;
const RESUME_RECORD_MS = 15_000;

/** Register one live case. With the gate off the callback is never invoked, so nothing touches agy or the network. */
function liveTest(name: string, fn: () => Promise<void>): void {
	test(name, { skip: SKIP, timeout: CASE_TIMEOUT_MS }, fn);
}

interface LiveRuntime {
	runtime: AgyRuntime;
	/** The bridge's own trace, the only place the resume decision and the started pid are stated. */
	log: string[];
}

/** A runtime over a fresh temp home. The ambient environment is kept (a real agy on PATH is the point) except for the
 *  settings these cases assert on. */
function liveRuntime(home: string, env: Record<string, string> = {}): LiveRuntime {
	const log: string[] = [];
	const runtime = new AgyRuntime({
		env: {
			...process.env,
			PI_AGY_HOME: home,
			PI_AGY_RESUME: "1",
			PI_AGY_MAX_SESSIONS: "8",
			PI_AGY_FOLLOW_DIR: "off",
			...env,
		},
		log: (line) => log.push(line),
	});
	return { runtime, log };
}

/** Scratch state outside the worktree, removed even when the case fails. */
async function withTempHome(fn: (home: string) => Promise<void>): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-qualify-"));
	try {
		await fn(home);
	} finally {
		await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
}

async function withLive(fn: (live: LiveRuntime) => Promise<void>): Promise<void> {
	await withTempHome(async (home) => {
		const live = liveRuntime(home);
		try {
			await fn(live);
		} finally {
			await live.runtime.dispose();
		}
	});
}

const ctx = (messages: Message[]): TranscriptContext => ({ messages } as unknown as TranscriptContext);
const user = (text: string): Message => ({ role: "user", content: text, timestamp: Date.now() });

/** The first model agy itself reports in `session/new`, so the suite never drives a stale static id. */
async function liveModel(
	runtime: AgyRuntime,
	pick: (descriptor: AgyModelDescriptor) => boolean = () => true,
): Promise<Model<any>> {
	const discovery = await runtime.pool.discover();
	const descriptors = describeModels(discovery).filter(pick);
	assert.ok(
		descriptors.length > 0,
		`agy reported no usable model (session/new config options: ${discovery.configOptions.map((option) => option.id).join(", ") || "none"})`,
	);
	const [model] = toPiModels(descriptors, runtime.observedWindows, runtime.providerIds);
	assert.ok(model);
	return model;
}

async function collectEvents(stream: ReturnType<ReturnType<typeof makeStreamAgy>>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

/** Await one promise with a deadline, so a hung live call fails this case (and disposes agy) instead of stalling the suite. */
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

/** One live request, collected to its terminal event. */
async function turn(
	runtime: AgyRuntime,
	model: Model<any>,
	context: TranscriptContext,
	options: SimpleStreamOptions = {},
): Promise<AssistantMessageEvent[]> {
	const stream = makeStreamAgy(runtime)(model, context, options);
	return withDeadline(collectEvents(stream), TURN_TIMEOUT_MS, "a live agy turn");
}

/** Cancel a live turn as soon as agy streams its first chunk, then return every event up to the terminal one. */
async function abortDuringOutput(
	runtime: AgyRuntime,
	model: Model<any>,
	prompt: string,
	sessionId: string,
): Promise<AssistantMessageEvent[]> {
	const controller = new AbortController();
	const work = (async () => {
		const events: AssistantMessageEvent[] = [];
		const stream = makeStreamAgy(runtime)(model, ctx([user(prompt)]), { sessionId, signal: controller.signal });
		for await (const event of stream) {
			events.push(event);
			if (event.type === "thinking_delta" || event.type === "text_delta") controller.abort();
		}
		return events;
	})();
	return withDeadline(work, TURN_TIMEOUT_MS, "a live agy turn to cancel");
}

function expectDone(events: AssistantMessageEvent[]): AssistantMessage {
	const final = events.at(-1);
	if (final?.type === "done") return final.message;
	if (final?.type === "error") {
		assert.fail(`a live agy turn must succeed; it ended as ${final.reason}: ${final.error.errorMessage ?? "no message"}`);
	}
	assert.fail(`the stream ended without a terminal event (${events.map((event) => event.type).join(", ") || "no events"})`);
}

function expectAborted(events: AssistantMessageEvent[]): AssistantMessage {
	const final = events.at(-1);
	if (final?.type !== "error" || final.reason !== "aborted") {
		assert.fail(
			`an aborted turn must end as aborted; it ended as ${final?.type ?? "nothing"}` +
				`${final?.type === "error" ? `: ${final.reason}` : ""}`,
		);
	}
	return final.error;
}

const textOf = (message: AssistantMessage): string =>
	message.content.map((block) => (block.type === "text" ? block.text : "")).join("");

const thinkingOf = (message: AssistantMessage): string =>
	message.content.map((block) => (block.type === "thinking" ? block.thinking : "")).join("");

/** A context that fails the case as soon as anything reads it. */
function unreadableContext(): TranscriptContext {
	const reject = (what: string): never => {
		throw new Error(`the transcript was read (${what}) before the provider check`);
	};
	return new Proxy({} as TranscriptContext, {
		get: (_target, property) => reject(`property ${String(property)}`),
		has: () => reject("membership"),
	});
}

/** agy writes the record when a clean turn releases its session; it lives beside the private gemini dir. */
async function waitForResumeRecord(home: string, piSessionId: string): Promise<{ acpSessionId: string } | undefined> {
	const file = path.join(home, "gemini.resume.json");
	const deadline = Date.now() + RESUME_RECORD_MS;
	for (;;) {
		const record = await readFile(file, "utf8")
			.then(
				(text) =>
					(JSON.parse(text) as { sessions?: Record<string, { acpSessionId?: string; mode?: string }> }).sessions?.[
						piSessionId
					],
			)
			.catch(() => undefined);
		if (record?.acpSessionId && record.mode === "default-agent") return { acpSessionId: record.acpSessionId };
		if (Date.now() >= deadline) return undefined;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

function exec(
	file: string,
	args: string[],
	cwd: string,
	extra: { windowsVerbatimArguments?: boolean } = {},
): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			file,
			args,
			{ ...extra, cwd, timeout: NPM_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: "utf8" },
			(error, stdout, stderr) => {
				if (error) {
					reject(new Error(`${file} ${args.join(" ")} failed: ${String(stderr).trim() || error.message}`));
					return;
				}
				resolve(String(stdout));
			},
		);
	});
}

/** npm without a POSIX shell: Windows exposes npm as npm.cmd, which Node cannot spawn directly. The command line is
 *  written verbatim so cmd.exe sees exactly the quoted arguments below, whatever Node's own escaping would do. */
async function npm(args: string[], cwd: string): Promise<string> {
	if (process.platform !== "win32") return exec("npm", args, cwd);
	const quote = (value: string): string => (/[\s"&^%|<>]/.test(value) ? `"${value}"` : value);
	const line = ["npm", ...args.map(quote)].join(" ");
	return exec(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], cwd, { windowsVerbatimArguments: true });
}

// ---------------------------------------------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------------------------------------------

liveTest("live qualification: the packed tarball installs cleanly and exposes its extension entry", async () => {
	const local = JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8")) as {
		name: string;
		version: string;
		dependencies?: Record<string, string>;
		pi?: { extensions?: string[] };
	};
	assert.deepEqual(Object.keys(local.dependencies ?? {}), [], "the packed extension must keep zero runtime dependencies");
	assert.ok((local.pi?.extensions ?? []).length > 0, "package.json must declare the pi extension entry");

	await withTempHome(async (home) => {
		const tarballs = path.join(home, "tarballs");
		const prefix = path.join(home, "prefix");
		await mkdir(tarballs, { recursive: true });

		const packed = JSON.parse(
			await npm(["pack", "--json", "--pack-destination", tarballs], REPO_ROOT),
		) as Array<{ filename?: string; version?: string; files?: Array<{ path?: string }> }>;
		assert.equal(packed.length, 1, "npm pack must report exactly one tarball");
		const entry = packed[0];
		assert.ok(entry?.filename, "npm pack must name the tarball");
		assert.equal(entry.version, local.version, "the tarball must carry the package version");

		const entries = new Set((entry.files ?? []).map((file) => file.path ?? ""));
		assert.equal(entries.has(""), false, "npm pack must list the packed paths");
		for (const required of ["package.json", "src/index.ts", "README.md", "ARCHITECTURE.md", "LICENSE"]) {
			assert.ok(entries.has(required), `the tarball must carry ${required}`);
		}
		for (const packedPath of entries) {
			const leaked = ["tests", "odd"].some((dir) => packedPath === dir || packedPath.startsWith(`${dir}/`));
			assert.equal(leaked, false, `the tarball must not ship ${packedPath}`);
		}

		// --legacy-peer-deps keeps the host-owned peer dependencies out of this install, so it needs no registry.
		await npm(
			[
				"install",
				path.join(tarballs, entry.filename),
				"--prefix",
				prefix,
				"--ignore-scripts",
				"--no-audit",
				"--no-fund",
				"--legacy-peer-deps",
				"--loglevel=error",
			],
			home,
		);

		const installed = path.join(prefix, "node_modules", ...local.name.split("/"));
		const manifest = JSON.parse(await readFile(path.join(installed, "package.json"), "utf8")) as {
			name?: string;
			version?: string;
			dependencies?: Record<string, string>;
			pi?: { extensions?: string[] };
		};
		assert.equal(manifest.name, local.name);
		assert.equal(manifest.version, local.version);
		assert.deepEqual(Object.keys(manifest.dependencies ?? {}), [], "an installed copy must need no runtime dependency");
		assert.deepEqual(manifest.pi?.extensions, local.pi?.extensions, "an installed copy must declare the same extension entries");
		for (const extension of manifest.pi?.extensions ?? []) {
			// Present is what a Pi host needs to load it; importing it here would resolve the host's peer dependencies.
			await access(path.join(installed, extension));
		}
	});
});

liveTest("live qualification: the default account's own agy login serves a real turn", async () => {
	await withLive(async ({ runtime, log }) => {
		await runtime.pool.discover();
		const report = runtime.report;
		assert.ok(report, "the ACP handshake must have completed");
		assert.equal(report.problems.length, 0, report.problems.join("\n"));
		assert.equal(runtime.authMode, "google", "this suite qualifies agy's own Google login, not a stored API key");
		assert.ok(
			report.authMethods.includes("oauth-personal"),
			`agy advertised ${report.authMethods.join(", ") || "no sign-in method"}; the interactive Google sign-in (oauth-personal) is missing`,
		);
		assert.equal(report.features.sessionResume, true, "agy must advertise session/resume for the resume case");

		const doctor = await buildDoctor(runtime);
		assert.equal(doctor.ok, true, doctor.lines.join("\n"));

		const model = await liveModel(runtime);
		const message = expectDone(
			await turn(runtime, model, ctx([user("Reply with the single word READY and nothing else.")]), {
				sessionId: "qualify-identity",
			}),
		);
		assert.equal(message.stopReason, "stop");
		assert.match(textOf(message), /READY/i, "a real turn must return visible text from the signed-in account");
		assert.ok(
			message.usage.input + message.usage.output + message.usage.cacheRead > 0,
			"agy must report usage for a billed turn",
		);
		assert.ok(
			log.some((line) => /agy acp started \(pid \d+\)/.test(line)),
			"the bridge trace must name the agy process that served the turn",
		);
	});
});

liveTest("live qualification: thought_level=high reaches agy and produces thinking", async () => {
	await withLive(async ({ runtime }) => {
		const model = await liveModel(runtime, (descriptor) => descriptor.levels.includes("high"));
		const events = await turn(
			runtime,
			model,
			ctx([user("Think it through before answering: what is 17 * 23? Reply with the number.")]),
			{ sessionId: "qualify-thinking", reasoning: "high" },
		);
		const message = expectDone(events);
		assert.equal(message.providerThinkingLevel, "high", "the requested thinking level must reach the ACP request");
		assert.ok(textOf(message).trim().length > 0, "the turn must return a visible answer");
		const deltas = events.filter((event) => event.type === "thinking_delta").length;
		const reasoning = message.usage.reasoning ?? 0;
		// agy may stream thinking blocks, or bill thought tokens without exposing the text; either is live proof that the
		// level was applied. Neither means this qualification case failed.
		assert.ok(
			deltas > 0 || reasoning > 0 || thinkingOf(message).length > 0,
			`agy streamed no thinking and reported no thought tokens at thought_level=high (deltas ${deltas}, reasoning ${reasoning})`,
		);
	});
});

liveTest("live qualification: an aborted turn is cancelled by agy without killing the process", async () => {
	await withLive(async ({ runtime }) => {
		const model = await liveModel(runtime);
		const events = await abortDuringOutput(
			runtime,
			model,
			"Count from 1 to 200, one number per line, and stop at 200.",
			"qualify-cancel",
		);
		expectAborted(events);
		assert.ok(
			events.some((event) => event.type === "thinking_delta" || event.type === "text_delta"),
			"agy must have started producing output before the abort was sent",
		);
		assert.equal(
			runtime.pool.status().alive,
			true,
			"agy must still be running after answering the cancel; a stopped process means it ignored the cancel",
		);
	});
});

liveTest("live qualification: the next turn on a cancelled session works on the same process", async () => {
	await withLive(async ({ runtime }) => {
		const model = await liveModel(runtime);
		const cancelled = await abortDuringOutput(
			runtime,
			model,
			"Count from 1 to 200, one number per line, and stop at 200.",
			"qualify-after-cancel",
		);
		expectAborted(cancelled);
		const pid = runtime.pool.status().pid;
		assert.equal(typeof pid, "number", "the cancelled turn must have left agy running");
		assert.equal(runtime.pool.status().alive, true, "agy must still be running after answering the cancel");

		const message = expectDone(
			await turn(runtime, model, ctx([user("Reply with the single word RECOVERED and nothing else.")]), {
				sessionId: "qualify-after-cancel",
			}),
		);
		assert.equal(message.stopReason, "stop");
		assert.match(textOf(message), /RECOVERED/i, "the session must answer after the cancel");
		assert.equal(runtime.pool.status().pid, pid, "an answered cancel keeps the same agy process serving the next turn");
	});
});

liveTest("live qualification: a pool restart runs the next turn on a new agy process", async () => {
	await withLive(async ({ runtime }) => {
		const model = await liveModel(runtime);
		const first = expectDone(
			await turn(runtime, model, ctx([user("Reply with the single word FIRST and nothing else.")]), {
				sessionId: "qualify-restart",
				cacheRetention: "none",
			}),
		);
		assert.match(textOf(first), /FIRST/i, "the first turn must answer");
		const firstPid = runtime.pool.status().pid;
		assert.equal(typeof firstPid, "number", "the first turn must have started an agy process");

		await runtime.pool.reset();
		assert.equal(runtime.pool.status().alive, false, "reset must stop the agy process");

		const second = expectDone(
			await turn(runtime, model, ctx([user("Reply with the single word SECOND and nothing else.")]), {
				sessionId: "qualify-restart",
				cacheRetention: "none",
			}),
		);
		assert.match(textOf(second), /SECOND/i, "the turn after a restart must answer");
		const secondPid = runtime.pool.status().pid;
		assert.equal(typeof secondPid, "number", "the turn after a restart must start agy again");
		assert.notEqual(secondPid, firstPid, "the turn after a restart must run on a new agy process");
	});
});

liveTest("live qualification: a persisted conversation is resumed after a pi restart without replay", async () => {
	const PI_SESSION = "qualify-resume";
	const firstPrompt = user("Remember the codeword ORBITAL-9. Reply with the single word STORED and nothing else.");
	await withTempHome(async (home) => {
		const recorded = await (async () => {
			const first = liveRuntime(home);
			try {
				const model = await liveModel(first.runtime);
				const answer = expectDone(
					await turn(first.runtime, model, ctx([firstPrompt]), { sessionId: PI_SESSION }),
				);
				assert.match(textOf(answer), /STORED/i, "the first turn must answer before it can be resumed");
				return { modelId: model.id, answer };
			} finally {
				await first.runtime.dispose();
			}
		})();

		const record = await waitForResumeRecord(home, PI_SESSION);
		assert.ok(
			record,
			"the bridge wrote no resume record for the clean turn (its own <home>/gemini.resume.json has no entry), so the next process could only replay",
		);

		const second = liveRuntime(home);
		try {
			// The record only matches the model it names, so qualify that one rather than whatever sorts first.
			const model = await liveModel(second.runtime, (descriptor) => descriptor.id === recorded.modelId);
			assert.equal(model.id, recorded.modelId);
			const message = expectDone(
				await turn(
					second.runtime,
					model,
					ctx([
						firstPrompt,
						recorded.answer,
						user("Which codeword did I ask you to remember? Reply with the codeword and nothing else."),
					]),
					{ sessionId: PI_SESSION },
				),
			);
			assert.match(textOf(message), /ORBITAL-9/i, "the resumed conversation lost what the earlier turn said");
			assert.ok(
				second.log.some((line) => line.includes(`resume: reattached agy conversation ${record.acpSessionId.slice(0, 8)}`)),
				`the new process must reattach the recorded conversation through session/resume; trace:\n${second.log.join("\n")}`,
			);
			assert.equal(
				second.log.some((line) => /resume: (skipped|failed)/.test(line)),
				false,
				"resume must not fall back to replay for a matching record",
			);
		} finally {
			await second.runtime.dispose();
		}
	});
});

liveTest("live qualification: two concurrent sessions each get their own answer", async () => {
	await withLive(async ({ runtime }) => {
		const model = await liveModel(runtime);
		const busySamples: number[] = [];
		const sampler = setInterval(() => busySamples.push(runtime.pool.status().busy), 50);
		let events: [AssistantMessageEvent[], AssistantMessageEvent[]];
		try {
			events = await Promise.all([
				turn(runtime, model, ctx([user("Reply with exactly AA-111 and nothing else.")]), {
					sessionId: "qualify-concurrent-a",
				}),
				turn(runtime, model, ctx([user("Reply with exactly BB-222 and nothing else.")]), {
					sessionId: "qualify-concurrent-b",
				}),
			]);
		} finally {
			clearInterval(sampler);
		}

		const alpha = textOf(expectDone(events[0]));
		const beta = textOf(expectDone(events[1]));
		assert.match(alpha, /AA-111/, "the first session must answer its own prompt");
		assert.match(beta, /BB-222/, "the second session must answer its own prompt");
		assert.equal(alpha.includes("BB-222"), false, "the first session must not receive the second prompt's answer");
		assert.equal(beta.includes("AA-111"), false, "the second session must not receive the first prompt's answer");
		assert.ok(
			Math.max(0, ...busySamples) >= 2,
			`the two turns never overlapped (max busy ${Math.max(0, ...busySamples)}), so concurrency was not qualified`,
		);
		assert.equal(runtime.pool.status().busy, 0, "both turns must have finished");
		assert.equal(runtime.pool.status().alive, true, "one shared process must have served both sessions");
	});
});

liveTest("live qualification: a foreign provider route never invokes agy", async () => {
	await withLive(async ({ runtime }) => {
		const model = await liveModel(runtime);
		assert.equal(runtime.pool.status().alive, true, "the control handshake must have started agy");
		await runtime.pool.reset();
		assert.equal(runtime.pool.status().alive, false, "the control process must be stopped before the check");

		// The route pi's fallback chain hands over when another provider fails: a model that is not this account's.
		const foreign = { ...model, provider: "anthropic", api: "anthropic-messages" } as Model<any>;
		const events = await turn(runtime, foreign, unreadableContext(), { sessionId: "qualify-foreign" });
		const final = events.at(-1);
		assert.ok(final && final.type === "error", `a foreign route must end in an error, got ${final?.type ?? "nothing"}`);
		assert.equal(final.reason, "error");
		assert.match(
			final.error.errorMessage ?? "",
			/Nothing was sent to agy/,
			"the rejection must say that agy was not invoked",
		);
		assert.equal(runtime.pool.status().alive, false, "a foreign route must not start an agy process");
		assert.equal(runtime.pool.status().busy + runtime.pool.status().idle, 0, "a foreign route must open no ACP session");
		assert.equal(runtime.pool.status().init, undefined, "a foreign route must not handshake with agy");
	});
});
