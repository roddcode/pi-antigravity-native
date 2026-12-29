import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { AccountManager } from "../src/account-manager.ts";
import { AgyRuntime } from "../src/runtime.ts";
import { apiKeyPathsFor, DEFAULT_ACCOUNT } from "../src/accounts.ts";
import agyBridgeExtension, { handle } from "../src/index.ts";
import { describeQuota, runSetup } from "../src/setup.ts";
import type { SetupDeps } from "../src/setup.ts";
import { assertUsable, deriveFeatures, type FeatureReport } from "../src/compat/features.ts";
import { getMatrix } from "../src/compat/matrix.ts";
import { sanitizePath } from "../src/redact.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = path.resolve(HERE, "helpers", "fake-acp.mjs");
const SRC = path.resolve(HERE, "..", "src");
const MISSING_COMMAND = "pi-antigravity-native-missing-agy";
const EXPLICIT_FOUND = `PASS agy found: ${sanitizePath(process.execPath)} (explicit)`;
const TESTED_HANDSHAKE = "PASS handshake and sign-in: agy 1.5.25 (tested)";

async function sourceFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	const files: string[] = [];
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) files.push(...(await sourceFiles(full)));
		else if (entry.isFile()) files.push(full);
	}
	return files;
}

async function withManager(
	run: (manager: AccountManager, home: string) => Promise<void>,
	options: { env?: Record<string, string>; apiKey?: boolean } = {},
): Promise<void> {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-setup-test-"));
	const env = {
		PI_AGY_COMMAND: process.execPath,
		PI_AGY_HOME: home,
		PI_AGY_RESUME: "0",
		...options.env,
	};
	const runtime = new AgyRuntime({
		env,
		pool: { buildArgs: () => [FAKE_ACP], env: { ...process.env, ...env } },
	});
	const manager = new AccountManager({
		host: { registerProvider: () => undefined, unregisterProvider: () => undefined },
		defaultRuntime: runtime,
	});
	manager.registerDefault();
	try {
		if (options.apiKey) {
			await writeFile(apiKeyPathsFor(home, DEFAULT_ACCOUNT).apiKeyFile, "AIzaSyntheticSetupKey0000001\n", "utf8");
		}
		await run(manager, home);
	} finally {
		await manager.dispose();
		await rm(home, { recursive: true, force: true });
	}
}

function featureReport(
	version: string,
	overrides: { protocolVersion?: number; name?: string; versionField?: string } = {},
): FeatureReport {
	return deriveFeatures(
		{
			protocolVersion: overrides.protocolVersion ?? 1,
			agentInfo: { name: overrides.name ?? "Antigravity ACP Server", version: overrides.versionField ?? version },
			agentCapabilities: {
				promptCapabilities: { image: true, embeddedContext: true },
				sessionCapabilities: { close: {}, resume: {}, load: {}, list: {}, fork: {} },
			},
			authMethods: [{ id: "gemini-api-key" }],
		},
		getMatrix(),
	);
}

function compatibilityFailureMessage(report: FeatureReport): string {
	try {
		assertUsable(report);
	} catch (error) {
		return `pi-antigravity-native is unavailable: ${error instanceof Error ? error.message : String(error)}`;
	}
	throw new Error("expected compatibility report to fail");
}

function baseSetupDeps(overrides: Partial<SetupDeps> = {}): SetupDeps {
	return {
		availability: async () => ({ available: true }),
		check: async () => ({ ok: true, message: "default: ok", models: ["gemini-4-neon"] }),
		quota: async () => ({ available: true, text: "Gemini Models 50% left (weekly)" }),
		...overrides,
	};
}

