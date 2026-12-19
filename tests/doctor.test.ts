import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgyRuntime, type RuntimeOptions } from "../src/runtime.ts";
import { buildDoctor, sanitizeText } from "../src/doctor.ts";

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

test("doctor: the handshake failure it prints is sanitized, like every other path in the report", async () => {
	await withRuntime(async (runtime) => {
		const report = await buildDoctor(runtime, { force: true });
		assert.equal(report.ok, false);
		const text = report.lines.join("\n");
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
	const runtime = {
		config: { command: "agy" },
		stateDir: path.join(os.homedir(), ".pi", "agent", "pi-agy-bridge"),
		account: undefined,
		identity: undefined,
		authMode: "google",
		observedWindows: new Map<string, number>(),
		report: undefined,
		pool: {
			discover: async () => ({ configOptions: [], models: { availableModels: [] } }),
			status: () => ({ alive: false, pid: undefined, idle: 0, busy: 0, stderrTail: leaked }),
		},
	} as unknown as AgyRuntime;
	const lines = (await buildDoctor(runtime)).lines;
	const text = lines.join("\n");
	assert.equal(text.includes(leaked), false, `the tail is redacted:\n${text}`);
	assert.match(text.replace(/\\/g, "/"), /agy stderr \(tail\): ~\/\.gemini\/log\/agy\.log: failed to read token/);
	assert.ok(lines.includes("models (reported by agy): 0"), `no-discovery reports zero models:\n${text}`);
	assert.equal(lines.some((line) => /^\s+agy\//.test(line)), false, `no static model lines:\n${text}`);
});

test("doctor: the one-line summary stays first and the verdict stays last", async () => {
	await withRuntime(async (runtime) => {
		const lines = (await buildDoctor(runtime, { force: true })).lines;
		assert.equal(lines[0], "pi-antigravity-native doctor");
		assert.match(lines.at(-1)!, /^result: /);
	});
});
