import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgyRuntime, type RuntimeOptions } from "../src/runtime.ts";
import { buildDoctor, sanitizeText } from "../src/doctor.ts";

const FAKE_ACP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers", "fake-acp.mjs");

// The doctor report is the artifact users paste into a bug report, so these tests pin two rules the report has to keep:
// it names the sign-in method that is actually in effect, and no free-text line it prints may leak the user's home.
// Every handshake here fails on purpose: a `PI_AGY_COMMAND` that does not exist is the cheapest deterministic failure,
// and its message carries the absolute path exactly like a real misconfiguration does. No agy process is started.
const MISSING_COMMAND = path.join(os.homedir(), "pi-antigravity-native-missing-agy", "agy.exe");

async function withRuntime(fn: (runtime: AgyRuntime, home: string) => Promise<void>, options: RuntimeOptions = {}): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-doctor-test-"));
	const runtime = new AgyRuntime({
		...options,
		env: { PI_AGY_COMMAND: MISSING_COMMAND, PI_AGY_HOME: home, PI_AGY_RESUME: "0", ...options.env },
	});
	try {
		await fn(runtime, home);
	} finally {
		await runtime.dispose();
		await rm(home, { recursive: true, force: true });
	}
}

const linesMatching = (lines: string[], prefix: string): string[] => lines.filter((line) => line.startsWith(prefix));

/** A runtime stub whose handshake succeeds without starting agy, so report content can be tested in isolation. */
function stubRuntime(
	status: Partial<{ alive: boolean; pid: number | undefined; idle: number; busy: number; stderrTail: string; lastError: string | undefined }> = {},
	inspectCommand?: () => Promise<{
		command: string;
		resolvedPath: string | undefined;
		source: "explicit" | "path" | "default-location" | "missing";
	}>,
): AgyRuntime {
	return {
		config: { command: "agy" },
		stateDir: path.join(os.homedir(), ".pi", "agent", "pi-agy-bridge"),
		account: undefined,
		identity: undefined,
		authMode: "google",
		observedWindows: new Map<string, number>(),
		report: undefined,
		...(inspectCommand ? { inspectCommand } : {}),
		pool: {
			discover: async () => ({ configOptions: [], models: { availableModels: [] } }),
			status: () => ({ alive: false, pid: undefined, idle: 0, busy: 0, stderrTail: "", ...status }),
		},
	} as unknown as AgyRuntime;
}

test("sanitizeText: replaces every home-prefixed path in free text, in either separator style", () => {
	const home = "C:\\Users\\Alice";
	// Two paths on one line, one of them inside a sentence: a prefix-only redaction would catch neither. Each path keeps
	// its own separator style; only the home prefix is replaced.
	assert.equal(
		sanitizeText("spawn C:\\Users\\Alice\\bin\\agy.exe ENOENT; config C:/Users/Alice/.gemini/state", home),
		"spawn ~\\bin\\agy.exe ENOENT; config ~/.gemini/state",
	);
	// Boundaries decide: a sibling whose name starts with the home is not the home.
	assert.equal(sanitizeText("C:/Users/Alice2/state", home), "C:/Users/Alice2/state");
	assert.equal(sanitizeText("C:/Users/Alice", home), "~");
});

test("doctor: names the sign-in method in effect instead of leaving it to be inferred", async () => {
	await withRuntime(async (runtime) => {
		const report = await buildDoctor(runtime, { force: true });
		const signIn = linesMatching(report.lines, "sign-in: ");
		assert.equal(signIn.length, 1, `exactly one sign-in line:\n${report.lines.join("\n")}`);
		assert.equal(signIn[0], "sign-in: google (subscription quota reportable)");
	});
});

test("doctor: an API-key runtime reports its own sign-in method, not the subscription one", async () => {
	await withRuntime(
		async (runtime) => {
			const report = await buildDoctor(runtime, { force: true });
			assert.equal(runtime.authMode, "api-key");
			const signIn = linesMatching(report.lines, "sign-in: ");
			assert.equal(signIn.length, 1, `exactly one sign-in line:\n${report.lines.join("\n")}`);
			assert.equal(signIn[0], "sign-in: api-key (gemini-api-key; no subscription quota)");
		},
		{ defaultAuth: "api-key" },
	);
});

