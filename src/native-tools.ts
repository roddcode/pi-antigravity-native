// agy's default agent keeps its built-in tools (0.5.0 runs without a custom agent, see acp/staging.ts). When the model
// calls one natively, the bridge does not let agy run it (strict settings + a reject answer to every permission
// request); it turns the call into the matching pi tool call, so pi runs it with its own approvals and the next request
// continues the same agy session with the result.
//
// Argument shapes recorded live on agy 1.5.20 (evidence/default-agent-tools-*.txt):
//   read_file    {"Path": "<absolute>"}
//   write_file   {"Path": "<absolute>", "Content": "..."}
//   edit_file    {"Path": "<absolute>", "Target": "old", "Replacement": "new"}
//   run_command  {"CommandLine": "...", "WaitMsBeforeAsync": 5000, "toolSummary": "..."}
// Additional built-in schema fields handled (from agy 1.5.22+ changelog / tool declarations):
//   write_file   "Append": true  (declined: pi's write tool overwrites)
//   edit_file    "Edits": [{"Target": "old", "Replacement": "new"}]
//   invoke_subagent {"Prompt": "...", "Role": "...", "TypeName": "second_opinion" | "self"}  (agy trajectories, 2026-12-17)
// invoke_subagent asks agy for no permission, so without a mapping agy runs it against its own subagent registry, which
// is empty in the bridge's private config root: pi's agents (pi-subagents) are reachable only through pi's Agent tool.
// Pure: no I/O. Permission-free orchestration tools (define_subagent, manage_subagents, swarm, run_workflow,
// send_message, manage_task, schedule) have no pi counterpart and are refused by the stream layer unless pi advertises
// a tool of the same name; other unmapped native tools (search_web, update_steps, ask_question, ...) rely on the prompt.

export interface NativeMapping {
	/** The pi tool to call. */
	name: string;
	arguments: Record<string, unknown>;
}

interface EditHunk {
	oldText: string;
	newText: string;
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** pi-subagents' main-model twin: what agy's `TypeName: "self"` (a copy of the calling agent) means in pi. */
const SELF_AGENT_TYPE = "general-purpose";
const MAX_AGENT_DESCRIPTION = 60;

/** agy `invoke_subagent` -> pi `Agent`. Foreground (`run_in_background: false`): agy's call is synchronous and the model
 *  expects the agent's answer as the tool result; an agent file's own run_in_background pin still wins inside pi. */
function agentCall(input: Record<string, unknown>, piTools: ReadonlySet<string>): NativeMapping | undefined {
	if (!piTools.has("Agent")) return undefined;
	const prompt = str(pick(input, "Prompt"))?.trim();
	if (!prompt) return undefined;
	const typeName = str(pick(input, "TypeName", "subagent_type"))?.trim() ?? "";
	const subagentType = typeName === "" || typeName.toLowerCase() === "self" ? SELF_AGENT_TYPE : typeName;
	const role = str(pick(input, "Role", "description"))?.trim();
	// By code point, so an emoji or other astral character is never cut in half.
	const description = Array.from(role || prompt.split(/\s+/).slice(0, 5).join(" ")).slice(0, MAX_AGENT_DESCRIPTION).join("");
	return { name: "Agent", arguments: { subagent_type: subagentType, prompt, description, run_in_background: false } };
}

/** Fail-closed truthiness for flags like `Append` where a false negative would cause data loss. */
function isTruthyFlag(value: unknown): boolean {
	if (value === undefined || value === null || value === false || value === 0) return false;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		return normalized !== "" && normalized !== "false" && normalized !== "0" && normalized !== "no";
	}
	return true;
}

function editHunk(rec: Record<string, unknown>): EditHunk | undefined {
	const oldText = str(pick(rec, "Target", "TargetContent", "OldText", "old_string"));
	const newText = str(pick(rec, "Replacement", "ReplacementContent", "NewText", "new_string"));
	return oldText !== undefined && newText !== undefined ? { oldText, newText } : undefined;
}
/** agy's own keys are PascalCase; accept camel/snake/lower too, case-insensitively. */
function pick(input: Record<string, unknown>, ...keys: string[]): unknown {
	const wanted = new Set(keys.map((key) => key.toLowerCase().replace(/_/g, "")));
	for (const [key, value] of Object.entries(input)) if (wanted.has(key.toLowerCase().replace(/_/g, ""))) return value;
	return undefined;
}

