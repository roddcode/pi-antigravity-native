// What the optional Pi tools answered by agy itself share (`google_search`, `generate_image`): the persisted on/off choice,
// keeping Pi's active tool set in step with it, and the pieces of a one-shot turn on the default account's pool.

import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition, ToolInfo } from "@earendil-works/pi-coding-agent";
import { writeFileAtomic } from "./atomic-write.ts";
import type { AcpUpdate } from "./acp/types.ts";
import { describeError, parseApiRetryNotice, type ApiRetryNotice } from "./errors.ts";
import { describeModels } from "./model-catalog.ts";
import type { Discovery, Lease, SessionPool, SessionRequest } from "./session-pool.ts";

/** Longest unfinished line held back while it may still become a backend notice. */
const MAX_HELD_CHARS = 12_000;

export function toolNameOf(update: AcpUpdate): string {
	const metaTool = (update._meta as { antigravity?: { toolName?: unknown } } | undefined)?.antigravity?.toolName;
	const raw =
		typeof update.name === "string"
			? update.name
			: typeof metaTool === "string"
				? metaTool
				: typeof update.title === "string"
					? update.title
					: "";
	return raw.replace(/^(?:functions|default_api|tools)\./, "");
}

/** The account's default model at its lowest thinking level: a one-shot call only needs it to start one native tool. */
export function selectDefaultModel(discovery: Discovery, label: string): { modelId: string; thoughtLevel?: string } {
	const descriptors = describeModels(discovery);
	const modelOption = discovery.configOptions?.find((option) => option.id === "model");
	const configured = typeof modelOption?.currentValue === "string" ? modelOption.currentValue.trim() : "";
	const currentVariant = typeof discovery.models?.currentModelId === "string" ? discovery.models.currentModelId.trim() : "";
	let modelId = configured;
	if (!modelId && currentVariant) {
		const exact = descriptors.find((descriptor) => descriptor.id === currentVariant);
		const exactVariant = descriptors.find((descriptor) => currentVariant.startsWith(`${descriptor.id}-`));
		const stripped = currentVariant.replace(/-(?:minimal|low|medium|high|xhigh|max)$/, "");
		modelId = exact?.id ?? exactVariant?.id ?? (descriptors.some((descriptor) => descriptor.id === stripped) ? stripped : stripped || currentVariant);
	}
	if (!modelId) modelId = descriptors[0]?.id ?? "";
	if (!modelId) throw new Error(`${label}: agy reported no default model; run /agy-native check`);
	const descriptor = descriptors.find((entry) => entry.id === modelId);
	// Descriptor levels are ordered low to high by describeModels; a fixed-level model advertises no selectable level.
	return { modelId, thoughtLevel: descriptor?.levels[0] };
}

/** Acquire a lease, or reject as soon as `signal` aborts. The pool cannot cancel an acquisition, so a lease that
 *  arrives after the abort is finished here, once, and a failed close is contained. */
