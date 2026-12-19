# Architecture

`pi-antigravity-native` is a Pi `createProvider` extension backed by Google's official `agy acp` JSON-RPC 2.0 stdio server. Pi owns the agent loop, history, approvals, and tool execution; `agy` is used strictly as the model backend. No turn is ever parked waiting on a Pi tool.

## Component boundaries

| Module | Responsibility |
|---|---|
| `src/index.ts` | Extension entry, `/agy-native` command surface, session lifecycle hooks (`session_start`, `session_shutdown`) |
| `src/provider.ts` | Pi `createProvider` wiring, cheap startup `check`, `fetchModels`/`refreshModels` with discovery-only catalogs (no static models) |
| `src/model-catalog.ts` | Describes models, levels and thinking maps from the ACP `session/new` handshake; no static catalog |
| `src/stream.ts` | Per-turn ACP prompt execution, provider/account route guard that refuses a foreign model before the transcript is read, one request-wide budget covering admission, drain and replay, effective-prompt digest that withholds reuse when a `onPayload` hook rewrote the history, `agent_thought_chunk` → `thinking_*` mapping, tool-call cancellation preserving the ACP `toolCallId`, `onResponse` telemetry headers |
| `src/tool-protocol.ts` | Chunk-invariant `<pi_tool_call>` streaming parser, untrusted tool-output backtick fencing, cycle/BigInt-safe JSON |
| `src/native-tools.ts` | Translates `agy` default-agent tool calls (`read_file`, `write_file`, `edit_file`, `run_command`, etc.) into native Pi tool calls |
| `src/session-pool.ts` | Shared `agy acp` process lifecycle, warm session reuse (LRU pool up to 8 sessions), SQLite `session/resume`, `session/fork` reuse of an idle prefix across Pi sessions when advertised, idle reaper |
| `src/conversation-lock.ts` | Cross-process exclusive lock files (`<id>.lock`) with stale-PID takeover guard |
| `src/conversation-store.ts` | Read-only `node:sqlite` inspection of `agy` step counts and silent backend retry detection |
| `src/quota.ts` | Subscription quota from the free `agy usage --json` (default Google account only; an extra account or an API-key account reports unavailable), contract-domain fraction validation without clamping, newest-initiation cache ordering, in-flight deduplication, `onResponse` headers |
| `src/doctor.ts` | Sanitized diagnostics with host detection (`Pi`, `Gentle Shell`, `Gentle Shell Desktop RPC`), the sign-in method in effect, and home-path redaction for both stored paths and free text (a failed handshake, agy's stderr tail) |
| `src/acp/*` | NDJSON JSON-RPC transport, bounded in-order buffer for `session/update` notifications that arrive before their listener, per-frame size guard in both directions (32 MiB per JSON-RPC frame, not a cap on a turn's accumulated output or on total memory), Windows `taskkill /T` and POSIX process-group teardown, isolated staging dir (`toolPermission: "strict"`) |
| `src/account-manager.ts`, `src/accounts.ts` | Multi-account isolation (`agy-<alias>`), identity verification, optional Gemini API-key mode |
| `src/ui/menu.ts`, `src/ui/panel.ts` | TUI overlay with automatic `ui.select`/`ui.input`/`ui.confirm` fallback for RPC/headless hosts |
| `compat/*` | Free drift probe (`compat/probe-cli.ts`), committed `agy` baselines, version matrix (`compat/matrix.json`) |

## Request & tool lifecycle (`nothing parked`)

1. Pi calls `streamAgy(model, context, options)`.
2. `src/transcript.ts` splits `[system, tools] | history | latest` and computes a SHA-256 hash chain.
3. `src/session-pool.ts` reuses a warm ACP session **only** when the hash chain extends the session's exact prefix and the previous turn ended cleanly (`end_turn` or our own tool-call cancel). A turn whose prompt reached ACP changed by a `onPayload` hook is not pooled at all: its digest no longer matches the transcript it would be reused for, and its Pi resume record is dropped. When another Pi session shares an idle session's exact prefix and the handshake advertises `session/fork`, the pool forks that session instead of replaying history; an unsupported or failed fork falls back to a fresh session (`session/new` without `--agent` or `systemPrompt.append`).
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
| Models and levels come only from the ACP handshake or the host's cached discovery | Fixture from the real `agy 1.6.1` `session/new` derives Helium and says nothing about a removed model; provider starts with cached discovery or none and publishes only discovered models; source assert finds no model catalog | `tests/model-catalog.test.ts`, `tests/gentle-conformance.test.ts`, `src/model-catalog.ts`, `src/provider.ts` |
| Providers for the default account and an extra account keep distinct ids and sign-in surfaces before and after discovery | Conformance test: empty model list before discovery, then exactly the fake peer's models, for `agy`/`agy-acp` and `agy-work`/`agy-acp-work`; API-key mode advertises a billed key | `tests/gentle-conformance.test.ts`, `src/provider.ts` |
| Session updates that arrive with a setup result are delivered to the listener in order | Fake ACP writes `session/new` response and `usage_update` in one chunk; the turn still observes the context window | `tests/protocol-fidelity.test.ts`, `src/acp/connection.ts` |
| A native `agy` tool call keeps its ACP `toolCallId` in the Pi tool call | Fake `tool_call` id `call_native_fixed` reaches `toolcall_end`; `tool_call_update` and unknown fields are ignored | `tests/protocol-fidelity.test.ts`, `src/stream.ts` |
| Unknown session updates and additive fields do not break a turn; required fields stay strict | `session_info_update`, unknown fields and `_meta.turnUsage` are tolerated; missing `stopReason`/`sessionId` still fail | `tests/protocol-fidelity.test.ts`, `tests/features.test.ts`, `src/acp/connection.ts` |
| A forked Pi session reuses an idle ACP prefix only when advertised and linear; a failed fork replays | Fork test: second Pi session reuses prefix without history replay, source stays usable; fork failure replays; absent capability does not fork | `tests/fork-reuse.test.ts`, `src/session-pool.ts` |
| Live `agy` protocol compatibility is verified without burning quota | Free drift probe against committed baseline (`agy-1.6.1.json`); nine live qualification cases passed on `1.6.1` | `compat/probe-cli.ts`, `compat/matrix.json`, `tests/live-qualification.test.ts` |

## Known gaps

- **Usage-source registration in the doctor:** which `gentle-pi:usage-source/v1` descriptors this extension actually emitted lives in `src/index.ts` (`activeSources`, `hydrated`), and `buildDoctor` receives only the runtime. The report therefore states the sign-in method and its quota addressability, not registration health (GAP).
- **Last ACP error in the doctor:** `AcpProcess.lastError` is not exposed by `SessionPool.status()`, so the report can show the last handshake failure and agy's stderr tail, both sanitized, but not a turn-level failure that happened while the handshake was fine (GAP).
- **Gentle Shell version in the doctor:** no host declares a version to extensions. `GENTLE_SHELL_VERSION` is read as a detection flag only (`gentle-pi 5.1.0` never sets it), so the report names the host surface without a version.
- **Wedged tool cancel:** when `agy` ignores `session/cancel` past the grace period, Pi still receives `toolUse`, and the bridge discards the affected session. The shared process stops accepting work and retires after already-running turns finish. A new request spends its own `timeoutMs` budget on that wait and, when the budget expires, sends nothing and cancels nobody. This behavior is verified with fake ACP, not a live `agy` cancel.
- **Conversation-store step check:** `checkConversation` compares a `COUNT(*)` against `WHERE idx >= ?`, which is only correct for a dense, zero-based `idx`. A `<sessionId>.db` fixture now exercises the shape the bridge relies on, but nothing proves agy keeps `idx` dense in every version (GAP).
- **Command-looking prompt text:** user prose that mentions an agy command (for example `` `/logout` ``) reaches ACP verbatim; `tests/acp-integration.test.ts` pins that this side neither inserts a zero-width character nor rewrites the block. Whether `agy` would act on such a line is unproven, because it needs a live signed-in agy; the neutralization Zac applies is therefore not adopted yet.
- **API-key post-start proof:** API-key mode checks that `gemini-api-key` is advertised and accepted, not that the key, rather than the keyring login, served the process.
- **Resume and maintenance coverage:** the qualification suite exercises a real persisted `session/resume` after a process replacement without replay on `agy 1.6.1`. The fake integration suite still runs with `PI_AGY_RESUME=0` except for the record-drop regression; cross-process resume, the idle reaper, TTL trimming and startup pruning remain covered by focused/fake tests rather than live runs.
- **POSIX teardown:** process-group teardown is wired and unit-tested on Windows; the real descendant kill is not executed here and depends on CI.
- **Post-mutation disconnect:** `streamAgy` never replays a prompt after `toolUse` or partial execution, and there is no dedicated automated test for a disconnect immediately after a mutating tool call.
- **Media transport:** Pi `1.8.0` message content carries only text and images (user and tool-result messages alike), while `agy acp` advertises `promptCapabilities.{image,audio,embeddedContext}`. The bridge sends text, image and embedded resource blocks; audio is advertised by `agy` but Pi cannot produce it, and PDF or video are not prompt capabilities here. No bridge-side rendering is required or implemented; multimodal `read_file` in `agy`'s own tool set is not used because native tool calls are mapped to Pi tools. This is a host boundary, not a missing renderer. 
- **Quota source and `/usage`:** `agy acp` advertises `/usage` through `available_commands_update`; a `/usage` prompt spends zero tokens but returns human Markdown (rounded percentages and localized reset times). The structured source remains the free `agy usage --json`, addressable only for the default Google sign-in account.
- **Shared CLI server:** `agy server` and its flags serve the interactive CLI and Agent View. `agy acp --help` exposes no attach flag for the shared server, so the bridge keeps its own single-process session pool.
- **`session/load`:** not used because it replays prior conversation history to the client; `session/resume` reattaches without replay and is the path verified after a restart.
- **`_meta.antigravity.turnUsage`:** `agy 1.6.1` sends token usage both as the top-level `session/prompt` `usage` and under `usage_update._meta.antigravity.turnUsage`. The bridge reads the top-level usage; the nested object is additive and ignored without data loss.
- **Standalone Pi live run:** the live qualification suite runs the extension runtime against real `agy 1.6.1`; a standalone Pi (`1.7.x` / `1.8.x`) host session is still not part of that suite (see [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)).

## Upgrading `agy` baselines

When `agy` updates, run `node compat/probe-cli.ts`:
- Exit `0`: identical to baseline.
- Exit `1`: additive changes only. Inspect output, run `node compat/probe-cli.ts --record`, and add the version to `compat/matrix.json`.
- Exit `2`: breaking drift. Update `src/compat/features.ts` and affected modules before recording.

For security boundaries and credential handling, see [SECURITY.md](SECURITY.md).
