// Account subscription quota read through `/usage` inside that account's own `agy acp` runtime.
//
// An extra Google account has its own `--gemini-dir` and token storage, which `agy usage --json` cannot address (it
// rejects `--gemini-dir`). Its own agy intercepts the `/usage` slash command as control-plane input on agy 1.6.4: the
// answer is Markdown and arrives with no model usage object, so it costs no turn. Older agy versions passed `/usage`
// to the model as plain text, so the prompt is sent only after `available_commands_update` announces a `usage` command.
// A model-turn answer (any spent token) or any native tool call is refused instead of published as quota.

import type { UpdateListener } from "./acp/connection.ts";
import type { AcpContentBlock, AcpUpdate } from "./acp/types.ts";
import { acquireWithSignal, selectDefaultModel, toolNameOf } from "./optional-tool.ts";
import type { FetchQuotaOptions, QuotaBucket, QuotaGroup, QuotaReport } from "./quota.ts";
import type { AgyRuntime } from "./runtime.ts";
import type { Lease } from "./session-pool.ts";

/** Everything that identifies one runtime's quota: its command, the extra account's own folder and expected Google
 *  account (both absent for the default account) and its sign-in mode, plus the reader an extra Google account needs.
 *  Every caller builds its query here, so a cached report is found, and refused, by the same rule. */
export function quotaOptionsFor(runtime: AgyRuntime): FetchQuotaOptions {
	const extraGoogle = runtime.account !== undefined && runtime.authMode !== "api-key";
	return {
		command: runtime.config.command,
		geminiDir: runtime.account ? runtime.stateDir : undefined,
		authMode: runtime.authMode,
		email: runtime.account?.email,
		...(extraGoogle ? { readAccountUsage: (signal?: AbortSignal) => fetchAccountUsage(runtime, signal) } : {}),
	};
}

export const ACCOUNT_USAGE_TIMEOUT_MS = 20_000;
const ACCOUNT_USAGE_COMMAND_WAIT_MS = 2_000;
const MAX_USAGE_ANSWER_CHARS = 64_000;
const SOURCE_LABEL = "/usage in the account's own agy";

const QUOTA_HEADING = /^###\s+Quota\s*$/;
const GROUP_BULLET = /^-\s+\*\*(.+?)\*\*\s*$/;
const BUCKET_BULLET = /^-\s+([^:]+):\s*(.+?)\s*$/;
const BUCKET_REST = /^([^\s(]+)\s*(?:\((.*)\))?$/;
const PERCENT = /^(\d+(?:\.\d+)?|\.\d+)%$/;
const RESET_PREFIX = /^resets?\s+(.+)$/i;
const RESET_DATE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\s+(.+))?$/;
const NUMERIC_OFFSET = /^([+-])(\d{2})(?::?(\d{2}))?$/;

function windowFor(name: string): string | undefined {
	const lower = name.toLowerCase();
	if (lower.includes("weekly")) return "weekly";
	if (lower.includes("five hour")) return "5h";
	return undefined;
}

function validParts(year: number, month: number, day: number, hour: number, minute: number, second: number): boolean {
	if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return false;
	const check = new Date(0);
	check.setUTCFullYear(year, month - 1, day);
	check.setUTCHours(hour, minute, second, 0);
	return (
		check.getUTCFullYear() === year &&
		check.getUTCMonth() === month - 1 &&
		check.getUTCDate() === day &&
		check.getUTCHours() === hour &&
		check.getUTCMinutes() === minute &&
		check.getUTCSeconds() === second
	);
}

