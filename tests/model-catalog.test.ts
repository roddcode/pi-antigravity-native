import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
	describeModels,
	thoughtLevelFor,
	toPiModel,
} from "../src/model-catalog.ts";

// The measured payload carries fields the bridge deliberately leaves untyped (category, description).
// They are kept here because this fixture is the real session/new shape, not a minimal abstraction.
interface MeasuredConfigOptionValue {
	value?: string;
	name?: string;
	description?: string;
	options?: MeasuredConfigOptionValue[];
}

interface MeasuredConfigOption {
	id?: string;
	name?: string;
	category?: string;
	type?: string;
	currentValue?: string;
	options?: MeasuredConfigOptionValue[];
}

interface MeasuredSessionNew {
	sessionId: string;
	models: {
		availableModels: Array<{ modelId: string; name: string }>;
		currentModelId: string;
	};
	modes: {
		currentModeId: string;
		availableModes: Array<{ id: string; name: string; description: string }>;
	};
	configOptions: MeasuredConfigOption[];
	_meta: { antigravity: { tier: { name: string; id: string; upgradeUri: string } } };
}

// Real `session/new` result measured live from agy 1.6.1 (initialize + session/new,
// no prompt sent). Kept as recorded so model derivation is tested against what the
// host actually reports, not a hand-written subset.
const SESSION_NEW_AGY_1_6_1: MeasuredSessionNew = {
	sessionId: "2c156a22-c72e-4dab-a27e-974a3c44325c",
	models: {
		availableModels: [
			{ modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
			{ modelId: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
			{ modelId: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" },
			{ modelId: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
			{ modelId: "gemini-4-carbon-medium", name: "Gemini Carbon (Medium)" },
			{ modelId: "gemini-4-carbon-high", name: "Gemini Carbon (High)" },
			{ modelId: "gemini-4-carbon-low", name: "Gemini Carbon (Low)" },
			{ modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
			{ modelId: "gemini-helium-xhigh", name: "Gemini Helium (XHigh)" },
			{ modelId: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
			{ modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
			{ modelId: "gemini-4-hydrogen-high", name: "Gemini Hydrogen (High)" },
			{ modelId: "gemini-4-hydrogen-xhigh", name: "Gemini Hydrogen (XHigh)" },
			{ modelId: "gemini-4-hydrogen-medium", name: "Gemini Hydrogen (Medium)" },
			{ modelId: "gemini-4-hydrogen-low", name: "Gemini Hydrogen (Low)" },
			{ modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
			{ modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
			{ modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
			{ modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
			{ modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
			{ modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
			{ modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
			{ modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
		],
		currentModelId: "gemini-4-neon-high",
	},
	modes: {
		currentModeId: "default",
		availableModes: [
			{ id: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." },
			{ id: "accept-edits", name: "Accept edits", description: "Approve file edits in the workspace without asking." },
			{ id: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions." },
			{ id: "plan", name: "Plan", description: "Plan carefully before executing a task." },
		],
	},
	configOptions: [
		{
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: "gemini-4-neon",
			options: [
				{ value: "gemini-4-neon", name: "Gemini Neon" },
				{ value: "gemini-4-carbon", name: "Gemini Carbon" },
				{ value: "gemini-helium", name: "Gemini Helium" },
				{ value: "gemini-4-hydrogen", name: "Gemini Hydrogen" },
				{ value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
				{ value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
				{ value: "claude-opus-5-5", name: "Claude Opus 5.5" },
				{ value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
			],
		},
		{
			id: "thought_level",
			name: "Thinking Level",
			category: "thought_level",
			type: "select",
			currentValue: "high",
			options: [
				{ value: "low", name: "Low" },
				{ value: "medium", name: "Medium" },
				{ value: "high", name: "High" },
				{ value: "xhigh", name: "Extra" },
			],
		},
		{
			id: "mode",
			name: "Mode",
			category: "mode",
			type: "select",
			currentValue: "default",
			options: [
				{ value: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." },
				{ value: "accept-edits", name: "Accept edits", description: "Approve file edits in the workspace without asking." },
				{ value: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions." },
				{ value: "plan", name: "Plan", description: "Plan carefully before executing a task." },
			],
		},
	],
	_meta: {
		antigravity: {
			tier: {
				name: "Google AI Pro",
				id: "g1-pro-tier",
				upgradeUri: "https://antigravity.google/g1-upgrade",
			},
		},
	},
};

test("describeModels: derives Gemini Helium from agy 1.6.1 session/new, with no static catalog in src", async () => {
	const descriptors = describeModels(SESSION_NEW_AGY_1_6_1);
	const helium = descriptors.find((descriptor) => descriptor.id === "gemini-helium");
	assert.deepEqual(helium, {
		id: "gemini-helium",
		name: "Gemini Helium",
		levels: ["low", "medium", "high", "xhigh"],
	});
	assert.equal(toPiModel(helium!).name, "Gemini Helium");

	// Models come only from the handshake: the catalog and provider sources carry no static list.
	const catalogSource = await readFile(new URL("../src/model-catalog.ts", import.meta.url), "utf8");
	const providerSource = await readFile(new URL("../src/provider.ts", import.meta.url), "utf8");
	const doctorSource = await readFile(new URL("../src/doctor.ts", import.meta.url), "utf8");
	assert.equal(/FALLBACK_DESCRIPTORS|STATIC_MODELS/.test(`${catalogSource}\n${providerSource}\n${doctorSource}`), false);
	const modelIdLiteral = /["'](?:gemini-4-neon|gemini-4-carbon|gemini-4-hydrogen|gemini-helium|gemini-pro-orchestrator(?:-neon)?|claude-opus-5-5|claude-sonnet-5-5)["']/;
	assert.equal(modelIdLiteral.test(catalogSource), false, "src/model-catalog.ts must not hardcode a model catalog");
	assert.equal(modelIdLiteral.test(providerSource), false, "src/provider.ts must not hardcode a model catalog");
	assert.equal(/["']gemini-helium["']/.test(catalogSource), false, "src/model-catalog.ts must not hardcode gemini-helium");

	// Removing the base option from the handshake removes the model: nothing in src invents it.
	const withoutHelium: MeasuredSessionNew = {
		...SESSION_NEW_AGY_1_6_1,
		configOptions: SESSION_NEW_AGY_1_6_1.configOptions?.map((option) =>
			option.id === "model"
				? { ...option, options: option.options?.filter((entry) => entry.value !== "gemini-helium") }
				: option,
		),
	};
	assert.equal(describeModels(withoutHelium).some((descriptor) => descriptor.id === "gemini-helium"), false);
});

test("describeModels: agy 1.6.1 reports no Orchestrator (Argon), while Carbon and Neon orchestrators still work", () => {
	const fixtureModels = SESSION_NEW_AGY_1_6_1.models?.availableModels ?? [];
	assert.equal(
		fixtureModels.some((model) => /argon/i.test(`${model.modelId} ${model.name}`)),
		false,
		"the 1.6.1 fixture records no Argon model",
	);

	const descriptors = describeModels(SESSION_NEW_AGY_1_6_1);
	assert.deepEqual(
		descriptors.filter((descriptor) => /argon/i.test(`${descriptor.id} ${descriptor.name}`)),
		[],
		"no invented Orchestrator (Argon)",
	);

	const modelOptions = SESSION_NEW_AGY_1_6_1.configOptions?.find((option) => option.id === "model")?.options ?? [];
	assert.deepEqual(
		descriptors.map((descriptor) => descriptor.id).sort(),
		modelOptions.map((option) => option.value).sort(),
		"every descriptor comes from a reported model option and nothing else",
	);

	assert.deepEqual(
		descriptors.find((descriptor) => descriptor.id === "gemini-pro-orchestrator"),
		{ id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", levels: [] },
	);
	assert.deepEqual(
		descriptors.find((descriptor) => descriptor.id === "gemini-pro-orchestrator-neon"),
		{ id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", levels: [] },
	);
});

test("describeModels: opaque ids, new levels and removed entries follow the handshake only", () => {
	const handshake = (includeMax: boolean, includeLegacy: boolean) =>
		({
			sessionId: "synthetic",
			models: {
				currentModelId: "acme-future-9",
				availableModels: [
					{ modelId: "acme-future-9-low", name: "Acme Future 9 (Low)" },
					...(includeMax ? [{ modelId: "acme-future-9-max", name: "Acme Future 9 (Max)" }] : []),
					...(includeLegacy ? [{ modelId: "acme-legacy", name: "Acme Legacy" }] : []),
				],
			},
			configOptions: [
				{
					id: "model",
					type: "select",
					options: [
						{ value: "acme-future-9", name: "Acme Future 9" },
						...(includeLegacy ? [{ value: "acme-legacy", name: "Acme Legacy" }] : []),
					],
				},
				{
					id: "thought_level",
					type: "select",
					options: includeMax
						? [{ value: "low", name: "Low" }, { value: "max", name: "Max" }]
						: [{ value: "low", name: "Low" }],
				},
			],
		}) as Parameters<typeof describeModels>[0];

	const full = describeModels(handshake(true, true));
	const future = full.find((descriptor) => descriptor.id === "acme-future-9");
	assert.deepEqual(future, { id: "acme-future-9", name: "Acme Future 9", levels: ["low", "max"] });
	const piModel = toPiModel(future!);
	assert.equal(piModel.reasoning, true);
	assert.equal(piModel.thinkingLevelMap?.low, "low");
	assert.equal(piModel.thinkingLevelMap?.max, "max");
	assert.equal(thoughtLevelFor(piModel, "max"), "max");
	// Pi-side metadata uses one host default, never a branch on a commercial model name.
	assert.equal(piModel.contextWindow, 1_000_000);
	assert.equal(piModel.maxTokens, 64_000);
	assert.deepEqual(piModel.input, ["text", "image"]);
	assert.equal(toPiModel(future!, 77_777).contextWindow, 77_777);
	assert.equal(full.find((descriptor) => descriptor.id === "acme-legacy")?.levels.length, 0);

	const reduced = describeModels(handshake(false, false));
	assert.equal(reduced.some((descriptor) => descriptor.id === "acme-legacy"), false, "a removed model disappears");
	assert.deepEqual(reduced.find((descriptor) => descriptor.id === "acme-future-9")?.levels, ["low"]);
	const reducedModel = toPiModel(reduced.find((descriptor) => descriptor.id === "acme-future-9")!);
	assert.equal(reducedModel.thinkingLevelMap?.max, null);
	assert.equal(thoughtLevelFor(reducedModel, "max"), undefined);
});

test("describeModels: agy 1.6.1 thought_level values are honored per model variant, including xhigh", () => {
	const thoughtLevels = SESSION_NEW_AGY_1_6_1.configOptions
		?.find((option) => option.id === "thought_level")
		?.options?.map((option) => option.value);
	assert.deepEqual(thoughtLevels, ["low", "medium", "high", "xhigh"]);

	const descriptors = describeModels(SESSION_NEW_AGY_1_6_1);
	const levelsOf = (id: string) => descriptors.find((descriptor) => descriptor.id === id)?.levels;

	assert.deepEqual(levelsOf("gemini-helium"), ["low", "medium", "high", "xhigh"]);
	assert.deepEqual(levelsOf("gemini-4-neon"), ["low", "medium", "high", "xhigh"]);
	assert.deepEqual(levelsOf("gemini-4-hydrogen"), ["low", "medium", "high", "xhigh"]);
	assert.deepEqual(levelsOf("gemini-4-carbon"), ["low", "medium", "high"]);
	assert.deepEqual(levelsOf("claude-opus-5-5"), ["low", "medium", "high"]);
	assert.deepEqual(levelsOf("claude-sonnet-5-5"), ["low", "medium", "high"]);
	assert.deepEqual(levelsOf("gemini-pro-orchestrator"), []);
	assert.deepEqual(levelsOf("gemini-pro-orchestrator-neon"), []);

	const heliumModel = toPiModel(descriptors.find((descriptor) => descriptor.id === "gemini-helium")!);
	assert.equal(heliumModel.thinkingLevelMap?.xhigh, "xhigh");
	assert.equal(heliumModel.thinkingLevelMap?.high, "high");
	assert.equal(heliumModel.thinkingLevelMap?.low, "low");
	assert.equal(heliumModel.thinkingLevelMap?.medium, "medium");
	assert.equal(thoughtLevelFor(heliumModel, "xhigh"), "xhigh");

	const carbonModel = toPiModel(descriptors.find((descriptor) => descriptor.id === "gemini-4-carbon")!);
	assert.equal(carbonModel.thinkingLevelMap?.xhigh, null);
	assert.equal(thoughtLevelFor(carbonModel, "xhigh"), undefined);
	assert.equal(thoughtLevelFor(carbonModel, "high"), "high");
});
