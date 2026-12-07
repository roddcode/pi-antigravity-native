// Models exposed as `agy/<id>`.
//
// Source of truth is what agy itself reports in `session/new`: the `model` config option (selectable models) and the
// `thought_level` option (low/medium/high), plus the `models` block that lists every model/level variant with a
// display name. A static fallback keeps the provider usable before the first discovery succeeds. It lists only models
// agy 1.5.21 still serves (1.5.21 retired Gemini 3.8 Flash, Gemini 4 Argon and GPT-OSS 120B and answers
// `Unknown model ID` for them); the orchestrators and anything newer come from discovery only.

import type { Model } from "@earendil-works/pi-ai";
import { getBuiltinModels, getBuiltinProviders, type BuiltinProvider } from "@earendil-works/pi-ai/providers/all";
import type { AcpConfigOption, AcpConfigOptionValue, AcpNewSessionResult } from "./acp/types.ts";

export const PROVIDER_ID = "agy";
export const API_ID = "agy-acp";
export const BASE_URL = "process://agy-acp";

/** API ids are per account (`agy-acp`, `agy-acp-<name>`), so the model type is open over the api string. */
export type AgyModel = Model<string>;

export interface AgyModelDescriptor {
	/** Value of the ACP `model` config option; also the pi model id. */
	id: string;
	name: string;
	/** `thought_level` values this model accepts, low to high. Empty when the level is fixed. */
	levels: string[];
	/** Level baked into the id (for example `gpt-oss-120b-medium`); such models never get `thought_level` set. */
	fixedLevel?: string;
}

