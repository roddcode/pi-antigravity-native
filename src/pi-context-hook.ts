// Coordination with pi-context.
//
// pi-context boundary compaction, rollover and /fresh notify `Symbol.for("claude-bridge:markRebuildHooks")`;
// shake (auto/cold/manual/rollback) notifies `Symbol.for("pi-context:historyRewriteHooks")` so bridges that
// want shake invalidation (like pi-agy-bridge) drop their pooled session and persisted resume record immediately
// without forcing pi-claude-bridge off its deliberate mid-loop reuse path. The hash-prefix check in SessionPool
// remains the backstop for missed notifications (older pi-context releases, manual branch edits).
// Each Set is created by whoever registers first; pi-context only reads it and ignores a missing or empty Set.
// See pi-context/src/runtime/bridge-rebuild.ts and evidence/pi-context-coordination.md.

const SHARED_REGISTRY_KEY = Symbol.for("claude-bridge:markRebuildHooks");
const REWRITE_REGISTRY_KEY = Symbol.for("pi-context:historyRewriteHooks");

export type HistoryRewriteHook = (piSessionId: string | null, event: string) => void;

function getOrCreateRegistry(key: symbol): Set<unknown> {
	const holder = globalThis as Record<symbol, unknown>;
	let hooks = holder[key];
	if (!(hooks instanceof Set)) {
		hooks = new Set<HistoryRewriteHook>();
		holder[key] = hooks;
	}
	return hooks as Set<unknown>;
}

/** Add `hook` to both pi-context rewrite registries (creating them when absent). Returns a function that removes it. */
export function registerHistoryRewriteHook(hook: HistoryRewriteHook): () => void {
	const shared = getOrCreateRegistry(SHARED_REGISTRY_KEY);
	const rewrite = getOrCreateRegistry(REWRITE_REGISTRY_KEY);
	shared.add(hook);
	rewrite.add(hook);
	return () => {
		shared.delete(hook);
		rewrite.delete(hook);
	};
}

/** Test/diagnostic helper: how many hooks are registered right now on the shared registry. */
export function historyRewriteHookCount(): number {
	const hooks = (globalThis as Record<symbol, unknown>)[SHARED_REGISTRY_KEY];
	return hooks instanceof Set ? hooks.size : 0;
}