test("doctor: shows the sanitized resolved agy binary and its source", async () => {
	const resolved = path.join(os.homedir(), ".local", "bin", "agy");
	const runtime = stubRuntime({}, async () => ({ command: "agy", resolvedPath: resolved, source: "default-location" }));
	const report = await buildDoctor(runtime);
	const line = linesMatching(report.lines, "binary: ");
	assert.equal(line.length, 1, `one resolved binary line:\n${report.lines.join("\n")}`);
	assert.equal(line[0], "binary: ~/.local/bin/agy (default location)");
	assert.equal(report.lines.join("\n").includes(os.homedir()), false, `home path is redacted:\n${report.lines.join("\n")}`);
});

test("doctor: reports a missing resolved binary cleanly", async () => {
	const runtime = stubRuntime({}, async () => ({ command: "agy", resolvedPath: undefined, source: "missing" }));
	const report = await buildDoctor(runtime);
	assert.ok(report.lines.includes("binary: not found"), `missing binary is stated:\n${report.lines.join("\n")}`);
});

test("doctor: the handshake failure it prints is sanitized, like every other path in the report", async () => {
	await withRuntime(async (runtime) => {
		const report = await buildDoctor(runtime, { force: true });
		assert.equal(report.ok, false);
		const text = report.lines.join("\n");
		assert.ok(report.lines.includes("binary: not found"), `a missing executable is named:\n${text}`);
		const failed = linesMatching(report.lines, "login/handshake: FAILED");
		assert.equal(failed.length, 1, `one failure line:\n${text}`);
		// The real failure names the missing executable by absolute path: the same fact, redacted to `~`.
		const normalised = failed[0]!.replace(/\\/g, "/");
		assert.match(normalised, /^login\/handshake: FAILED — .*spawn ~\/pi-antigravity-native-missing-agy\/agy\.exe ENOENT/);
		assert.equal(text.toLowerCase().includes(os.homedir().toLowerCase()), false, `no raw home path:\n${text}`);
		assert.equal(text.replace(/\\/g, "/").toLowerCase().includes(os.homedir().replace(/\\/g, "/").toLowerCase()), false);
	});
});

