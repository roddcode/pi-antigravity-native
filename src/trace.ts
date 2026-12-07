// Opt-in diagnostics: PI_AGY_TRACE=1 appends timestamped lines to <home>/trace.log (size-capped). Tracing is a
// side channel and must never affect a request, so write failures are dropped on purpose.

import { appendFile, stat, truncate } from "node:fs/promises";
import path from "node:path";

const MAX_BYTES = 512 * 1024;

export type Trace = (message: string) => void;

export const noTrace: Trace = () => undefined;

export function createTrace(env: Record<string, string | undefined>, home: string): Trace {
	const flag = env.PI_AGY_TRACE;
	if (!flag || flag === "0" || flag.toLowerCase() === "false") return noTrace;
	const file = path.join(home, "trace.log");
	const start = Date.now();
	let writes = 0;
	return (message) => {
		const line = `${new Date().toISOString()} +${Date.now() - start}ms pid${process.pid} ${message}\n`;
		void (async () => {
			if (writes++ % 200 === 0) {
				const size = await stat(file).then((s) => s.size).catch(() => 0);
				if (size > MAX_BYTES) await truncate(file, 0);
			}
			await appendFile(file, line, "utf8");
		})().catch(() => undefined);
	};
}
