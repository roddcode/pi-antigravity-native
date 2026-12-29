// Lightweight runtime helpers shared by the extension entry and provider that must not pull heavy modules at import
// time: host detection, the saved default model (pi settings loaded on demand), and the lazily loaded stream handler.

import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import type { PreferredModel } from "./model-recovery.ts";
import type { AgyRuntime } from "./runtime.ts";

export type StreamAgy = (
	model: Model<any>,
	sourceContext: TranscriptContext,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

function setupError(model: Model<any>, error: unknown, aborted: boolean): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: aborted ? "aborted" : "error",
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};
}

/** Same observable stream as `makeStreamAgy(runtime)`, but `src/stream.ts` loads on the first turn. */
export function lazyStreamAgy(runtime: AgyRuntime): StreamAgy {
	let loaded: Promise<StreamAgy> | undefined;
	const load = (): Promise<StreamAgy> =>
		(loaded ??= import("./stream.ts").then((module) => module.makeStreamAgy(runtime)));
	return (model, sourceContext, options) => {
		const outer = createAssistantMessageEventStream();
		void load()
			.then(async (streamAgy) => {
				const inner = streamAgy(model, sourceContext, options);
				let result: AssistantMessage | undefined;
				for await (const event of inner) {
					outer.push(event);
					if (event.type === "done") result = event.message;
					else if (event.type === "error") result = event.error;
				}
				if (typeof inner.result === "function") result = await inner.result();
				outer.end(result);
			})
			.catch((error: unknown) => {
				const aborted = options?.signal?.aborted === true;
				const output = setupError(model, error, aborted);
				outer.push({ type: "error", reason: aborted ? "aborted" : "error", error: output });
				outer.end(output);
			});
		return outer;
	};
}

/** Pi's saved default model, from the global settings only: a project file is not read before Pi trusts it. */
export async function savedDefaultModel(cwd: string): Promise<PreferredModel | undefined> {
	const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
	const settings = SettingsManager.create(cwd, undefined, { projectTrusted: false });
	const provider = settings.getDefaultProvider();
	const id = settings.getDefaultModel();
	return provider && id ? { provider, id, thinkingLevel: settings.getDefaultThinkingLevel() } : undefined;
}

/** True when running inside Gentle Shell (CLI or GPUI Desktop). Kept local so importing the extension stays light. */
export function isGentleShellHost(env: NodeJS.ProcessEnv = process.env): boolean {
	const agentDir = (env.PI_CODING_AGENT_DIR ?? "").toLowerCase();
	return Boolean(env.GENTLE_SHELL || env.GENTLE_SHELL_VERSION || env.GENTLE_SHELL_USER_PI_HOME) || agentDir.includes(".gentle-shell");
}
