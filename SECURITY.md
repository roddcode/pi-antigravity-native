# Security

Trust boundaries, credential handling, execution limits, and diagnostic redaction for `@roddcode/pi-antigravity-native`.

## Threat model

`pi-antigravity-native` uses Google's local `agy` binary. It exchanges JSON-RPC messages over stdio with `agy acp` and forwards model output into Pi Coding Agent. It queries default-account subscription quota separately with `agy usage --json`.

Primary risks:
1. **Unintended native tool execution by `agy`:** `agy` ships with built-in file and shell tools.
2. **Prompt injection via tool output:** Malicious file contents or command output could try to forge `<pi_tool_call>` tags.
3. **Credential leakage or cross-account spending:** Exported `GEMINI_API_KEY` variables or misrouted multi-account tokens could silently bill the wrong account.
4. **Secret or path leakage in diagnostics/logs:** Sharing `/agy-native doctor` output could expose usernames, emails, or tokens.
5. **Prompt routed into `agy`'s control plane:** leading-slash user input sent as a text block can be interpreted by `agy`'s own slash commands instead of reaching the model.

## Controls & boundaries

### 1. Authentication & secrets
- **Default account:** Relies on `agy`'s own OS keyring / CLI sign-in. This package never reads, decrypts, stores, or transmits Google OAuth credentials.
- **Environment scrubbing:** `GEMINI_API_KEY` and `GOOGLE_API_KEY` are stripped from every Google-login `agy` process (`withoutApiKeys` in `src/accounts.ts`, `cleanEnv` in `src/quota.ts`).
- **Explicit API-key mode:** Only when a user explicitly configures a key via `/agy-native apikey` is it stored in a user-only file inside that account's isolated `gemini-apikey/` directory and never logged.
- **Stream routing guard:** The bridge rejects requests unless both the model's provider and API IDs match the runtime's account. It checks before reading the request context or acquiring an ACP session. The check cannot distinguish registrations that use identical IDs.
- **Quota scope:** Subscription quota is reported only for the account `agy usage --json` can address, the default account in Google sign-in mode, and the cache is keyed by account and sign-in mode. An extra account or an API-key account reports quota as unavailable instead of showing the machine's default login. The published usage source is registered after the stored sign-in mode is read and re-checks the live identity before and after each fetch, so a source that became obsolete answers nothing. Values outside the source's `[0, 1]` domain are rejected, never clamped into a plausible-looking quota.
- **Multi-account identity guard:** Extra accounts verify `agy`'s startup log confirms file-based token storage and the expected email before serving any turn (fail-closed).

### 2. Native tool permission fence
- Isolated `--gemini-dir` settings (`src/acp/staging.ts`) set `toolPermission: "strict"` and `agentMode: ""` so `agy` asks before every file or command tool.
- The ACP client declares no file or terminal capabilities and answers every `session/request_permission` with a reject option (`src/acp/connection.ts`).
- Intercepted calls are translated into Pi `toolCall`s (`src/native-tools.ts`) so **Pi's own permission gates** remain the sole execution authority.
- **Known limitation:** `agy` built-in tools that do not request permission (e.g., `search_web`, `invoke_subagent`) cannot be blocked at the ACP permission hook; the tool protocol instructs the model not to call them.

### 3. Untrusted tool output framing
- Tool results returned to the model are wrapped in a code fence strictly longer than any backtick run inside the output, with sanitized attributes (`src/tool-protocol.ts`), preventing forged result boundaries.
- A `<pi_tool_call>` block inside a Markdown code fence is still parsed as a call; Pi's approval gates act as the execution backstop.

### 4. Prompt data plane vs agy control plane
- `agy acp` advertises its own slash commands (`available_commands_update`); on `agy 1.6.4` this is 14 commands even with `--include-default-customizations=false`. A leading slash command sent in a `{ type: "text" }` block can be intercepted by `agy` as control-plane input instead of reaching the model (for example, bare `/usage` returned quota Markdown at 0 tokens).
- When the handshake advertises `promptCapabilities.embeddedContext` and the final prompt text matches `/^\s*\//`, `src/stream.ts` sends the exact text as native ACP `{ type: "resource", resource: { uri, mimeType: "text/plain", text } }` blocks (`pi://user-message.txt`, with `?part=N` for additional chunks). On `agy 1.6.4` these blocks stay in the data plane on cold and warm turns and reach the model verbatim.
- The routing never inserts zero-width characters, escaping, prefixes, or modifications to user bytes.
- **Residual boundary:** when `promptCapabilities.embeddedContext` is false or unavailable, leading-slash prompt text falls back to `{ type: "text" }` verbatim, and `agy`'s own slash-command dispatch on that input is outside the bridge's control. Prose containing mid-sentence slash text also stays in `{ type: "text" }` blocks.

### 5. Process & filesystem hygiene
- All child processes are spawned with `shell: false` (no shell injection).
- Process-tree teardown uses identity-checked `System32\taskkill.exe` on Windows and process-group signals on POSIX (`src/acp/process-tree.ts`).
- Diagnostics (`src/doctor.ts`) mask emails (`maskEmail`) and redact the user's home directory prefix (`sanitizePath`).

## Reporting vulnerabilities

Report security issues privately via [GitHub Security Advisories](https://github.com/roddcode/pi-antigravity-native/security/advisories/new). Do not open public issues containing live tokens, logs, or private prompts.
