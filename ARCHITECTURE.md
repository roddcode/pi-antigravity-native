# Architecture

`pi-antigravity-native` is a Pi `createProvider` extension backed by Google's official `agy acp` JSON-RPC 2.0 stdio server. Pi owns the agent loop, history, approvals, and tool execution; `agy` is used strictly as the model backend. No turn is ever parked waiting on a Pi tool.

## Component boundaries

| Module | Responsibility |
|---|---|
| `src/index.ts` | Extension entry, `/agy-native` command surface, session lifecycle hooks (`session_start`, `session_shutdown`) |
| `src/provider.ts` | Pi `createProvider` wiring, cheap startup `check`, `fetchModels`, `refreshModels` |
| `src/stream.ts` | Per-turn ACP prompt execution, provider/account route guard that refuses a foreign model before the transcript is read, one request-wide budget covering admission, drain and replay, effective-prompt digest that withholds reuse when a `onPayload` hook rewrote the history, `agent_thought_chunk` → `thinking_*` mapping, tool-call cancellation, `onResponse` telemetry headers |
| `src/tool-protocol.ts` | Chunk-invariant `<pi_tool_call>` streaming parser, untrusted tool-output backtick fencing, cycle/BigInt-safe JSON |
| `src/native-tools.ts` | Translates `agy` default-agent tool calls (`read_file`, `write_file`, `edit_file`, `run_command`, etc.) into native Pi tool calls |
| `src/session-pool.ts` | Shared `agy acp` process lifecycle, warm session reuse (LRU pool up to 8 sessions), SQLite `session/resume`, idle reaper |
| `src/conversation-lock.ts` | Cross-process exclusive lock files (`<id>.lock`) with stale-PID takeover guard |
| `src/conversation-store.ts` | Read-only `node:sqlite` inspection of `agy` step counts and silent backend retry detection |
| `src/quota.ts` | Subscription quota from the free `agy usage --json` (default Google account only; an extra account or an API-key account reports unavailable), contract-domain fraction validation without clamping, newest-initiation cache ordering, in-flight deduplication, `onResponse` headers |
| `src/doctor.ts` | Sanitized diagnostics with host detection (`Pi`, `Gentle Shell`, `Gentle Shell Desktop RPC`), the sign-in method in effect, and home-path redaction for both stored paths and free text (a failed handshake, agy's stderr tail) |
| `src/acp/*` | NDJSON JSON-RPC transport, per-frame size guard in both directions (32 MiB per JSON-RPC frame, not a cap on a turn's accumulated output or on total memory), Windows `taskkill /T` and POSIX process-group teardown, isolated staging dir (`toolPermission: "strict"`) |
| `src/account-manager.ts`, `src/accounts.ts` | Multi-account isolation (`agy-<alias>`), identity verification, optional Gemini API-key mode |
| `src/ui/menu.ts`, `src/ui/panel.ts` | TUI overlay with automatic `ui.select`/`ui.input`/`ui.confirm` fallback for RPC/headless hosts |
| `compat/*` | Free drift probe (`compat/probe-cli.ts`), committed `agy` baselines, version matrix (`compat/matrix.json`) |

## Request & tool lifecycle (`nothing parked`)

1. Pi calls `streamAgy(model, context, options)`.
2. `src/transcript.ts` splits `[system, tools] | history | latest` and computes a SHA-256 hash chain.
3. `src/session-pool.ts` reuses a warm ACP session **only** when the hash chain extends the session's exact prefix and the previous turn ended cleanly (`end_turn` or our own tool-call cancel). A turn whose prompt reached ACP changed by a `onPayload` hook is not pooled at all: its digest no longer matches the transcript it would be reused for, and its Pi resume record is dropped. Otherwise it creates a fresh session (`session/new` without `--agent` or `systemPrompt.append`).
4. `agy acp` streams `agent_thought_chunk` (→ Pi `thinking_start`/`thinking_delta`/`thinking_end`) and `agent_message_chunk` (→ `ToolCallStreamParser` → Pi `text_*` or `toolCall`).
5. On the first complete `<pi_tool_call>` block (or a mapped native `agy` tool call), the bridge sends `session/cancel`, finishes the Pi stream with `stopReason: "toolUse"`, and returns the session to the pool (`idle`).
6. Pi executes the tool with its own permissions and calls `streamAgy` again with the `toolResult`; the pooled session continues with only the new suffix.

## Invariants & enforcement

| Invariant | Enforcement mechanism | Reference |
|---|---|---|
| Tool-call parsing is chunk-invariant and never throws on malformed JSON | Deterministic split-position & malformed-JSON unit tests | `tests/tool-protocol.test.ts` |
| Native `agy` tool calls map to active Pi tools and rebase bridge workDir paths | Unit tests + strict `toolPermission` deny-all fence | `tests/native-tools.test.ts`, `src/acp/connection.ts` |
| Nothing is parked during Pi tool execution (no 180s MCP timeout / no `tool-result-no-active-turn` race) | Integration test verifying `busy === 0`, `idle === 1` after `toolUse` + clean continuation | `tests/acp-integration.test.ts` |
| Thinking streams via native Pi `thinking_*` events without synthetic tool-noise blocks | Integration test asserting `thinking_start/delta/end` from `agent_thought_chunk`, plus a conformance test on the whole ordered, paired sequence (`start`, `thinking_*`, `text_*`, `done`) | `tests/acp-integration.test.ts`, `tests/gentle-conformance.test.ts` |
| User abort mid-reasoning cancels cleanly and never poisons the next turn | Adversarial integration test with `AbortController` | `tests/acp-integration.test.ts` |
| ACP process death mid-turn surfaces an explicit error and recovers on the next turn | Adversarial integration test (`process.exit(42)`) | `tests/acp-integration.test.ts` |
| Concurrent tabs/sessions stay isolated in distinct ACP sessions | Concurrent dual-session integration test | `tests/acp-integration.test.ts` |
| Stale-PID lock takeover yields strictly one winner; atomic writes never corrupt JSON | Concurrency & atomic-write unit tests | `tests/conversation-lock.test.ts` |
| Quota reporting never fabricates percentages and maps Gemini vs Claude buckets accurately | Unit tests + `source: "reported"` contract; fractions outside `[0, 1]` are rejected, never clamped, and a malformed or out-of-domain `agy usage --json` answer makes the Gentle usage source answer `undefined` instead of re-serving the previous numbers | `tests/quota.test.ts`, `tests/gentle-conformance.test.ts`, `src/quota.ts` |
| A quota source answers only for the sign-in mode it was emitted for, and an obsolete one stops answering | Extension tests across Google → API key → Google with an in-flight query | `tests/quota-source.test.ts`, `src/index.ts` |
| A slower older query never overwrites a newer quota snapshot | Unit tests on cache write ordering | `tests/quota.test.ts`, `src/quota.ts` |
| A conversation whose prompt a `onPayload` hook rewrote is never pooled or resumed as that transcript | Integration test with a mutating `onPayload` hook | `tests/acp-integration.test.ts`, `src/stream.ts` |
| A request's budget covers pool admission, drain wait and replay parts | Deterministic deadline tests with a wedged peer still running | `tests/acp-integration.test.ts`, `src/session-pool.ts` |
| Diagnostics redact user home paths before display | Unit tests on `sanitizePath`, `sanitizeText` and `detectHost`, plus a failed handshake and a stderr tail that both carry the home path | `tests/doctor.test.ts`, `src/doctor.ts` |
| The usage source Gentle Shell consumes keeps the host's descriptor contract (`schema`, provider id pattern, `fetch`, `pendingNote`) and re-reads agy on every fetch | Conformance tests against the `gentle-pi 5.1.0` contract: descriptor acceptance, exactly the typed `ProviderUsage` fields, and a second fetch that reflects the new payload | `tests/gentle-conformance.test.ts`, `src/quota.ts` |
| Models registered before the first handshake belong to the account that registered them | Conformance test on the static fallback list for the default account and an extra account (`agy`/`agy-acp` vs `agy-work`/`agy-acp-work`) and on the sign-in surface (subscription vs billed key) | `tests/gentle-conformance.test.ts`, `src/provider.ts` |
| Live `agy` protocol compatibility is verified without burning quota | Free drift probe against committed baseline (`agy-1.5.27.json`) | `compat/probe-cli.ts`, `compat/matrix.json` |

## Known gaps

- **Usage-source registration in the doctor:** which `gentle-pi:usage-source/v1` descriptors this extension actually emitted lives in `src/index.ts` (`activeSources`, `hydrated`), and `buildDoctor` receives only the runtime. The report therefore states the sign-in method and its quota addressability, not registration health (GAP).
- **Last ACP error in the doctor:** `AcpProcess.lastError` is not exposed by `SessionPool.status()`, so the report can show the last handshake failure and agy's stderr tail, both sanitized, but not a turn-level failure that happened while the handshake was fine (GAP).
- **Gentle Shell version in the doctor:** no host declares a version to extensions. `GENTLE_SHELL_VERSION` is read as a detection flag only (`gentle-pi 5.1.0` never sets it), so the report names the host surface without a version.
- **Wedged tool cancel:** when `agy` ignores `session/cancel` past the grace period, Pi still receives `toolUse`, and the bridge discards the affected session. The shared process stops accepting work and retires after already-running turns finish. A new request spends its own `timeoutMs` budget on that wait and, when the budget expires, sends nothing and cancels nobody. This behavior is verified with fake ACP, not a live `agy` cancel.
- **Conversation-store step check:** `checkConversation` compares a `COUNT(*)` against `WHERE idx >= ?`, which is only correct for a dense, zero-based `idx`. A `<sessionId>.db` fixture now exercises the shape the bridge relies on, but nothing proves agy keeps `idx` dense in every version (GAP).
- **Command-looking prompt text:** user prose that mentions an agy command (for example `` `/logout` ``) reaches ACP verbatim; `tests/acp-integration.test.ts` pins that this side neither inserts a zero-width character nor rewrites the block. Whether `agy` would act on such a line is unproven, because it needs a live signed-in agy; the neutralization Zac applies is therefore not adopted yet.
- **API-key post-start proof:** API-key mode checks that `gemini-api-key` is advertised and accepted, not that the key, rather than the keyring login, served the process.
- **Resume and maintenance coverage:** the integration suite runs with `PI_AGY_RESUME=0` except for the record-drop regression. It does not exercise cross-process `session/resume`, conversation recording, the idle reaper, TTL trimming or startup pruning. The prune throttle and failed-walk cleanup do have focused tests (`tests/prune.test.ts`).
- **POSIX teardown:** process-group teardown is wired and unit-tested on Windows; the real descendant kill is not executed here and depends on CI.
- **Post-mutation disconnect:** `streamAgy` never replays a prompt after `toolUse` or partial execution, and there is no dedicated automated test for a disconnect immediately after a mutating tool call.
- **Standalone Pi live run:** live verification has been run on Gentle Shell (CLI/Desktop); standalone Pi (`1.7.x` / `1.8.x`) live verification is still pending (see [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)).

## Upgrading `agy` baselines

When `agy` updates, run `node compat/probe-cli.ts`:
- Exit `0`: identical to baseline.
- Exit `1`: additive changes only. Inspect output, run `node compat/probe-cli.ts --record`, and add the version to `compat/matrix.json`.
- Exit `2`: breaking drift. Update `src/compat/features.ts` and affected modules before recording.

For security boundaries and credential handling, see [SECURITY.md](SECURITY.md).