function isoSeconds(ms: number): string | undefined {
	if (!Number.isFinite(ms)) return undefined;
	return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

/** Parse `(resets YYYY-MM-DD HH:MM[:SS] <zone>)` into an ISO UTC timestamp without milliseconds. Numeric offsets and
 *  UTC/GMT are honored; any other zone abbreviation is agy printing the machine's local wall time. An unparsable date
 *  just omits the reset time instead of failing the window. */
function parseResetTime(detail: string): string | undefined {
	const reset = RESET_PREFIX.exec(detail.trim());
	if (!reset) return undefined;
	const match = RESET_DATE.exec(reset[1]!.trim());
	if (!match) return undefined;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = match[6] ? Number(match[6]) : 0;
	if (!validParts(year, month, day, hour, minute, second)) return undefined;
	const zone = match[7]?.trim() ?? "";

	if (/^(?:UTC|GMT|Z)$/i.test(zone)) {
		const utc = new Date(0);
		utc.setUTCFullYear(year, month - 1, day);
		utc.setUTCHours(hour, minute, second, 0);
		return isoSeconds(utc.getTime());
	}
	if (zone === "" || /^[A-Za-z]{2,8}$/.test(zone)) {
		const local = new Date(0);
		local.setFullYear(year, month - 1, day);
		local.setHours(hour, minute, second, 0);
		if (
			local.getFullYear() !== year ||
			local.getMonth() !== month - 1 ||
			local.getDate() !== day ||
			local.getHours() !== hour ||
			local.getMinutes() !== minute ||
			local.getSeconds() !== second
		) {
			return undefined;
		}
		return isoSeconds(local.getTime());
	}
	const offset = NUMERIC_OFFSET.exec(zone);
	if (!offset) return undefined;
	const hours = Number(offset[2]);
	const minutes = offset[3] ? Number(offset[3]) : 0;
	if (hours > 23 || minutes > 59) return undefined;
	const sign = offset[1] === "+" ? 1 : -1;
	const base = new Date(0);
	base.setUTCFullYear(year, month - 1, day);
	base.setUTCHours(hour, minute, second, 0);
	return isoSeconds(base.getTime() - sign * (hours * 60 + minutes) * 60_000);
}

/** Parse the Markdown answer of agy's `/usage` command into the same QuotaReport contract as `agy usage --json`.
 *  Only lines below `### Quota` count. A percentage outside 0..100 or not an integer/decimal is rejected, never
 *  clamped; a window with an unknown label is dropped. No valid window at all is a failed query. */
export function parseUsageMarkdown(text: string, now = Date.now()): QuotaReport {
	const lines = text.split(/\r?\n/);
	const heading = lines.findIndex((line) => QUOTA_HEADING.test(line.trim()));
	if (heading < 0) throw new Error("/usage answer carried no Quota section");

	const groups: QuotaGroup[] = [];
	let current: QuotaGroup | undefined;
	for (const raw of lines.slice(heading + 1)) {
		const line = raw.trim();
		if (!line) continue;
		// Another Markdown heading ends the quota section.
		if (/^#{1,6}\s/.test(line)) break;
		const groupMatch = GROUP_BULLET.exec(line);
		if (groupMatch) {
			const name = groupMatch[1]!.trim();
			if (!name) {
				current = undefined;
				continue;
			}
			current = { name, buckets: [] };
			groups.push(current);
			continue;
		}
		if (!current) continue;
		const bucketMatch = BUCKET_BULLET.exec(line);
		if (!bucketMatch) continue;
		const label = bucketMatch[1]!.trim();
		const window = windowFor(label);
		if (!window) continue;
		const rest = BUCKET_REST.exec(bucketMatch[2]!.trim());
		if (!rest) continue;
		const percentage = PERCENT.exec(rest[1]!);
		if (!percentage) continue;
		const value = Number(percentage[1]);
		if (!Number.isFinite(value) || value < 0 || value > 100) continue;
		const resetTime = rest[2] ? parseResetTime(rest[2]) : undefined;
		const bucket: QuotaBucket = {
			name: label,
			disabled: false,
			window,
			remainingFraction: value / 100,
			resetTime,
		};
		current.buckets.push(bucket);
	}

	if (groups.length === 0) throw new Error("no quota groups in /usage answer");
	if (!groups.some((group) => group.buckets.length > 0)) throw new Error("/usage answer returned no valid quota window");
	return { source: "reported", sourceLabel: SOURCE_LABEL, fetchedAt: now, groups };
}

function abortError(): Error {
	const error = new Error("account usage aborted");
	error.name = "AbortError";
	return error;
}

function timeoutError(ms: number): Error {
	const error = new Error(`account usage timed out after ${ms}ms`);
	error.name = "TimeoutError";
	return error;
}

function announcesUsage(update: AcpUpdate): boolean {
	if (update.sessionUpdate !== "available_commands_update") return false;
	const list = Array.isArray(update.availableCommands)
		? update.availableCommands
		: Array.isArray(update.available_commands)
			? update.available_commands
			: [];
	return list.some((command) =>
		typeof command === "string"
			? command === "usage"
			: Boolean(command && typeof command === "object" && (command as { name?: unknown }).name === "usage"),
	);
}

async function waitForUsageCommand(announced: Promise<void>, toolCalled: Promise<unknown>, signal: AbortSignal): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	let onAbort: (() => void) | undefined;
	try {
		await Promise.race([
			announced,
			toolCalled.then(() => undefined),
			new Promise<never>((_, reject) => {
				onAbort = () => reject(signal.reason ?? abortError());
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("account usage: agy did not announce the /usage command; no prompt was sent")),
					ACCOUNT_USAGE_COMMAND_WAIT_MS,
				);
				timer.unref();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

/** Read one account's subscription quota from its own `agy acp` runtime with a one-shot `/usage` control-plane turn.
 *  Spends no model turn: no prompt is sent unless agy announces a `usage` command, and a model-turn answer or any
 *  tool call is refused. The overall budget defaults to 20 s and abort cancels the ACP turn. */
export async function fetchAccountUsage(
	runtime: AgyRuntime,
	signal?: AbortSignal,
	timeoutMs = ACCOUNT_USAGE_TIMEOUT_MS,
): Promise<QuotaReport> {
	if (signal?.aborted) throw abortError();
	const budgetMs = timeoutMs > 0 ? timeoutMs : ACCOUNT_USAGE_TIMEOUT_MS;
	const controller = new AbortController();
	const timedOutError = timeoutError(budgetMs);
	let timedOut = false;
	const onCallerAbort = (): void => controller.abort(abortError());
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(timedOutError);
	}, budgetMs);
	timer.unref();
	signal?.addEventListener("abort", onCallerAbort, { once: true });

	let lease: Lease | undefined;
	let stopListener: (() => void) | undefined;
	let graceTimer: NodeJS.Timeout | undefined;
	let onAbort: (() => void) | undefined;
	try {
		const discovery = await runtime.pool.discover(false, controller.signal);
		if (controller.signal.aborted) throw timedOut ? timedOutError : abortError();
		const { modelId, thoughtLevel } = selectDefaultModel(discovery, "account usage");
		lease = await acquireWithSignal(
			runtime.pool,
			{
				piSessionId: undefined,
				chain: ["account-usage"],
				latestCount: 1,
				modelId,
				thoughtLevel,
				systemAppend: "",
				systemInline: true,
			},
			controller.signal,
		);
		if (controller.signal.aborted) throw timedOut ? timedOutError : abortError();

		const proc = lease.process;
		const acpSessionId = lease.acpSessionId;
		let answer = "";
		let toolName: string | undefined;
		let cancelSent = false;
		let settleGiveUp: () => void = () => undefined;
		const giveUp = new Promise<void>((resolve) => {
			settleGiveUp = resolve;
		});
		const cancelTurn = (): void => {
			if (cancelSent) return;
			cancelSent = true;
			proc.cancel(acpSessionId);
			graceTimer = setTimeout(settleGiveUp, runtime.config.cancelGraceMs);
			graceTimer.unref();
		};
		onAbort = (): void => cancelTurn();
		controller.signal.addEventListener("abort", onAbort, { once: true });
		if (controller.signal.aborted) cancelTurn();

		let resolveAnnounced: () => void = () => undefined;
		const announced = new Promise<void>((resolve) => {
			resolveAnnounced = resolve;
		});
		let resolveToolCalled: () => void = () => undefined;
		const toolCalled = new Promise<{ kind: "tool" }>((resolve) => {
			resolveToolCalled = () => resolve({ kind: "tool" });
		});

		const listener: UpdateListener = (update) => {
			switch (update.sessionUpdate) {
				case "available_commands_update":
					if (announcesUsage(update)) resolveAnnounced();
					break;
				case "agent_message_chunk": {
					const chunk = typeof update.content?.text === "string" ? update.content.text : "";
					if (!chunk) break;
					if (answer.length < MAX_USAGE_ANSWER_CHARS) {
						answer += chunk.slice(0, MAX_USAGE_ANSWER_CHARS - answer.length);
					}
					break;
				}
				case "tool_call":
				case "tool_call_update": {
					if (toolName) break;
					toolName = toolNameOf(update) || "unnamed tool";
					cancelTurn();
					resolveToolCalled();
					break;
				}
				default:
					break;
			}
		};
		stopListener = proc.listen(acpSessionId, listener);

		await waitForUsageCommand(announced, toolCalled, controller.signal);
		if (controller.signal.aborted) throw timedOut ? timedOutError : abortError();
		if (toolName) {
			throw new Error(`account usage: agy attempted native tool "${toolName}" while answering /usage; it was not executed by Pi`);
		}

		const promptBlocks: AcpContentBlock[] = [{ type: "text", text: "/usage" }];
		const promptPromise = proc.prompt(acpSessionId, promptBlocks);
		const settled = promptPromise.then(
			(result) => ({ kind: "result" as const, result }),
			(error: unknown) => ({ kind: "error" as const, error }),
		);
		const first = await Promise.race([
			settled,
			toolCalled,
			giveUp.then(() => ({ kind: "giveup" as const })),
		]);
		if (controller.signal.aborted) throw timedOut ? timedOutError : abortError();
		if (toolName) {
			throw new Error(`account usage: agy attempted native tool "${toolName}" while answering /usage; it was not executed by Pi`);
		}
		if (first.kind === "tool") throw new Error("account usage: agy attempted a native tool while answering /usage; it was not executed by Pi");
		if (first.kind === "giveup") throw new Error("account usage: agy did not finish the /usage command");
		if (first.kind === "error") throw first.error;
		const result = first.result;
		// Every field counts: agy may omit the total.
		if (Object.values(result.usage ?? {}).some((tokens) => typeof tokens === "number" && tokens > 0)) {
			throw new Error("account usage: /usage was answered by a model turn that spent tokens; refusing to publish it");
		}
		if (result.stopReason !== "end_turn") {
			throw new Error(`account usage: /usage ended with stop reason "${result.stopReason ?? "missing"}"`);
		}
		return parseUsageMarkdown(answer);
	} finally {
		clearTimeout(timer);
		if (graceTimer) clearTimeout(graceTimer);
		signal?.removeEventListener("abort", onCallerAbort);
		if (onAbort) controller.signal.removeEventListener("abort", onAbort);
		stopListener?.();
		if (lease) await lease.finish({ reusable: false }).catch(() => undefined);
	}
}