async function runSetupCommand(
	manager: AccountManager,
	setupDeps?: Partial<SetupDeps>,
): Promise<{ text: string; level: string | undefined }> {
	const notices: Array<{ message: string; level?: string }> = [];
	const ctx = {
		mode: "rpc",
		hasUI: false,
		ui: { notify: (message: string, level?: string) => notices.push({ message, level }) },
	} as unknown as ExtensionCommandContext;
	const say = (message: string, level?: string): void => {
		notices.push({ message, level });
	};
	await handle(manager, "setup", ctx, say as Parameters<typeof handle>[3], setupDeps ? { setupDeps } : undefined);
	assert.equal(notices.length, 1, `one setup report:\n${notices.map((notice) => notice.message).join("\n---\n")}`);
	return { text: notices[0]!.message, level: notices[0]!.level };
}

test("copy: no string in src/ names /agy-bridge or UPGRADING.md", async () => {
	const files = await sourceFiles(SRC);
	assert.ok(files.length > 0, "src has source files");
	const hits: string[] = [];
	for (const file of files) {
		const text = await readFile(file, "utf8");
		for (const needle of ["/agy-bridge", "UPGRADING.md"]) {
			if (text.includes(needle)) hits.push(`${path.relative(SRC, file)} names ${needle}`);
		}
	}
	assert.deepEqual(hits, []);
});

test("setup: success names a model, shows quota and points to /model", async () => {
	await withManager(async (manager) => {
		const { text, level } = await runSetupCommand(manager, {
			quota: async () => ({ available: true, text: "agy · gemini 42% · 88% week" }),
		});
		assert.equal(level, "info");
		assert.equal(
			text,
			[
				"pi-antigravity-native setup (default account)",
				EXPLICIT_FOUND,
				TESTED_HANDSHAKE,
				"PASS models discovered: 2 (gemini-4-neon, claude-opus-5-5)",
				"PASS quota: agy · gemini 42% · 88% week",
				"Setup complete. Choose a model with /model (for example agy/gemini-4-neon).",
			].join("\n"),
		);
	});
});

test("setup: missing agy stops at step 1 with the install action", async () => {
	await withManager(
		async (manager) => {
			const { text, level } = await runSetupCommand(manager);
			assert.equal(level, "error");
			assert.equal(
				text,
				[
					"pi-antigravity-native setup (default account)",
					`FAIL agy found: agy was not found (command "${MISSING_COMMAND}"); install the Antigravity CLI or set PI_AGY_COMMAND`,
					"Next: install the official Antigravity CLI (https://antigravity.google/docs/getting-started/?tab=cli), then run /agy-native setup again.",
					"  Windows: install agy.exe (default %LOCALAPPDATA%\\agy\\bin\\agy.exe, or %USERPROFILE%\\AppData\\Local\\agy\\bin\\agy.exe), or set PI_AGY_COMMAND / AGY_BIN.",
					"  macOS: install agy at /opt/homebrew/bin/agy, /usr/local/bin/agy or ~/.local/bin/agy, or set PI_AGY_COMMAND / AGY_BIN.",
					"  Linux: install agy at ~/.local/bin/agy, /usr/local/bin/agy or /usr/bin/agy, or set PI_AGY_COMMAND / AGY_BIN.",
				].join("\n"),
			);
		},
		{ env: { PI_AGY_COMMAND: MISSING_COMMAND } },
	);
});

test("setup: signed out stops at sign-in failure with the agy sign-in action", async () => {
	await withManager(
		async (manager) => {
			const { text, level } = await runSetupCommand(manager);
			assert.equal(level, "error");
			assert.equal(
				text,
				[
					"pi-antigravity-native setup (default account)",
					EXPLICIT_FOUND,
					"FAIL handshake and sign-in: agy authentication required (not logged in); run `agy` once to sign in. agy authentication required (not logged in)",
					"Next: run `agy` once to sign in, then run /agy-native setup again.",
				].join("\n"),
			);
		},
		{ env: { FAKE_ACP_SIGNED_OUT: "1" } },
	);
});

