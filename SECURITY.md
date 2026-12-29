# Security

Trust boundaries, credential handling, execution limits, and diagnostic redaction for `@roddcode/pi-antigravity-native`.

## Threat model

`pi-antigravity-native` uses Google's local `agy` binary. It exchanges JSON-RPC messages over stdio with `agy acp` and forwards model output into Pi Coding Agent. It queries subscription quota with `agy usage --json` for the default account and with `/usage` in an extra account's own process.

Primary risks:
1. **Unintended native tool execution by `agy`:** `agy` ships with built-in file and shell tools.
2. **Prompt injection via tool output:** Malicious file contents or command output could try to forge `<pi_tool_call>` tags.
3. **Credential leakage or cross-account spending:** Exported `GEMINI_API_KEY` variables or misrouted multi-account tokens could silently bill the wrong account.
4. **Secret or path leakage in diagnostics/logs:** Sharing `/agy-native doctor` output could expose usernames, emails, or tokens.
5. **Prompt routed into `agy`'s control plane:** leading-slash user input sent as a text block can be interpreted by `agy`'s own slash commands instead of reaching the model.
6. **Untrusted web content and quota spend through `google_search`:** queries go to Google through `agy`'s native `search_web` using the default account's Antigravity quota, and the returned answer and links are untrusted content.
7. **File access through `generate_image`:** the active model chooses the output path and the reference images, and references are sent to Google.

## Controls & boundaries

### 1. Authentication & secrets
- **Default account:** Relies on `agy`'s own OS keyring / CLI sign-in. This package never reads, decrypts, stores, or transmits Google OAuth credentials.
- **Environment scrubbing:** `GEMINI_API_KEY` and `GOOGLE_API_KEY` are stripped from every Google-login `agy` process (`withoutApiKeys` in `src/accounts.ts`, `cleanEnv` in `src/quota.ts`).
- **Explicit API-key mode:** Only when a user explicitly configures a key via `/agy-native apikey` is it stored in a user-only file inside that account's isolated `gemini-apikey/` directory and never logged.
- **Stream routing guard:** The bridge rejects requests unless both the model's provider and API IDs match the runtime's account. It checks before reading the request context or acquiring an ACP session. The check cannot distinguish registrations that use identical IDs.
- **Quota scope:** `agy usage --json` describes only the default Google account. An extra Google account is read with `/usage` inside its own `agy acp` process, after the identity guard below has proved which account that process serves. The cache is keyed by account and sign-in mode, and an API-key account reports quota as unavailable. The bridge does not pool or rotate accounts. The published usage source is registered after the stored sign-in mode is read and re-checks the live identity before and after each fetch, so a source that became obsolete answers nothing. Values outside the source's `[0, 1]` domain are rejected, never clamped into a plausible-looking quota.
- **Multi-account identity guard:** Extra accounts verify `agy`'s startup log confirms file-based token storage and the expected email before serving any turn (fail-closed).

### 2. Native tool permission fence
- Isolated `--gemini-dir` settings (`src/acp/staging.ts`) set `toolPermission: "strict"` and `agentMode: ""` so `agy` asks before every file or command tool.
- The ACP client declares no file or terminal capabilities and never approves any permission request: it answers with a reject option on every active turn and withholds its reply only when `session/cancel` is already in flight for that session so `agy`'s cancel abandons the pending request cleanly (`src/acp/connection.ts`, `NO_REPLY` in `src/acp/jsonrpc.ts`).
- Intercepted calls are translated into Pi `toolCall`s (`src/native-tools.ts`) so **Pi's own permission gates** remain the sole execution authority.
- **Permission-free orchestration tools:** `define_subagent`, `manage_subagents`, `swarm`, `run_workflow`, `send_message`, `manage_task` and `schedule` are cancelled immediately when `agy` announces a `tool_call`, and the session is discarded (`reusable: false`, resume record dropped) so it is never pooled or resumed. If Pi explicitly advertises a tool with the same name, the call is not blocked and maps to that Pi tool instead, where Pi's own approval gates apply.
- **Known limitation:** ACP offers no pre-tool hook without `--agent`, so cancellation of a permission-free tool is best-effort once `agy` announces the call: the announcement itself is not prevented. The optional `google_search` tool intentionally uses `search_web` for one-shot searches, and `generate_image` uses `invoke_subagent` in its own one-shot session; both cancel on any other native tool and remain isolated from normal sessions. The tool protocol also instructs the model not to call other permission-free native tools (for example `invoke_subagent`) during normal conversation.