/** pi's shell tool: `bash` on most setups, `powershell` on Windows pi builds that register it instead. */
function shellTool(piTools: ReadonlySet<string>): string | undefined {
	for (const name of ["bash", "powershell", "shell", "run_command", "exec"]) if (piTools.has(name)) return name;
	return undefined;
}

function normPath(p: string): string {
	const unified = p.replace(/\\/g, "/").replace(/\/+$/, "");
	return process.platform === "win32" ? unified.toLowerCase() : unified;
}

/**
 * Map a native agy tool call to a pi tool call, or return undefined when pi has no counterpart (or the counterpart is
 * not in this session's tool set, or the arguments are unusable). A native name that is itself a pi tool name passes
 * through unchanged with its arguments (the 0.4.6 behaviour).
 */
export function mapNativeCall(
	nativeName: string,
	rawInput: unknown,
	piTools: ReadonlySet<string>,
	workDir?: string,
	piCwd: string = process.cwd(),
): NativeMapping | undefined {
	const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? (rawInput as Record<string, unknown>) : {};
	const mapped = mapRaw(nativeName, input, piTools, workDir, piCwd);
	return mapped && workDir ? rebase(mapped, workDir) : mapped;
}

/** agy's default agent believes its workspace is the bridge's private session cwd and sends absolute paths under it. pi
 *  must resolve those against ITS OWN cwd (the user's project), so a path under `workDir` becomes the relative remainder
 *  (the work dir itself becomes "."). Paths elsewhere are left as the model wrote them. Case-insensitive on Windows. */
function rebase(mapped: NativeMapping, workDir: string): NativeMapping {
	const value = mapped.arguments.path;
	if (typeof value !== "string") return mapped;
	const root = normPath(workDir);
	const target = normPath(value);
	if (target !== root && !target.startsWith(`${root}/`)) return mapped;
	const relative = value.replace(/\\/g, "/").slice(root.length).replace(/^\/+/, "") || ".";
	return { ...mapped, arguments: { ...mapped.arguments, path: relative } };
}