test("doctor: agy's stderr tail is sanitized too", async () => {
	// A stub runtime: the tail only exists on a live process, and what this test pins is how the doctor renders it.
	const leaked = `${path.join(os.homedir(), ".gemini", "log", "agy.log")}: failed to read token`;
	const runtime = stubRuntime({ stderrTail: leaked });
	const lines = (await buildDoctor(runtime)).lines;
	const text = lines.join("\n");
	assert.equal(text.includes(leaked), false, `the tail is redacted:\n${text}`);
	assert.match(text.replace(/\\/g, "/"), /agy stderr \(tail\): ~\/\.gemini\/log\/agy\.log: failed to read token/);
	assert.ok(lines.includes("models (reported by agy): 0"), `no-discovery reports zero models:\n${text}`);
	assert.equal(lines.some((line) => /^\s+agy\//.test(line)), false, `no static model lines:\n${text}`);
});

test("doctor: usage-source registration health reports hydrated descriptors, not-hydrated state, and unaddressable none", async () => {
	const runtime = stubRuntime();
	const registered = await buildDoctor(runtime, { usageSourceHealth: { hydrated: true, activeSources: ["agy-work", "agy"] } });
	assert.ok(
		registered.lines.includes("usage-source: registered for agy, agy-work (hydrated)"),
		`registered descriptors are named:\n${registered.lines.join("\n")}`,
	);
	const notHydrated = await buildDoctor(runtime, { usageSourceHealth: { hydrated: false, activeSources: [] } });
	assert.ok(
		notHydrated.lines.includes("usage-source: not hydrated (descriptors deferred until persisted sign-in mode is read)"),
		`not-hydrated state is stated:\n${notHydrated.lines.join("\n")}`,
	);
	const unaddressable = await buildDoctor(runtime, { usageSourceHealth: { hydrated: true, activeSources: [] } });
	assert.ok(
		unaddressable.lines.includes("usage-source: none registered (hydrated; quota unaddressable)"),
		`unaddressable state is stated:\n${unaddressable.lines.join("\n")}`,
	);
	// Backwards-compatible: callers that pass only a runtime keep the previous report shape.
	const omitted = await buildDoctor(runtime);
	assert.equal(omitted.lines.some((line) => line.startsWith("usage-source:")), false, omitted.lines.join("\n"));
	assert.equal(omitted.lines.some((line) => line.startsWith("last ACP error:")), false, omitted.lines.join("\n"));
});

test("doctor: the last ACP error is shown sanitized even when the handshake succeeded", async () => {
	const homePath = path.join(os.homedir(), ".gemini", "log", "agy.log");
	const leaked = `session/close: ${homePath}: Bearer abcdefghijklmnop AIzaSyntheticCredentialValue0000001 https://user:pass@example.com/x?access_token=abcdef123456`;
	const runtime = stubRuntime({ lastError: leaked });
	const report = await buildDoctor(runtime);
	const text = report.lines.join("\n");
	assert.equal(report.ok, true, `handshake succeeded:\n${text}`);
	const line = linesMatching(report.lines, "last ACP error: ");
	assert.equal(line.length, 1, `one last-error line:\n${text}`);
	const normalized = line[0]!.replace(/\\/g, "/");
	assert.match(normalized, /last ACP error: session\/close: ~\/\.gemini\/log\/agy\.log/);
	assert.equal(text.includes(homePath), false, `home path leaked:\n${text}`);
	assert.equal(text.includes("AIzaSyntheticCredentialValue0000001"), false, `token leaked:\n${text}`);
	assert.equal(text.includes("Bearer abcdefghijklmnop"), false, `bearer token leaked:\n${text}`);
	assert.equal(text.includes("access_token=abcdef123456"), false, `query credential leaked:\n${text}`);
	assert.equal(text.includes("user:pass"), false, `URL credential leaked:\n${text}`);
	assert.ok(line[0]!.includes("<redacted>"), `credential shapes are redacted:\n${line[0]}`);
	assert.ok(line[0]!.includes("[redacted]@"), `URL credentials are redacted:\n${line[0]}`);
});

test("doctor: a turn-level ACP error from the real pool reaches the report after a successful handshake", async () => {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-doctor-turn-error-"));
	const runtime = new AgyRuntime({
		env: { PI_AGY_COMMAND: process.execPath, PI_AGY_HOME: home, PI_AGY_RESUME: "0" },
		pool: { buildArgs: () => [FAKE_ACP] },
	});
	try {
		const lease = await runtime.pool.acquire({
			piSessionId: undefined,
			chain: ["seed"],
			latestCount: 1,
			modelId: "gemini-4-neon",
			thoughtLevel: undefined,
			systemAppend: "",
		});
		await assert.rejects(
			lease.process.prompt(lease.acpSessionId, [{ type: "text", text: "[SCENARIO:QUOTA]" }]),
			/RESOURCE_EXHAUSTED/,
		);
		assert.match(lease.process.lastError ?? "", /session\/prompt: .*RESOURCE_EXHAUSTED/);
		await lease.finish({ reusable: false });
		assert.match(runtime.pool.status().lastError ?? "", /session\/prompt: .*RESOURCE_EXHAUSTED/);
		const report = await buildDoctor(runtime, { force: true });
		assert.equal(report.ok, true, report.lines.join("\n"));
		const line = linesMatching(report.lines, "last ACP error: ");
		assert.equal(line.length, 1, `one last-error line:\n${report.lines.join("\n")}`);
		assert.match(line[0]!, /RESOURCE_EXHAUSTED/);
	} finally {
		await runtime.dispose();
		await rm(home, { recursive: true, force: true });
	}
});

test("doctor: the one-line summary stays first and the verdict stays last", async () => {
	await withRuntime(async (runtime) => {
		const lines = (await buildDoctor(runtime, { force: true })).lines;
		assert.equal(lines[0], "pi-antigravity-native doctor");
		assert.match(lines.at(-1)!, /^result: /);
	});
});