test("setup: no models stops at step 3 with the doctor action", async () => {
	await withManager(
		async (manager) => {
			const { text, level } = await runSetupCommand(manager);
			assert.equal(level, "error");
			assert.equal(
				text,
				[
					"pi-antigravity-native setup (default account)",
					EXPLICIT_FOUND,
					TESTED_HANDSHAKE,
					"FAIL models discovered: agy reported no models",
					"Next: run /agy-native doctor.",
				].join("\n"),
			);
		},
		{ env: { FAKE_ACP_NO_MODELS: "1" } },
	);
});

test("setup: quota failure and unavailability are informational and never fail setup", async () => {
	await withManager(async (manager) => {
		const failed = await runSetupCommand(manager, {
			quota: async () => {
				throw new Error("agy usage exited with code 1");
			},
		});
		assert.equal(failed.level, "info");
		assert.equal(
			failed.text,
			[
				"pi-antigravity-native setup (default account)",
				EXPLICIT_FOUND,
				TESTED_HANDSHAKE,
				"PASS models discovered: 2 (gemini-4-neon, claude-opus-5-5)",
				"INFO quota unavailable: agy usage exited with code 1",
				"Setup complete. Choose a model with /model (for example agy/gemini-4-neon).",
			].join("\n"),
		);
		const unavailable = await runSetupCommand(manager, {
			quota: async () => ({ available: false, text: "an API-key account has no subscription quota" }),
		});
		assert.equal(unavailable.level, "info");
		assert.equal(
			unavailable.text,
			[
				"pi-antigravity-native setup (default account)",
				EXPLICIT_FOUND,
				TESTED_HANDSHAKE,
				"PASS models discovered: 2 (gemini-4-neon, claude-opus-5-5)",
				"INFO quota unavailable: an API-key account has no subscription quota",
				"Setup complete. Choose a model with /model (for example agy/gemini-4-neon).",
			].join("\n"),
		);
	});
});

test("setup: prints the sanitized resolved agy binary path and source labels", async () => {
	const homePath = path.join(os.homedir(), ".local", "bin", "agy");
	for (const [source, label] of [
		["path", "PATH"],
		["default-location", "default location"],
		["explicit", "explicit"],
	] as const) {
		const report = await runSetup(
			baseSetupDeps({
				inspect: async () => ({ command: "agy", resolvedPath: homePath, source }),
			}),
		);
		assert.equal(report.ok, true, report.text);
		assert.equal(report.text.split("\n")[1], `PASS agy found: ~/.local/bin/agy (${label})`);
		assert.equal(report.text.includes(os.homedir()), false, `home path is redacted:\n${report.text}`);
	}
});

test("setup: PASS handshake shows the detected agy version and untested notes", async () => {
	const tested = await runSetup(baseSetupDeps({ compatibility: () => featureReport("1.6.5") }));
	assert.match(tested.text, /^PASS handshake and sign-in: agy 1\.6\.5 \(tested\)$/m);
	assert.equal(tested.text.includes("INFO agy"), false);

	const older = await runSetup(baseSetupDeps({ compatibility: () => featureReport("1.5.10") }));
	assert.match(older.text, /^PASS handshake and sign-in: agy 1\.5\.10 \(older-untested\)$/m);
	assert.match(
		older.text,
		/^INFO agy 1\.5\.10 is older than the tested matrix \(tested through 1\.6\.5\); run `agy update`, then run \/agy-native setup again\.$/m,
	);

	const newer = await runSetup(baseSetupDeps({ compatibility: () => featureReport("1.7.0") }));
	assert.match(newer.text, /^PASS handshake and sign-in: agy 1\.7\.0 \(newer-untested\)$/m);
	assert.match(newer.text, /^INFO agy 1\.7\.0 is newer than the tested matrix \(tested through 1\.6\.5\)/m);

	const plain = await runSetup(baseSetupDeps());
	assert.match(plain.text, /^PASS handshake and sign-in$/m);
});

