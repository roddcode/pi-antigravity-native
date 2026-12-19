// Opt-in diagnostics: PI_AGY_TRACE=1 appends timestamped lines to <home>/trace.log. Tracing is a side channel and must
// never affect a request, so write failures are dropped on purpose.
//
// Size: when trace.log passes MAX_BYTES it is renamed to trace.prev.log (replacing the older one), so a stall seen a
// few hours ago is still there to read. Before 0.5.13 the file was truncated to zero, which lost every earlier stall.
// Level: PI_AGY_TRACE=1 skips the lines pi produces on every request (`provider.resolve`, `acquire: reusing pooled
// session …`, `acquire: pooled session skipped …`): they made up ~70% of a busy day's log. PI_AGY_TRACE=2 (or
// `verbose`) keeps them.

import { appendFile, readFile, rename, rm, stat, truncate } from "node:fs/promises";
import path from "node:path";

const MAX_BYTES = 1024 * 1024;

export type Trace = (message: string) => void;

export const noTrace: Trace = () => undefined;

/** Per-request lines that only matter when debugging the pool itself. An account runtime prefixes `[label] `. */
const CHATTY = /^(?:\[[^\]]*\] )?(?:provider\.resolve$|acquire: (?:reusing pooled session|pooled session skipped) )/;

/** Move an oversized trace.log to trace.prev.log. Several pi processes share the file, so it is first claimed under a
 *  name of this process (rename is atomic): only the process that claimed the oversized file replaces trace.prev.log.
 *  One that lost the race and claimed the fresh file puts its lines back instead of overwriting the history. */
async function rotate(current: string, previous: string, maxBytes: number, sizeOf: () => Promise<number>): Promise<void> {
	const claimed = `${current}.${process.pid}.${Date.now()}.rotating`;
	if (!(await rename(current, claimed).then(() => true, () => false))) {
		// Windows refuses the rename while another process holds the file; never let it grow without bound.
		if ((await sizeOf()) > maxBytes * 4) await truncate(current, 0);
		return;
	}
	const size = await stat(claimed).then((s) => s.size).catch(() => 0);
	if (size > maxBytes) {
		await rename(claimed, previous);
		return;
	}
	const text = await readFile(claimed, "utf8");
	await appendFile(current, text, "utf8");
	await rm(claimed, { force: true });
}

export function traceFiles(home: string): { current: string; previous: string } {
	return { current: path.join(home, "trace.log"), previous: path.join(home, "trace.prev.log") };
}

export function createTrace(env: Record<string, string | undefined>, home: string, maxBytes = MAX_BYTES): Trace {
	const flag = env.PI_AGY_TRACE?.trim().toLowerCase();
	if (!flag || flag === "0" || flag === "false") return noTrace;
	const verbose = flag === "2" || flag === "verbose";
	const { current, previous } = traceFiles(home);
	const start = Date.now();
	let writes = 0;
	return (message) => {
		if (!verbose && CHATTY.test(message)) return;
		const line = `${new Date().toISOString()} +${Date.now() - start}ms pid${process.pid} ${message}\n`;
		void (async () => {
			if (writes++ % 200 === 0) {
				const sizeOf = () => stat(current).then((s) => s.size).catch(() => 0);
				if ((await sizeOf()) > maxBytes) await rotate(current, previous, maxBytes, sizeOf);
			}
			await appendFile(current, line, "utf8");
		})().catch(() => undefined);
	};
}
