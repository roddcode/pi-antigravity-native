// Coordination with pi-context.
//
// pi-context boundary compaction and rollover rewrite history without emitting `session_compact`, so a provider
// that keeps its own mirror must discard it and rebuild from pi's rewritten messages. Shake currently emits no
// notification; the hash-prefix check in SessionPool is the backstop there. pi-context calls every function stored
// in a process-wide Set at globalThis[Symbol.for("claude-bridge:markRebuildHooks")] with (piSessionId, event).
// The Set is created by whoever registers first; pi-context only reads it and ignores a missing or empty Set.
// See pi-context/src/runtime/bridge-rebuild.ts and evidence/pi-context-coordination.md.

const REGISTRY_KEY = Symbol.for("claude-bridge:markRebuildHooks");

export type HistoryRewriteHook = (piSessionId: string | null, event: string) => void;

/** Add `hook` to the shared registry (creating it when absent). Returns a function that removes it again. */
export function registerHistoryRewriteHook(hook: HistoryRewriteHook): () => void {
	const holder = globalThis as Record<symbol, unknown>;
	let hooks = holder[REGISTRY_KEY];
	if (!(hooks instanceof Set)) {
		hooks = new Set<HistoryRewriteHook>();
		holder[REGISTRY_KEY] = hooks;
	}
	const registry = hooks as Set<unknown>;
	registry.add(hook);
	return () => {
		registry.delete(hook);
	};
}

/** Test/diagnostic helper: how many hooks are registered right now. */
export function historyRewriteHookCount(): number {
	const hooks = (globalThis as Record<symbol, unknown>)[REGISTRY_KEY];
	return hooks instanceof Set ? hooks.size : 0;
}