test("setup: below-minimum stops with FAIL agy version from report or error", async () => {
	const report = featureReport("1.4.0");
	const message = compatibilityFailureMessage(report);
	const expected = [
		"pi-antigravity-native setup (default account)",
		"PASS agy found",
		"FAIL agy version: agy 1.4.0 is below the minimum supported version 1.5.1. Tested versions go up to 1.6.5.",
		"Next: run `agy update`, then run /agy-native setup again.",
	].join("\n");
	const withReport = await runSetup(
		baseSetupDeps({
			check: async () => ({ ok: false, kind: "compat", message }),
			compatibility: () => report,
		}),
	);
	assert.equal(withReport.ok, false);
	assert.equal(withReport.text, expected);
	const errorOnly = await runSetup(
		baseSetupDeps({
			check: async () => ({ ok: false, kind: "compat", message }),
		}),
	);
	assert.equal(errorOnly.ok, false);
	assert.equal(errorOnly.text, expected);
});

test("setup: known-bad stops with FAIL agy version and tested bounds", async () => {
	const matrix = getMatrix();
	const knownBadMatrix = {
		...matrix,
		agy: { ...matrix.agy, knownBad: [{ version: "1.6.1", reason: "breaks session/new" }] },
	};
	const report = deriveFeatures(
		{
			protocolVersion: 1,
			agentInfo: { name: "Antigravity ACP Server", version: "1.6.1" },
			agentCapabilities: {
				promptCapabilities: { image: true, embeddedContext: true },
				sessionCapabilities: { close: {}, resume: {}, load: {}, list: {}, fork: {} },
			},
			authMethods: [{ id: "gemini-api-key" }],
		},
		knownBadMatrix,
	);
	const result = await runSetup(
		baseSetupDeps({
			check: async () => ({ ok: false, kind: "compat", message: compatibilityFailureMessage(report) }),
			compatibility: () => report,
		}),
	);
	assert.equal(result.ok, false);
	assert.equal(
		result.text,
		[
			"pi-antigravity-native setup (default account)",
			"PASS agy found",
			"FAIL agy version: agy 1.6.1 is on the known-bad list: breaks session/new. Minimum supported version 1.5.1; tested through 1.6.5.",
			"Next: run `agy update`, then run /agy-native setup again.",
		].join("\n"),
	);
});

test("setup: not-agy stops with FAIL agy version and PI_AGY_COMMAND guidance", async () => {
	const report = featureReport("1.0.0", { name: "Mock ACP" });
	const message = compatibilityFailureMessage(report);
	const expected = [
		"pi-antigravity-native setup (default account)",
		"PASS agy found",
		'FAIL agy version: initialize identified the server as "Mock ACP", not Antigravity.',
		"Next: check PI_AGY_COMMAND (or AGY_BIN) points at the official Antigravity CLI `agy`, then run /agy-native setup again.",
	].join("\n");
	const withReport = await runSetup(
		baseSetupDeps({
			check: async () => ({ ok: false, kind: "compat", message }),
			compatibility: () => report,
		}),
	);
	assert.equal(withReport.text, expected);
	const errorOnly = await runSetup(
		baseSetupDeps({
			check: async () => ({ ok: false, kind: "compat", message }),
		}),
	);
	assert.equal(errorOnly.text, expected);
	assert.equal(withReport.text.includes("%LOCALAPPDATA%"), false);
});

test("setup: ACP protocol mismatch stops with FAIL agy version and bridge update guidance", async () => {
	const report = featureReport("1.6.5", { protocolVersion: 2 });
	const result = await runSetup(
		baseSetupDeps({
			check: async () => ({ ok: false, kind: "compat", message: compatibilityFailureMessage(report) }),
			compatibility: () => report,
		}),
	);
	assert.equal(result.ok, false);
	assert.equal(
		result.text,
		[
			"pi-antigravity-native setup (default account)",
			"PASS agy found",
			"FAIL agy version: detected agy 1.6.5: agy speaks ACP protocol 2 but this package implements protocol 1. Minimum supported agy 1.5.1; tested through 1.6.5.",
			"Next: run `agy update` (or update pi-antigravity-native with `pi update --extensions`), then run /agy-native setup again.",
		].join("\n"),
	);
});

