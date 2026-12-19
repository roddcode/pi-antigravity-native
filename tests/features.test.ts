import test from "node:test";
import assert from "node:assert/strict";
import { deriveFeatures, formatFeatureReport } from "../src/compat/features.ts";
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