### 3. Untrusted tool output framing
- Tool results returned to the model are wrapped in a code fence strictly longer than any backtick run inside the output, with sanitized attributes (`src/tool-protocol.ts`), preventing forged result boundaries.
- Outer Markdown code fences are tracked outside open `<pi_tool_call>` blocks: a line starting with 0 to 3 spaces followed by 3 or more identical backticks or tildes opens a fence, and text is emitted without matching `<pi_tool_call>` markers until a matching closing fence line (0 to 3 spaces, at least the opening run of the same character, optional trailing whitespace to a newline) or end of stream. Examples in fenced `xml` or plain blocks, including the bare-tag `{name, arguments}` envelope and chunk-split input, stay ordinary text. Inline backticks on the same line do not trigger fence mode, and fenced JSON inside a real `<pi_tool_call>` block still parses normally.
- **Residual boundary:** an unclosed outer fence, a non-fenced prose example, or a fence malformed enough not to match the closing rule is still parsed as a call; Pi's approval gates remain the execution backstop.

### 4. Prompt data plane vs agy control plane
- `agy acp` advertises its own slash commands (`available_commands_update`); on `agy 1.6.4` this is 14 commands even with `--include-default-customizations=false`. A leading slash command sent in a `{ type: "text" }` block can be intercepted by `agy` as control-plane input instead of reaching the model (for example, bare `/usage` returned quota Markdown at 0 tokens).
- When the handshake advertises `promptCapabilities.embeddedContext` and the final prompt text matches `/^\s*\//`, `src/stream.ts` sends the exact text as native ACP `{ type: "resource", resource: { uri, mimeType: "text/plain", text } }` blocks (`pi://user-message.txt`, with `?part=N` for additional chunks). On `agy 1.6.4` these blocks stay in the data plane on cold and warm turns and reach the model verbatim.
- The routing never inserts zero-width characters, escaping, prefixes, or modifications to user bytes.
- **Residual boundary:** when `promptCapabilities.embeddedContext` is false or unavailable, leading-slash prompt text falls back to `{ type: "text" }` verbatim, and `agy`'s own slash-command dispatch on that input is outside the bridge's control. Prose containing mid-sentence slash text also stays in `{ type: "text" }` blocks.

### 5. Optional `google_search` tool
- Off by default and not exposed to the model while off; `/agy-native search on|off` persists the choice under the bridge home and applies it at once. A conflicting `google_search` from another extension fails enabling readably instead of crashing startup.
- Queries go to Google through `agy`'s native `search_web` on the default account's existing pool and process. Each call uses a fresh one-shot default-agent session with no Pi history or system prompt, and the bridge makes no extra network requests. Source links (`https://vertexaisearch.cloud.google.com/grounding-api-redirect/...`) are kept as returned.
- Search results are untrusted web content: output is bounded and framed as untrusted data in the tool result, never executed. A result is returned only after a completed `search_web` call was observed; other native tool attempts are not executed by Pi, and the ACP permission policy never approves a permission request (rejected on active turns, reply withheld while a cancel is in flight).
- Abort cancels the ACP turn promptly, a bounded total timeout applies, and quota, auth or missing-`agy` failures surface as readable errors without retry. In-process subagent children return early from the extension (`PI_SUBAGENT_CHILD`), so the tool is registered by the parent extension instance only.

### 6. Optional `generate_image` tool
- Off by default and not exposed to the model while off; `/agy-native images on|off` persists the choice.
- **Writes** stay inside the project: a path that leaves it, directly or through a link, is refused, and the folder is checked again right before writing. Windows network paths and file streams (`name:stream`) are refused too. Files are created exclusively, so an existing one is never replaced, and the extension follows the real format.
- **Reads:** a reference can be any local file the user account can read, like Pi's own `read` tool, but only when its bytes are a PNG, JPEG or WebP image of at most 10 MB. It is sent to Google. `agy` receives a private copy, deleted when the call ends.
- The ACP permission policy stays reject-only. Any native tool other than `agy`'s image subagent cancels the call.
- The description travels as one quoted line, marked as content, so copied text cannot add a reference or an instruction line. `agy` does not report what its image subagent passes to the image model, so this is a mitigation and not a guarantee.
- The image is taken from the session's own artifact folder, never from a path written by the model.

### 7. Process & filesystem hygiene
- All child processes are spawned with `shell: false` (no shell injection).
- Process-tree teardown uses identity-checked `System32\taskkill.exe` on Windows and process-group signals on POSIX (`src/acp/process-tree.ts`).
- Diagnostics (`src/doctor.ts`) mask emails (`maskEmail`) and redact the user's home directory prefix (`sanitizePath`).

## Reporting vulnerabilities

Report security issues privately via [GitHub Security Advisories](https://github.com/roddcode/pi-antigravity-native/security/advisories/new). Do not open public issues containing live tokens, logs, or private prompts.
