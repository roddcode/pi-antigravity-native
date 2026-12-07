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
// Pure: no I/O. A native tool with no pi counterpart (search_web, invoke_subagent, manage_task, swarm, ...) maps to
// nothing; agy runs only those that need no permission, and the bridge's prompt tells the model not to use them.

export interface NativeMapping {
	/** The pi tool to call. */
	name: string;
	arguments: Record<string, unknown>;
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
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

/**
 * Map a native agy tool call to a pi tool call, or return undefined when pi has no counterpart (or the counterpart is
 * not in this session's tool set, or the arguments are unusable). A native name that is itself a pi tool name passes
 * through unchanged with its arguments (the 0.4.6 behaviour).
 */
export function mapNativeCall(nativeName: string, rawInput: unknown, piTools: ReadonlySet<string>, workDir?: string): NativeMapping | undefined {
	const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? (rawInput as Record<string, unknown>) : {};
	const mapped = mapRaw(nativeName, input, piTools);
	return mapped && workDir ? rebase(mapped, workDir) : mapped;
}

/** agy's default agent believes its workspace is the bridge's private session cwd and sends absolute paths under it. pi
 *  must resolve those against ITS OWN cwd (the user's project), so a path under `workDir` becomes the relative remainder
 *  (the work dir itself becomes "."). Paths elsewhere are left as the model wrote them. Case-insensitive on Windows. */
function rebase(mapped: NativeMapping, workDir: string): NativeMapping {
	const value = mapped.arguments.path;
	if (typeof value !== "string") return mapped;
	const norm = (p: string): string => {
		const unified = p.replace(/\\/g, "/").replace(/\/+$/, "");
		return process.platform === "win32" ? unified.toLowerCase() : unified;
	};
	const root = norm(workDir);
	const target = norm(value);
	if (target !== root && !target.startsWith(`${root}/`)) return mapped;
	const relative = value.replace(/\\/g, "/").slice(root.length).replace(/^\/+/, "") || ".";
	return { ...mapped, arguments: { ...mapped.arguments, path: relative } };
}

function mapRaw(nativeName: string, input: Record<string, unknown>, piTools: ReadonlySet<string>): NativeMapping | undefined {
	if (piTools.has(nativeName)) return { name: nativeName, arguments: input };
	switch (nativeName) {
		case "read_file":
		case "view_file": {
			const path = str(pick(input, "Path", "AbsolutePath", "FilePath", "file_path"));
			if (!path || !piTools.has("read")) return undefined;
			const args: Record<string, unknown> = { path };
			const start = pick(input, "StartLine", "Offset");
			const end = pick(input, "EndLine");
			if (typeof start === "number" && start > 0) args.offset = start;
			if (typeof start === "number" && typeof end === "number" && end >= start) args.limit = end - start + 1;
			return { name: "read", arguments: args };
		}
		case "write_file":
		case "write_to_file": {
			const path = str(pick(input, "Path", "TargetFile", "FilePath", "file_path"));
			const content = str(pick(input, "Content", "CodeContent", "Text"));
			if (!path || content === undefined || !piTools.has("write")) return undefined;
			return { name: "write", arguments: { path, content } };
		}
		case "edit_file":
		case "replace_file_content": {
			const path = str(pick(input, "Path", "TargetFile", "FilePath", "file_path"));
			const oldText = str(pick(input, "Target", "TargetContent", "OldText", "old_string"));
			const newText = str(pick(input, "Replacement", "ReplacementContent", "NewText", "new_string"));
			if (!path || oldText === undefined || newText === undefined || !piTools.has("edit")) return undefined;
			return { name: "edit", arguments: { path, edits: [{ oldText, newText }] } };
		}
		case "run_command": {
			const command = str(pick(input, "CommandLine", "Command"));
			const shell = shellTool(piTools);
			if (!command || !shell) return undefined;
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
		default:
			return undefined;
	}
}

/** One line for the tool protocol: why agy's own tools must not be used here (the default agent still lists them). */
export const NATIVE_TOOLS_NOTE =
	"- Your built-in functions (read_file, write_file, edit_file, run_command, search_web, invoke_subagent, define_subagent, manage_subagents, manage_task, schedule, run_workflow, swarm, send_message, update_steps, ask_question) are disabled in this session: never call them. Use only the pi tools listed below, through the protocol.";
