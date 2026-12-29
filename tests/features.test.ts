import test from "node:test";
import assert from "node:assert/strict";
import { AgyCompatError, assertUsable, deriveFeatures, formatFeatureReport } from "../src/compat/features.ts";
import type { CompatMatrix } from "../src/compat/matrix.ts";

const MATRIX: CompatMatrix = {
	schema: 1,
	agy: { tested: ["1.6.1"], minimum: "1.5.1", knownBad: [] },
	acp: { protocolVersion: 1 },
	sdk: { package: "google-antigravity", tested: ["0.1.24"] },
};

function initialize(capabilities: Record<string, unknown>): unknown {
	return {
		protocolVersion: 1,
		agentInfo: { name: "Antigravity ACP Server", version: "1.6.1" },
		agentCapabilities: capabilities,
		authMethods: [{ id: "gemini-api-key" }],
	};
}

test("deriveFeatures: audio and session/fork come from initialize capabilities in camelCase and snake_case", () => {
	const camel = deriveFeatures(
		initialize({
			promptCapabilities: { image: true, audio: true, embeddedContext: true },
			sessionCapabilities: { close: {}, resume: {}, load: {}, list: {}, fork: {} },
		}),
		MATRIX,
	);
	assert.equal(camel.features.audio, true);
	assert.equal(camel.features.sessionFork, true);
	assert.equal(camel.features.images, true);
	assert.equal(camel.warnings.some((warning) => warning.includes("session/fork")), false);
	assert.equal(camel.warnings.some((warning) => /audio/i.test(warning)), false);
	const report = formatFeatureReport(camel).join("\n");
	assert.match(report, /\baudio=yes\b/);
	assert.match(report, /\bsessionFork=yes\b/);

	const snake = deriveFeatures(
		initialize({
			prompt_capabilities: { image: true, audio: true },
			session_capabilities: { fork: true, resume: {}, close: {} },
		}),
		MATRIX,
	);
	assert.equal(snake.features.audio, true);
	assert.equal(snake.features.sessionFork, true);
});

function compatibilityError(report: ReturnType<typeof deriveFeatures>): AgyCompatError {
	try {
		assertUsable(report);
	} catch (error) {
		if (error instanceof AgyCompatError) return error;
		throw error;
	}
	assert.fail("expected assertUsable to throw");
}

test("assertUsable: user-facing actions use setup and agy update instead of developer-only probes", () => {
	const init = (version: string): unknown => ({
		protocolVersion: 1,
		agentInfo: { name: "Antigravity ACP Server", version },
		agentCapabilities: {},
		authMethods: [{ id: "gemini-api-key" }],
	});
	const below = compatibilityError(deriveFeatures(init("1.4.0"), MATRIX));
	assert.equal(below.code, "below-minimum");
	assert.match(below.message, /agy update/);
	assert.match(below.message, /\/agy-native setup/);
	assert.equal(below.message.includes("npm run compat:probe"), false);
	assert.equal(below.message.includes("node --test"), false);

	const knownBadMatrix: CompatMatrix = {
		...MATRIX,
		agy: { ...MATRIX.agy, knownBad: [{ version: "1.6.1", reason: "breaks session/new" }] },
	};
	const knownBad = compatibilityError(deriveFeatures(init("1.6.1"), knownBadMatrix));
	assert.equal(knownBad.code, "known-bad");
	assert.match(knownBad.message, /agy update/);
	assert.match(knownBad.message, /\/agy-native setup/);
	assert.match(knownBad.message, /breaks session\/new/);
	assert.equal(knownBad.message.includes("npm run compat:probe"), false);
	assert.equal(knownBad.message.includes("node --test"), false);

	const notAgy = compatibilityError(
		deriveFeatures(
			{
				protocolVersion: 1,
				agentInfo: { name: "Other ACP Server", version: "1.0.0" },
				agentCapabilities: {},
				authMethods: [],
			},
			MATRIX,
		),
	);
	assert.equal(notAgy.code, "not-agy");
	assert.match(notAgy.message, /PI_AGY_COMMAND/);
	assert.match(notAgy.message, /AGY_BIN/);
	assert.match(notAgy.message, /official Antigravity CLI/i);
	assert.equal(notAgy.message.includes("%LOCALAPPDATA%"), false);
	assert.equal(notAgy.message.includes("\\agy\\bin\\agy.exe"), false);
});

test("deriveFeatures: audio is strict true, and absent/false session/fork warns only about fork", () => {
	const absent = deriveFeatures(initialize({ promptCapabilities: {}, sessionCapabilities: {} }), MATRIX);
	assert.equal(absent.features.audio, false);
	assert.equal(absent.features.sessionFork, false);
	assert.equal(
		absent.warnings.filter((warning) => warning.startsWith("session/fork is not advertised;")).length,
		1,
	);
	assert.equal(absent.warnings.some((warning) => /audio/i.test(warning)), false);

	const nonBoolean = deriveFeatures(
		initialize({ promptCapabilities: { audio: {} }, sessionCapabilities: { fork: false } }),
		MATRIX,
	);
	assert.equal(nonBoolean.features.audio, false);
	assert.equal(nonBoolean.features.sessionFork, false);

	const nullFork = deriveFeatures(
		initialize({ promptCapabilities: { audio: false }, sessionCapabilities: { fork: null } }),
		MATRIX,
	);
	assert.equal(nullFork.features.audio, false);
	assert.equal(nullFork.features.sessionFork, false);
	assert.equal(
		nullFork.warnings.filter((warning) => warning.startsWith("session/fork is not advertised;")).length,
		1,
	);
});

test("deriveFeatures: newer-untested warnings give user-facing guidance without developer commands", () => {
	const report = deriveFeatures(
		{
			protocolVersion: 1,
			agentInfo: { name: "Antigravity ACP Server", version: "1.7.0" },
			agentCapabilities: {},
			authMethods: [{ id: "gemini-api-key" }],
		},
		MATRIX,
	);
	assert.equal(report.versionStatus, "newer-untested");
	const newer = report.warnings.filter((warning) => warning.includes("newer than the tested matrix"));
	assert.equal(newer.length, 1);
	const text = newer.join("\n");
	for (const forbidden of ["compat:probe", "npm run", "node --test"]) {
		assert.equal(text.includes(forbidden), false, `newer-untested warning must not mention ${forbidden}: ${text}`);
	}
	assert.match(text, /\/agy-native (?:setup|doctor)/);
});