export function acquireWithSignal(pool: SessionPool, request: SessionRequest, signal: AbortSignal): Promise<Lease> {
	return new Promise<Lease>((resolve, reject) => {
		const onAbort = (): void => reject(signal.reason ?? new Error("aborted"));
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		pool.acquire(request).then(
			(lease) => {
				signal.removeEventListener("abort", onAbort);
				if (signal.aborted) void Promise.resolve(lease.finish({ reusable: false })).catch(() => undefined);
				else resolve(lease);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** Splits streamed message text into answer text and agy's backend notices, which can arrive in fragments. `notice` is
 *  the last one with no answer text after it: agy gave up there, while text after a notice means a retry worked. */
export class AnswerReader {
	notice: ApiRetryNotice | undefined;
	#partial = "";
	readonly #emit: (text: string) => void;

	constructor(emit: (text: string) => void) {
		this.#emit = emit;
	}

	push(chunk: string): void {
		this.#partial += chunk;
		for (let end = this.#partial.indexOf("\n"); end >= 0; end = this.#partial.indexOf("\n")) {
			this.#line(this.#partial.slice(0, end + 1));
			this.#partial = this.#partial.slice(end + 1);
		}
		// Hold back only what may still become a notice line.
		if (!/^\s*(?:\u26A0|$)/u.test(this.#partial) || this.#partial.length > MAX_HELD_CHARS) this.flush();
	}

	flush(): void {
		if (this.#partial) this.#line(this.#partial);
		this.#partial = "";
	}

	#line(text: string): void {
		const notice = parseApiRetryNotice(text);
		if (notice) {
			this.notice = notice;
			return;
		}
		// After its last retry agy repeats the same error on one more warning line.
		if (this.notice && /^\s*\u26A0/u.test(text) && text.includes(this.notice.detail.slice(0, 40))) return;
		if (text.trim()) this.notice = undefined;
		this.#emit(text);
	}
}

/** Read a tool's `{ "enabled": true }` file under the bridge home. A missing or malformed file means off. */
export async function readToolEnabled(home: string, file: string): Promise<boolean> {
	try {
		const parsed = JSON.parse(await readFile(path.join(home, file), "utf8")) as unknown;
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && (parsed as { enabled?: unknown }).enabled === true;
	} catch {
		return false;
	}
}

export async function writeToolEnabled(home: string, file: string, enabled: boolean): Promise<void> {
	await mkdir(home, { recursive: true });
	await writeFileAtomic(path.join(home, file), `${JSON.stringify({ enabled }, null, 2)}\n`);
}

export interface OptionalToolHost {
	registerTool(tool: ToolDefinition): void;
	getAllTools?(): ToolInfo[];
	getActiveTools?(): string[];
	setActiveTools?(names: string[]): void;
}

export interface OptionalToolSpec {
	/** Pi tool name. */
	name: string;
	/** State file under the bridge home. */
	file: string;
	/** The `/agy-native` subcommand that switches it. */
	command: string;
	parameters: object;
	/** Builds the definition once. `assertEnabled` throws while the tool is switched off. */
	create(assertEnabled: () => void): ToolDefinition;
}

/** Persists the enable/disable choice and keeps Pi's active tool set in step. */
export class OptionalToolController {
	readonly #pi: OptionalToolHost;
	readonly #spec: OptionalToolSpec;
	readonly #home: () => string;
	#enabled = false;
	#registered = false;
	#problem: string | undefined;

	constructor(pi: OptionalToolHost, home: () => string, spec: OptionalToolSpec) {
		this.#pi = pi;
		this.#home = home;
		this.#spec = spec;
	}

	get enabled(): boolean {
		return this.#enabled;
	}

	/** Why an enabled tool is not actually offered (another extension owns the name). */
	get problem(): string | undefined {
		return this.#problem;
	}

	async load(): Promise<void> {
		this.#enabled = await readToolEnabled(this.#home(), this.#spec.file);
	}

	/** Apply and persist a new state. A conflicting tool name fails before the choice is written. */
	async setEnabled(enabled: boolean): Promise<void> {
		if (enabled) {
			this.#assertAvailable();
			await writeToolEnabled(this.#home(), this.#spec.file, true);
			this.#enabled = true;
			this.#activate();
			return;
		}
		await writeToolEnabled(this.#home(), this.#spec.file, false);
		this.#enabled = false;
		this.#problem = undefined;
		this.#deactivate();
	}

	/** Re-register/activate the tool at session start when the persisted choice is on. Never throws startup. */
	sync(reportError?: (message: string) => void): void {
		if (!this.#enabled) return;
		try {
			this.#assertAvailable();
			this.#activate();
		} catch (error) {
			this.#problem = describeError(error);
			reportError?.(this.#problem);
		}
	}

	#assertAvailable(): void {
		if (typeof this.#pi.getAllTools !== "function") return;
		const { name, command, parameters } = this.#spec;
		const existing = this.#pi.getAllTools().find((tool) => tool.name === name);
		if (!existing || existing.parameters === (parameters as unknown as ToolInfo["parameters"])) return;
		const source = (existing.sourceInfo as { path?: string } | undefined)?.path;
		throw new Error(
			`${name} is already provided by another extension${source ? ` (${source})` : ""}; disable it or keep /agy-native ${command} off`,
		);
	}

	#activate(): void {
		this.#problem = undefined;
		const { name, command } = this.#spec;
		if (!this.#registered) {
			const assertEnabled = (): void => {
				if (!this.#enabled) throw new Error(`${name} is disabled; run /agy-native ${command} on to enable it`);
			};
			this.#pi.registerTool(this.#spec.create(assertEnabled));
			this.#registered = true;
		}
		const active = this.#pi.getActiveTools?.();
		if (Array.isArray(active) && !active.includes(name) && typeof this.#pi.setActiveTools === "function") {
			this.#pi.setActiveTools([...active, name]);
		}
	}

	#deactivate(): void {
		// Another extension may own the active tool of this name; only the one registered here is ours to hide.
		if (!this.#registered) return;
		const active = this.#pi.getActiveTools?.();
		if (Array.isArray(active) && active.includes(this.#spec.name) && typeof this.#pi.setActiveTools === "function") {
			this.#pi.setActiveTools(active.filter((entry) => entry !== this.#spec.name));
		}
	}
}