function mapRaw(
	nativeName: string,
	input: Record<string, unknown>,
	piTools: ReadonlySet<string>,
	workDir?: string,
	piCwd?: string,
): NativeMapping | undefined {
	if (piTools.has(nativeName)) return { name: nativeName, arguments: input };
	switch (nativeName) {
		case "read_file":
		case "view_file": {
			const path = str(pick(input, "Path", "AbsolutePath", "FilePath", "file_path"));
			if (!path || !piTools.has("read")) return undefined;
			const args: Record<string, unknown> = { path };
			const start = pick(input, "StartLine", "Offset");
			const end = pick(input, "EndLine");
			const limit = pick(input, "Limit");
			if (typeof start === "number" && start > 0) args.offset = start;
			if (typeof limit === "number" && limit > 0) {
				args.limit = limit;
			} else if (typeof start === "number" && typeof end === "number" && end >= start) {
				args.limit = end - start + 1;
			} else if (start === undefined && typeof end === "number" && end > 0) {
				args.offset = 1;
				args.limit = end;
			}
			return { name: "read", arguments: args };
		}
		case "write_file":
		case "write_to_file": {
			// pi's write tool overwrites; never turn an append request into a destructive overwrite.
			if (isTruthyFlag(pick(input, "Append"))) return undefined;
			const path = str(pick(input, "Path", "TargetFile", "FilePath", "file_path"));
			const content = str(pick(input, "Content", "CodeContent", "Text"));
			if (!path || content === undefined || !piTools.has("write")) return undefined;
			return { name: "write", arguments: { path, content } };
		}
		case "edit_file":
		case "replace_file_content": {
			// pi's edit tool requires unique matches; never silently drop a multi-occurrence edit flag.
			if (isTruthyFlag(pick(input, "AllowMultiple", "ReplaceAll"))) return undefined;
			const path = str(pick(input, "Path", "TargetFile", "FilePath", "file_path"));
			if (!path || !piTools.has("edit")) return undefined;
			const rawEdits = pick(input, "Edits");
			if (Array.isArray(rawEdits) && rawEdits.length > 0) {
				// Non-empty Edits takes precedence over top-level Target/Replacement (matches edit_file schema).
				const edits: EditHunk[] = [];
				for (const item of rawEdits) {
					if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
					const hunk = editHunk(item as Record<string, unknown>);
					if (!hunk) return undefined;
					edits.push(hunk);
				}
				return { name: "edit", arguments: { path, edits } };
			}
			if (rawEdits !== undefined && rawEdits !== null && !Array.isArray(rawEdits)) return undefined;
			const single = editHunk(input);
			if (!single) return undefined;
			return { name: "edit", arguments: { path, edits: [single] } };
		}
		case "run_command": {
			const command = str(pick(input, "CommandLine", "Command"));
			const shell = shellTool(piTools);
			if (!command || !shell) return undefined;
			// Allow empty, ".", agy's private workDir, or pi's own cwd (advertised in pi's system prompt);
			// fail closed on any other Cwd so we never silently execute a command in the wrong directory.
			const cwd = str(pick(input, "Cwd", "WorkingDirectory"))?.trim();
			if (cwd && cwd !== "." && cwd !== "./") {
				const normalized = normPath(cwd);
				const matchesWork = Boolean(workDir) && normalized === normPath(workDir as string);
				const matchesPiCwd = Boolean(piCwd) && normalized === normPath(piCwd as string);
				if (!matchesWork && !matchesPiCwd) return undefined;
			}
			return { name: shell, arguments: { command } };
		}
		case "list_dir": {
			const path = str(pick(input, "DirectoryPath", "Path"));
			if (!piTools.has("ls")) return undefined;
			return { name: "ls", arguments: path ? { path } : {} };
		}
		case "grep_search": {
			const pattern = str(pick(input, "Query", "Pattern"));
			if (!pattern || !piTools.has("grep")) return undefined;
			const path = str(pick(input, "SearchPath", "Path"));
			return { name: "grep", arguments: path ? { pattern, path } : { pattern } };
		}
		case "find_by_name": {
			const pattern = str(pick(input, "Pattern"));
			if (!pattern || !piTools.has("find")) return undefined;
			const path = str(pick(input, "SearchDirectory", "Path"));
			return { name: "find", arguments: path ? { pattern, path } : { pattern } };
		}
		case "invoke_subagent":
			return agentCall(input, piTools);
		default:
			return undefined;
	}
}

/** Native tools agy asks permission for before running them, under the bridge's strict settings (recorded on agy 1.5.20
 *  and 1.6.4). The bridge refuses each request, so waiting a moment for more of these calls lets nothing run. */
const ASKING_TOOLS: ReadonlySet<string> = new Set(["read_file", "view_file", "write_file", "write_to_file", "edit_file", "replace_file_content", "run_command"]);

export function asksPermission(nativeName: string): boolean {
	return ASKING_TOOLS.has(nativeName);
}

/** Permission-free agy orchestration built-ins that must never run silently inside `agy` in a normal Pi session. */
const BLOCKED_ORCHESTRATION_TOOLS: ReadonlySet<string> = new Set([
	"define_subagent",
	"manage_subagents",
	"swarm",
	"run_workflow",
	"send_message",
	"manage_task",
	"schedule",
]);

/** True when an agy native orchestration tool must be cancelled on announcement: it is one of the blocked built-ins
 *  and pi does not explicitly advertise a tool with that exact name in this session. */
export function isBlockedOrchestrationTool(name: string, piTools: ReadonlySet<string> = new Set()): boolean {
	return BLOCKED_ORCHESTRATION_TOOLS.has(name) && !piTools.has(name);
}

/** One line for the tool protocol: why agy's own tools must not be used here (the default agent still lists them). */
export const NATIVE_TOOLS_NOTE =
	"- Your built-in functions (read_file, write_file, edit_file, run_command, search_web, invoke_subagent, define_subagent, manage_subagents, manage_task, schedule, run_workflow, swarm, send_message, update_steps, ask_question) are disabled in this session: never call them. Use only the pi tools listed below, through the protocol.\n- To delegate work to a subagent, call pi's Agent tool when it is listed below: pi's agent types exist only there, and invoke_subagent cannot find them.";