test("setup: stays zero-token (a fake agy receives no prompt)", async () => {
	const scratch = await mkdtemp(path.join(os.tmpdir(), "agy-setup-prompts-"));
	const promptLog = path.join(scratch, "prompts.jsonl");
	try {
		let text = "";
		await withManager(
			async (manager) => {
				const result = await runSetupCommand(manager);
				assert.equal(result.level, "info");
				text = result.text;
			},
			{ env: { FAKE_ACP_PROMPT_LOG: promptLog } },
		);
		assert.match(text, /PASS models discovered/);
		let logged = "";
		try {
			logged = await readFile(promptLog, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		assert.equal(logged, "");
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
});

test("setup: appears in completions and help", async () => {
	const home = await mkdtemp(path.join(os.tmpdir(), "agy-setup-extension-"));
	const saved = new Map<string, string | undefined>();
	for (const name of ["PI_AGY_HOME", "PI_AGY_COMMAND", "PI_AGY_RESUME", "PI_AGY_ACCOUNTS"]) {
		saved.set(name, process.env[name]);
	}
	process.env.PI_AGY_HOME = home;
	process.env.PI_AGY_COMMAND = MISSING_COMMAND;
	process.env.PI_AGY_RESUME = "0";
	delete process.env.PI_AGY_ACCOUNTS;
	const commands = new Map<
		string,
		{
			getArgumentCompletions?: (prefix: string) => Array<{ value?: string }> | null;
			handler: (args: string, ctx: unknown) => Promise<void>;
		}
	>();
	const pi = {
		events: { emit: () => undefined },
		on: () => () => undefined,
		registerCommand: (
			name: string,
			options: {
				getArgumentCompletions?: (prefix: string) => Array<{ value?: string }> | null;
				handler: (args: string, ctx: unknown) => Promise<void>;
			},
		) => {
			commands.set(name, options);
		},
		registerProvider: () => undefined,
		unregisterProvider: () => undefined,
	} as unknown as ExtensionAPI;
	try {
		await agyBridgeExtension(pi);
		const command = commands.get("agy-native");
		assert.ok(command, "/agy-native is registered");
		const completions = command.getArgumentCompletions?.("set") ?? [];
		assert.ok(
			completions.some((item) => item.value === "setup"),
			`setup is a completion:\n${JSON.stringify(completions)}`,
		);
		const notices: string[] = [];
		const ctx = {
			mode: "rpc",
			hasUI: false,
			ui: { notify: (message: string) => notices.push(message) },
		} as unknown as ExtensionCommandContext;
		await command.handler("help", ctx);
		assert.equal(notices.length, 1, "one help report");
		assert.match(notices[0]!, /\bsetup\b/);
		assert.match(notices[0]!, /Guided first run/);
	} finally {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		await rm(home, { recursive: true, force: true });
	}
});

test("setup: quota line names each group and window, and skips disabled windows", () => {
	const bucket = (window: string, remainingFraction: number, disabled = false) => ({ name: window, window, remainingFraction, disabled });
	assert.equal(
		describeQuota({
			source: "reported",
			fetchedAt: 0,
			groups: [
				{ name: "Gemini Models", buckets: [bucket("5h", 0.479), bucket("weekly", 0.43)] },
				{ name: "Claude and GPT models", buckets: [bucket("weekly", 1), bucket("5h", 1, true)] },
			],
		}),
		"Gemini Models 47% left (5h), 43% left (weekly); Claude and GPT models 100% left (weekly)",
	);
});

test("doctor: the command reports the host mode it runs in", async () => {
	await withManager(async (manager) => {
		const notices: string[] = [];
		const ctx = { mode: "rpc", hasUI: false, ui: {} } as unknown as ExtensionCommandContext;
		await handle(manager, "doctor", ctx, (message) => void notices.push(message));
		assert.match(notices.join("\n"), /^host: .*\(RPC\)/m);
	});
});