export const FALLBACK_DESCRIPTORS: readonly AgyModelDescriptor[] = [
	{ id: "gemini-4-neon", name: "Gemini 4 Neon", levels: ["low", "medium", "high", "xhigh"] },
	{ id: "gemini-4-carbon", name: "Gemini 4 Carbon", levels: ["low", "medium", "high"] },
	{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", levels: ["low", "medium", "high", "xhigh"] },
	{ id: "claude-opus-5-5", name: "Claude Opus 5.5", levels: ["low", "medium", "high"] },
	{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", levels: ["low", "medium", "high"] },
];

const FIXED_LEVEL = /-(low|medium|high)$/;
const DEFAULT_LEVELS = ["low", "medium", "high"];
/** Every level name pi knows, low to high. A model's own variants decide which of them it gets. */
const KNOWN_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

function flatten(values: AcpConfigOptionValue[] | undefined): Array<{ value: string; name?: string }> {
	const out: Array<{ value: string; name?: string }> = [];
	for (const item of values ?? []) {
		if (Array.isArray(item.options)) out.push(...flatten(item.options));
		else if (typeof item.value === "string") out.push({ value: item.value, name: item.name });
	}
	return out;
}

function option(options: AcpConfigOption[] | undefined, id: string): AcpConfigOption | undefined {
	return options?.find((o) => o.id === id);
}

/** Derive model descriptors from a `session/new` result. Returns [] when agy reports no `model` option. */
export function describeModels(result: Pick<AcpNewSessionResult, "configOptions" | "models">): AgyModelDescriptor[] {
	const bases = flatten(option(result.configOptions, "model")?.options);
	if (bases.length === 0) return [];
	const reported = flatten(option(result.configOptions, "thought_level")?.options).map((v) => v.value);
	const levelOrder = reported.length > 0 ? reported : DEFAULT_LEVELS;
	const variants = new Map<string, string>();
	for (const variant of result.models?.availableModels ?? []) {
		if (typeof variant.modelId === "string") variants.set(variant.modelId, variant.name ?? variant.modelId);
	}
	return bases.map((base): AgyModelDescriptor => {
		const fixed = FIXED_LEVEL.exec(base.value)?.[1];
		// The model's own variants are the truth, not the session-wide `thought_level` option: that option lists the
		// levels of the CURRENT model only. Verified on agy 1.5.8: Gemini 4 Hydrogen accepts `xhigh` although the
		// option (read with Argon selected) offers low/medium/high.
		const order = [...KNOWN_LEVELS, ...levelOrder.filter((level) => !KNOWN_LEVELS.includes(level))];
		const present = order.filter((level) => variants.has(`${base.value}-${level}`));
		// Listed once under its bare id, with no per-level variants: the model has no selectable level and agy rejects
		// any `thought_level` for it (agy 1.5.8, "Orchestrator (Argon)": `Thinking level "low" is not offered`).
		const single = present.length === 0 && variants.has(base.value);
		// Not listed at all (agy changed the shape): the session-wide thought_level option still applies.
		const levels = fixed || single ? [] : present.length > 0 ? present : levelOrder;
		const rawName =
			(levels[0] ? variants.get(`${base.value}-${levels[0]}`) : undefined) ??
			variants.get(base.value) ??
			base.name ??
			base.value;
		const name = rawName.replace(/\s*\((?:low|medium|high|minimal|xhigh|max)\)\s*$/i, "").trim() || base.value;
		return fixed ? { id: base.value, name, levels, fixedLevel: fixed } : { id: base.value, name, levels };
	});
}

interface Limits {
	contextWindow: number;
	maxTokens: number;
	input: Array<"text" | "image">;
}

/** Every model defaults to a 1M-token window (the owner's decision, 2026-11-07). agy does not report the real window;
 *  `observed` (from an ACP `usage_update.size`, when agy sends one) overrides it. If a model's real limit is lower,
 *  agy answers `context_length_exceeded` and pi compacts and retries, so a too-large default costs one failed request
 *  rather than silent truncation. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000;

function limitsFor(id: string, observed: number | undefined): Limits {
	const family = id.startsWith("gemini") ? "gemini" : id.startsWith("claude") ? "claude" : "other";
	const base: Limits =
		family === "other"
			? { contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: 32_000, input: ["text"] }
			: { contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: 64_000, input: ["text", "image"] };
	return observed && observed > 0 ? { ...base, contextWindow: observed } : base;
}

type Cost = AgyModel["cost"];
const ZERO_COST: Cost = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
/** Whose list price counts for an agy model id: the model's own vendor first, then the big clouds. */
const PRICE_PROVIDERS = ["google", "anthropic", "google-vertex", "openai", "opencode", "openrouter"];
let priceIndex: Map<string, Cost> | undefined;

function prices(): Map<string, Cost> {
	if (priceIndex) return priceIndex;
	const index = new Map<string, Cost>();
	try {
		const available = new Set<string>(getBuiltinProviders());
		for (const provider of PRICE_PROVIDERS) {
			if (!available.has(provider)) continue;
			for (const model of getBuiltinModels(provider as BuiltinProvider)) {
				const cost = model.cost;
				if (!cost || !(cost.input > 0 || cost.output > 0)) continue;
				const id = model.id.toLowerCase();
				if (id.includes(":batch") || id.endsWith("-batch")) continue;
				for (const key of [id, id.slice(id.lastIndexOf("/") + 1)]) if (!index.has(key)) index.set(key, cost);
			}
		}
	} catch {
		// pi-ai's catalog layout changed: every model stays at zero rather than failing registration.
	}
	priceIndex = index;
	return index;
}

/** Reference list price for an agy model, taken from pi's built-in catalog (the same model sold directly by its
 *  vendor). Tried in order: the id, the id without a baked-in level (`gpt-oss-120b-medium`), and the id with version
 *  dots and dashes swapped (`claude-opus-5-5` / `claude-opus-5.5`). Zero when pi does not know the model. Under a
 *  subscription pi labels this as list price covered by the plan; with an API key it is what Google bills. */
export function referenceCost(id: string): Cost {
	const raw = id.toLowerCase();
	const bases = [raw, raw.replace(FIXED_LEVEL, ""), raw.replace(/-thinking$/, "")];
	const index = prices();
	for (const base of bases) {
		for (const key of [base, base.replace(/(\d)\.(\d)/g, "$1-$2"), base.replace(/(\d)-(\d)(?=$|-)/g, "$1.$2")]) {
			const found = index.get(key);
			if (found) return { ...found, ...(found.tiers ? { tiers: found.tiers.map((tier) => ({ ...tier })) } : {}) };
		}
	}
	return { ...ZERO_COST };
}

type LevelMap = NonNullable<AgyModel["thinkingLevelMap"]>;

function levelMap(descriptor: AgyModelDescriptor): LevelMap {
	// null = unsupported. agy cannot switch thinking off; a model gets only the levels its own variants list.
	const map: Record<string, string | null> = {
		off: null,
		minimal: null,
		low: null,
		medium: null,
		high: null,
		xhigh: null,
		max: null,
	};
	if (descriptor.fixedLevel) map[descriptor.fixedLevel] = descriptor.fixedLevel;
	for (const level of descriptor.levels) if (level in map) map[level] = level;
	return map as LevelMap;
}

/** Which pi provider/api a model belongs to: `agy`/`agy-acp` for the default account, `agy-<name>`/`agy-acp-<name>`
 *  for an extra account. */
export interface ProviderIds {
	provider: string;
	api: string;
	/** Appended to model display names of an extra account, e.g. " · work". */
	nameSuffix?: string;
}

export const DEFAULT_IDS: Readonly<ProviderIds> = Object.freeze({ provider: PROVIDER_ID, api: API_ID });

export function toPiModel(descriptor: AgyModelDescriptor, observedWindow?: number, ids: ProviderIds = DEFAULT_IDS): AgyModel {
	const reasoning = descriptor.levels.length > 0 || descriptor.fixedLevel !== undefined;
	const limits = limitsFor(descriptor.id, observedWindow);
	return {
		id: descriptor.id,
		name: `${descriptor.name}${ids.nameSuffix ?? ""}`,
		api: ids.api,
		provider: ids.provider,
		baseUrl: BASE_URL,
		reasoning,
		...(reasoning ? { thinkingLevelMap: levelMap(descriptor) } : {}),
		input: limits.input,
		// Reference list price (see referenceCost); the provider's auth marks subscription accounts as plan-covered.
		cost: referenceCost(descriptor.id),
		contextWindow: limits.contextWindow,
		maxTokens: limits.maxTokens,
	};
}

export function toPiModels(
	descriptors: readonly AgyModelDescriptor[],
	observedWindows: ReadonlyMap<string, number> = new Map(),
	ids: ProviderIds = DEFAULT_IDS,
): AgyModel[] {
	return descriptors.map((descriptor) => toPiModel(descriptor, observedWindows.get(descriptor.id), ids));
}

export const STATIC_MODELS: AgyModel[] = toPiModels(FALLBACK_DESCRIPTORS);

/** The value to send as ACP `thought_level` for a pi reasoning level, or undefined to leave agy's default. */
export function thoughtLevelFor(model: Pick<AgyModel, "id" | "reasoning" | "thinkingLevelMap">, reasoning: string | undefined): string | undefined {
	if (!model.reasoning || !reasoning || FIXED_LEVEL.test(model.id)) return undefined;
	const mapped = (model.thinkingLevelMap as Record<string, string | null | undefined> | undefined)?.[reasoning];
	return typeof mapped === "string" ? mapped : undefined;
}
