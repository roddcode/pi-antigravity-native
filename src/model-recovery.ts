// Restore the saved agy model when Pi starts a session without one.
//
// Registering a provider makes Pi (seen on 1.11.0) start a refresh nobody awaits, right before the refresh startup does
// await. When the two overlap, Pi discards the awaited availability result and can pick the startup model while this
// provider still looks unconfigured: the session opens as unknown/unknown and the first prompt fails with "No API key
// found". Measured on 2026-12-25: 0 of 5 starts one at a time, 5 of about 95 when several started together.
// This only fills an empty choice for the current session. It never replaces a model or changes the saved default.

import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type ThinkingLevel = Parameters<ExtensionAPI["setThinkingLevel"]>[0];

export interface PreferredModel {
	provider: string;
	id: string;
	thinkingLevel?: ThinkingLevel;
}

export interface RecoveryHost {
	current(): { provider: string; id: string } | undefined;
	find(provider: string, id: string): Model<any> | undefined;
	setModel(model: Model<any>): Promise<boolean>;
	setThinkingLevel(level: ThinkingLevel): void;
}

const isOurs = (provider: string): boolean => provider === "agy" || provider.startsWith("agy-");
const isMissing = (model: { provider: string } | undefined): boolean => !model || model.provider === "unknown";

/** The agy model this session should have: the one it last used, else the saved default. Undefined when neither is ours. */
export function preferredStartupModel(entries: readonly unknown[], saved: PreferredModel | undefined): PreferredModel | undefined {
	for (const raw of [...entries].reverse()) {
		const entry = raw as { type?: string; provider?: string; modelId?: string };
		if (entry.type !== "model_change" || !entry.provider || !entry.modelId || entry.provider === "unknown") continue;
		return isOurs(entry.provider) ? { provider: entry.provider, id: entry.modelId } : undefined;
	}
	return saved && isOurs(saved.provider) ? saved : undefined;
}

/** Select `wanted` once Pi accepts it. Stops as soon as the session has any model, is replaced, or time runs out. */
export async function recoverStartupModel(
	host: RecoveryHost,
	wanted: PreferredModel,
	options: { signal?: AbortSignal; timeoutMs?: number; pollMs?: number } = {},
): Promise<boolean> {
	const deadline = Date.now() + (options.timeoutMs ?? 10_000);
	while (!options.signal?.aborted && isMissing(host.current())) {
		const model = host.find(wanted.provider, wanted.id);
		if (model && (await host.setModel(model))) {
			if (wanted.thinkingLevel) host.setThinkingLevel(wanted.thinkingLevel);
			return true;
		}
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 100));
	}
	return false;
}
