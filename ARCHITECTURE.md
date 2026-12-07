# Architecture

pi-agy-bridge is a pi provider (`createProvider` from pi-ai 1.5) whose models are served by `agy acp`, the Agent Client Protocol server of the Antigravity CLI. It is modelled on `pi-claude-code`: the loop, history, approvals and tool execution stay in pi.

## One request, end to end

```
pi -> streamAgy(model, context, options)
  1 splitContext        system prompt + current tools | history (up to the last assistant message) | latest input
  2 hashChain           sha256 chain over [system, tools, model, thought] then each message
  2b context guard      estimateContextTokens + 15% safety + output reserve must fit model.contextWindow;
                        on provider/api handoff, recompute from all pi messages instead of trusting the old provider's usage
                        otherwise context_length_exceeded before any agy call, so pi compacts and retries
  3 pool.acquire        reuse a pooled agy session only if it already holds exactly this prefix
                         otherwise session/new (no _meta: agy's append hook would bill the session as a custom agent, ~4x)
                         and set model / thought_level
   4 buildPrompt         fresh session: [resource pi://conversation.md (pi's system prompt + tool protocol, then history), ?part=2, ...
                         (<=128 KiB each)] + text(latest input, <=128 KiB chunks) + images; a reused session gets only the new input
  4b sequential replay  when total replay exceeds 128 KiB: each part is acknowledged in its own bounded prompt turn
                        within that agy session, then the actual request is sent; usage from every part is aggregated
  5 session/prompt      agy streams agent_thought_chunk / agent_message_chunk
  6 Translator          thought -> thinking block; message -> ToolCallStreamParser -> text blocks | toolCall
   7 first complete <pi_tool_call> block, or an agy native tool_call that maps to a pi tool (native-tools.ts)
                         -> toolCall block, session/cancel, stopReason toolUse
  8 end_turn            stopReason stop; usage mapped
  9 pool.finish         the session is kept after a clean answer AND after our own cancel at a tool call
```

pi then executes the tool and calls again with the result; the request that carries it continues the same agy session and sends only the tool result. Because the agy turn is cancelled at the tool call, nothing waits on pi: there is no parked turn, no deadline to extend and no limit on how long a tool may run.

## Modules

| Module | Role |
| --- | --- |
| `index.ts` | extension entry: provider, `/agy-bridge`, shutdown handling, one-time notices |
| `provider.ts` | `createProvider`: cheap `check`, `resolve`, `fetchModels`, `filterModels`, stream functions |
| `runtime.ts` | config, shared pool, compatibility report, availability hint, observed context windows |
| `stream.ts` | `streamAgy`: events, silence/idle timeouts, sequential UTF-8 replay, cancel, usage, error mapping |
| `session-pool.ts` | the shared `agy acp` process and pooled sessions; reuse rule; TTL, LRU, idle exit; invalidation |
| `transcript.ts` | context split, history/latest serialisation, canonical messages, hash chain |
| `tool-protocol.ts` | protocol prompt + tool catalogue, streaming parser for `<pi_tool_call>` blocks |
| `acp/connection.ts` | one `agy acp` child: JSON-RPC, update routing, deny-all permissions, exit handling, exit safety net |
| `acp/jsonrpc.ts`, `process-tree.ts`, `frame-guard.ts` | NDJSON JSON-RPC session, identity-checked tree kill, frame limits (from pi-antigravity-bridge) |
| `acp/staging.ts` | private config root: the bridge's agy settings (strict tool permission) and the followed AI-credits setting, atomic merges |
| `native-tools.ts` | agy default-agent tool calls (read_file, write_file, edit_file, run_command, ...) mapped to pi tools |
| `acp/command.ts` | find the agy executable with file-system lookups only |
| `model-catalog.ts` | models from agy's `model` / `thought_level` options, fallback list, limits, thinking map |
| `errors.ts` | error kinds and message phrasing the fallback classifiers understand |
| `state.ts` | `state.json`: the small health hint behind the cheap availability check |
| `atomic-write.ts` | temp-file + rename that retries the transient Windows errors and tolerates concurrent writers (staging, state hint) |
| `pi-context-hook.ts` | registration in pi-context's history-rewrite registry |
| `doctor.ts`, `trace.ts` | diagnostics |
| `compat/*`, `../compat/*` | feature negotiation, version matrix, free drift probe, SDK canary |

## Why a text tool protocol

ACP offers no way to hand a client-defined tool to the agent as a typed function. agy's own tools are removed (see below), and the model is told, in the system prompt, to end a reply with one `<pi_tool_call name="...">{json}</pi_tool_call>` block. The parser is chunk-invariant (tested against every split position and random chunkings), honours the closing tag only outside JSON strings, and turns invalid JSON into a recoverable `argumentsError` that includes what the model wrote. If a stray quote hides the closing tag, the first closing tag still decides at the end of the reply. A named self-closing tag is a complete call with no arguments; an unquoted name is accepted only when it looks like a tool name (a JSON-escaped example of the tag inside a reply stays text). A block inside a Markdown code fence is still a call: a text protocol cannot tell an example from a request, and pi's approval gates are the backstop. The parser buffers an unterminated block without a size cap (agy bounds the reply).

Tool output is untrusted data. It is rendered inside a code fence longer than any run of backticks it contains, with sanitised `name`/`id` attributes, so it cannot forge a result terminator, a `[user]` header or a second result, and it reaches the model byte for byte; the protocol also tells the model to treat it as data, not instructions. Tool schemas and arguments are serialised with a cycle- and BigInt-safe writer (a shared sub-object is kept, a true cycle becomes `"[Circular]"`).

## Session reuse, and when it is not safe

A pooled session is reused only when all of these hold:

1. the previous turn ended with plain text (`end_turn`) or at our own cancel of a tool call (measured: the session continues correctly and ~90% of the prompt is then served from agy's cache); not after an abort, stall, timeout, error, `length` or a cancel that agy ignored
2. the new context extends exactly what that session saw (prefix of the hash chain; the seed covers system prompt, tools, model and thought level, so a changed tool set or prompt replays)
3. the number of new messages equals the new input (`latestCount`)
4. the pi session id matches and nobody invalidated it

Invalidation comes from three places: pi-context's rewrite registry (`Symbol.for("claude-bridge:markRebuildHooks")`), pi-ai `cleanupSessionResources` (`/fresh`, session end), and the prefix check itself as the backstop. Boundary compaction and rollover notify the registry; pi-context shake currently does not, but its edits change the hash chain and therefore force the same safe fresh-session replay even without a notification. Busy/opening leases use invalidation sequence markers, and repeat invalidation refreshes recency before the bounded map evicts its oldest entry. Replaying is always correct; reuse saves a `session/new` (about a second), the resent history and, above roughly 16k prompt tokens, most of the prompt cost: agy's cache works only inside a continuing session (three fresh sessions with an identical 22.9k prefix cached nothing). A session that ended at a tool call is kept for `PI_AGY_TOOL_TTL_MIN` (30 min) because pi may run a long tool; any retained session also keeps the process alive.

Internal replay acknowledgements and the single whitespace-recovery prompt are transport details, not pi transcript messages. They stay inside the same agy session; the next exact continuation sends only pi's new suffix, while a fresh replay uses pi's transcript as the source of truth. Parser-buffered text and truncated tool calls are flushed before empty-answer recovery is considered, so recovery cannot discard emitted work. These rules preserve the context delivered to the model; they do not guarantee correct model reasoning over that context.

agy truncates oversized converted prompt content (a real failure retained roughly 192 KiB). `buildPrompt` therefore splits replayed history, inline instructions and latest input into ordered blocks of at most 128 KiB of UTF-8. Embedded history uses `pi://conversation.md`, then `?part=2`, `?part=3`, and so on; the plain-text fallback splits its combined text the same way. Chunking never splits a Unicode codepoint. When total replay exceeds that budget, the blocks become sequential bounded prompt turns within one agy session: the model acknowledges each historical part, receives the actual request only after every part arrives, and the bridge aggregates usage from all parts instead of hiding replay cost. Replay ACK turns do not interpret pi's tool protocol: a protocol-looking block is unexecuted text and cannot cancel context delivery, while the actual user request keeps normal tool parsing. The completed session is then reused under the normal exact-prefix rule. Before acquisition, a separate model-window guard uses pi-ai's `estimateContextTokens` plus 15% safety and the output reserve (up to 32,768 tokens); if that cannot fit `model.contextWindow`, the bridge returns `context_length_exceeded` before any model call so pi compacts instead of replaying beyond the backend limit. The last assistant's usage is used only when it belongs to the same provider/api; on a handoff (for example agy → neuralwatt), every pi message is re-estimated because the old provider's usage can describe a compacted session mirror rather than pi's full history. The 8 MiB `PI_AGY_MAX_REPLAY_KB` total guard remains independent of these per-block and token-window limits. A real agy check with a late-history synthetic fact returned the fact with zero truncation markers and 42,164 cacheRead tokens.

### Resume across processes (0.4.0)

The pool keeps reusable sessions in memory only, so a pi restart, a new pi process (`pi -c`) or an idle-stopped agy used to replay the whole transcript. agy persists every conversation in `<gemini-dir>/antigravity-cli/conversations/<id>.db` and reopens it with ACP `session/resume` without replaying it (verified on agy 1.5.17: in a new process, after `session/close`, with the session's appended system prompt still in force). After every reusable turn the pool writes a record `pi session id → {agy session id, chain length, last chain link, agy step count}` to `<gemini-dir>.resume.json` (`conversation-store.ts` `ResumeStore`, at most 200, most recent kept). When no pooled session fits, `#tryResume` reattaches only if (1) the record's chain length and last link equal the request's held prefix (each link hashes its predecessor, so this proves system prompt, tools, model, thinking level and every message are identical), (2) that agy conversation is not open or being resumed in this process, nor locked by another live pi process (`conversation-lock.ts`: one `<gemini-dir>.locks/<id>.lock` per pooled conversation holding pid and pool token; a dead pid's lock is taken over), and (3) a read-only `node:sqlite` read of agy's `steps` table shows no `USER_INPUT` step (type 14) after the recorded step count and no fewer steps (`checkConversation`: continued / prompted / lost; idea from patlux/pi-antigravity-thin-client). Then it calls `session/resume`, sets model and thinking level and sends only the new input. Anything else (another client or branch continued it, the db is gone, `node:sqlite` is missing, resume fails, `PI_AGY_RESUME=0`, or agy does not advertise `sessionCapabilities.resume`) drops the record and replays into a fresh session exactly as before. A pi-context history rewrite drops the record as well (`invalidate(id, { dropRecord: true })`); pi's ordinary resource cleanup at session end keeps it, since that is what a later `pi -c` resumes. Live check (`.plan/api-key-resume-thin-client-ideas/evidence/live-resume-check.txt`): a second process recalled a codeword with a 59-character prompt.

### Silent backend retries (0.4.2)

agy 1.5.18 no longer streams its "⚠ API error (attempt N)" notices: a failing backend call is retried for minutes with no ACP update at all, and each failed attempt is only an ERROR_MESSAGE step (`step_type` 17) in the conversation store, its payload holding `API error (attempt N): <error>` (recorded 2026-11-26 on acct2: seven 503 "high demand" attempts over 122 s, ended by the 120 s silence guard). While a turn has produced no model output, `runTurn` reads those steps once a second (`readBackendAttempts`, read-only, counting only steps after the turn's own start) and cancels after `PI_AGY_BACKEND_RETRIES` (3). The error is `backendFailedError`: a 429/RESOURCE_EXHAUSTED becomes `agy quota exceeded: …` (provider cap, rotate), anything else `agy backend unavailable: …` (retryable, siblings stay eligible; "No capacity available for model X" is reworded so pi-fallback-chains does not read it as a provider-wide cap). Any model output ends the watch; without a conversation store the silence guard stays in charge.

## Process model

One shared `agy acp` per extension runtime, started on first real use, serving every caller (main session, subagents, side calls). Start is single-flight. A turn that went silent or hit pi's `timeoutMs` and then ignores `session/cancel` for the grace period gets its process killed (our PID only, identity-checked); an aborted or tool-call turn that ignores the cancel only has its session discarded. Other turns on a killed process fail with `agy exited with status N`, which fallback chains treat as transient. An unconditional synchronous kill runs on pi's `exit` event. Every `session_shutdown` (`quit`, `reload`, `new`, `resume` or `fork`) recycles the outgoing runtime: stop the process, forget sessions/discovery, detach global hooks and flush writes without permanently latching the pool. A background caller on the outgoing model runtime can therefore retry through a fresh process, which the normal idle reaper stops later. Explicit `AgyRuntime.dispose()` remains terminal for real cleanup and replaced pools.

## Accounts

`AccountManager` (`account-manager.ts`) owns one `AgyRuntime` per Antigravity account. The default runtime is the one described above (provider `agy`, api `agy-acp`, agy's keyring login) and is registered synchronously at load, exactly as before. Each enabled entry of `<home>/accounts.json` (plus `PI_AGY_ACCOUNTS`) gets its own runtime, pool and `agy acp` process, and its own pi provider `agy-<alias ?? id>` with its own api id `agy-acp-<alias ?? id>` (pi-ai's compat stream registry is keyed by api id, so ids must not be shared). Providers are (un)registered live through `pi.registerProvider` / `pi.unregisterProvider` when an account is added, renamed, enabled, disabled or removed.

An extra account's process differs from the default in three ways: `--gemini-dir <home>/accounts/<id>/gemini` (and its own work dir), `--log-file <home>/accounts/<id>/acp-<pid>-<start id>.log` (a new file for every start, so a process that is still exiting, or a second runtime of the same account, can never lock the next start's log; the newest previous log of that pi process is kept for diagnosis and older ones are removed; 0.4.6, after real EBUSY start failures), and `SSH_CONNECTION` in its environment. agy keeps one login per OS user in the keyring; when it sees an SSH session it uses a token file inside the gemini dir instead (measured on 1.5.12 and 1.5.14, `.plan/agy-multi-account/evidence`). `agy acp --login` with the same three settings signs that folder in (`accounts.ts` `startLogin`).

The identity guard (`PoolOptions.verifyProcess`, `AgyRuntime` `#checkIdentity`) runs once per process right after its first `session/new`, because agy resolves the login lazily during that call. It reads agy's own log: the process is used only if agy reports file-based token storage and `authenticated successfully as <expected email>`. Otherwise the session is closed, the process stopped, and the request fails with `agy authentication required (not logged in) … account <id>` (non-retryable for pi-fallback-chains) or, when the storage trigger is missing, `pi-agy-bridge is unavailable: …` - so an extra provider never silently spends the default account's quota. Each account has its own `state.json` hint and trace tag; error messages of an extra account end with `(account <id>)`.

Sign-in method: every account runs the real agy CLI with its own Google login (above), the way pi-claude-code runs the Claude Code CLI. An account switches to agy's `gemini-api-key` ACP auth method exactly while a key is stored for it through the menu (`<root>/api-key`; `authModeFor` derives the mode from that file, nothing else is persisted). Such a process runs in its own `gemini-apikey/` dir (agy caches the chosen method per dir in `antigravity-cli/cache/acp-auth-state.json`, so one dir must never serve both), gets the key as its `GEMINI_API_KEY` only, calls `authenticate` right after `initialize`, and skips the SSH marker and the email guard (a key has no Google identity). `GEMINI_API_KEY` / `GOOGLE_API_KEY` from pi's environment are removed from every spawn (`withoutApiKeys`), so a key exported for other tools never changes which login agy uses. The provider is re-registered on a mode change: `isSubscription` and the display name follow the mode.

Management: `/agy-bridge` subcommands (`index.ts` `handle`) and the overlay (`ui/menu.ts` on `ui/panel.ts`, modelled on pi-advisor's settings overlay) call the same `AccountManager` and `runAccountAction` functions; outside the TUI the menu falls back to `ui.select` / `ui.input` / `ui.confirm`.

## Isolation and the native-tool fence

- agy runs with `--gemini-dir <home>/gemini`: its conversations, logs and caches never touch `~/.gemini`, and your global MCP servers and settings are not loaded.
- **Default agent, standard quota rate (0.5.0).** agy bills a session run as a custom agent at about 4x the quota per token (google-antigravity/antigravity-cli#1890; intentional since 1.5.17). Measured on 1.5.20 from agy's own log line `Creating new cascade trajectory (agentScript=...)`: both `--agent <custom>` and a `session/new` with `_meta.antigravity.systemPrompt.append` give `agentScript=true`; no `--agent`, no append, system text inline in the first prompt, a work-dir `AGENTS.md` and `--include-default-customizations=false` all give `false` (`evidence/agentscript-matrix-1.5.20-*.txt`). 0.4.x used both the carrier agent `pi-agy-fence-<hash>` (`tools: []`, `excludeDefaultComponents: true`, base prompt 716 tokens) and the append hook. 0.5.0 launches `agy acp --gemini-dir <home>/gemini` only. The price: agy's default prompt (about 9-10k tokens) on a fresh session, served from cache on every continued turn; the gain: every token at 1x instead of ~4x.
- **agy's own tools.** The default agent keeps its tools. `<home>/gemini/antigravity-cli/settings.json` sets `toolPermission: "strict"` and `agentMode: ""`, so agy asks before every file and command tool (verified on 1.5.20: read_file, write_file, edit_file and run_command all asked; nothing ran). The bridge rejects every request, and `Translator.nativeCall` turns a native call into the matching pi tool call (`native-tools.ts`; paths under the bridge's work dir are rebased onto pi's cwd), cancels the turn and lets pi run it. Native tools that need no permission (search_web, invoke_subagent, manage_task) still run inside agy; the tool protocol tells the model they are disabled here. `session/new` no longer sends `disableBuiltInTools` (no measurable effect).
- The ACP client capabilities declare no file or terminal access, and every `session/request_permission` is answered with a reject option, whatever state the turn is in. Any other agent-to-client request is answered with a JSON-RPC error.
- Sessions use an empty working directory so no project rules leak into agy's prompt (pi already sends its own).

## Disk housekeeping

agy keeps every conversation since 1.5.15, and the bridge opens a fresh agy conversation per pi session, subagent and discovery check (measured: 870 conversations, 647 MB in 7 days). `prune.ts` removes, a minute after pi starts and at most every 6 hours across processes (`<home>/prune.stamp`), every conversation artifact (`conversations/<id>.db*`, `brain/<id>/`, `annotations/<id>.pbtxt`, `implicit/<id>.pb`) whose newest file is older than `PI_AGY_KEEP_DAYS` and that no resume record references, agy's server logs of the same age, and per-start account logs of pi processes that are gone. Only bridge-owned agy dirs under `PI_AGY_HOME` are touched; a file still open is skipped.

## Start-up cost (measured)

pi waits for the provider's availability `check` while it starts. The first design ran the full handshake there and cost +282 ms on the full package set (+740 ms alone). `check` now only looks for the executable and reads `state.json`; the handshake happens on first use and records the outcome. Measured afterwards: +10 ms on the full set, ~+45 ms alone (module load). Evidence: `.plan/pi-agy-bridge/evidence/integration/`.

## Optional agy features degrade explicitly

`deriveFeatures` reads what agy advertises and each gap has a real fallback, not just a warning: no system-prompt hook means pi's prompt and the tool protocol are inlined at the top of the first prompt of each fresh session (inside the conversation resource when embedded context is available); no embedded context means history is inlined into the text block; no image support means attachments are skipped; no `session/close` means the pool never sends it and leaves sessions to process exit. Each is covered by a test against a fake agy lacking that feature.

## Usage accounting

Models carry a reference list price from pi's built-in catalog (`referenceCost`: the id, then without a baked-in level or `-thinking`, then with version dots/dashes swapped; first match among google, anthropic, google-vertex, openai, opencode, openrouter; zero when unknown). On a Google-login account pi shows it as covered by the subscription; on an API-key account it approximates what Google bills.

Measured on agy 1.5.3 (`evidence/cache-and-usage-semantics.md`, pinned by `tests/usage.test.ts`): `inputTokens` is the uncached input, `cachedReadTokens` is separate, `outputTokens` already contains `thoughtTokens`, and `totalTokens == input + output + cachedRead`. For a single turn the pi usage fields map directly. When a request includes internal replay or an answer retry, `input`, `output`, `cacheRead`, `cacheWrite`, and cost still cover all reported turns. Pi uses `totalTokens` to estimate context, so that field holds the final turn's context size (or a transcript estimate when the final prompt usage is unavailable), not the sum of repeated billable prefixes.

## Errors

| Situation | Message starts with | Class (fallback-chains) |
| --- | --- | --- |
| cannot start agy | `agy spawn failed:` | retryable |
| agy died mid-turn | `agy exited with status N` | retryable |
| no output for the silence limit | `agy stalled for Ns with no output` | retryable |
| pi's idle `timeoutMs` elapsed without an ACP update | `agy request timed out after Ns` | retryable |
| empty answer | `agy returned success but produced no model output:` | retryable |
| quota (agy sends it as a normal `end_turn` reply, with absent/zero usage or after billable thinking; detected and failed) | `agy quota exhausted:` + agy's text (keeps `Resets in ...`) | retryable, provider cap |
| not logged in | `agy authentication required (not logged in)` | non-retryable |
| context too large | `context_length_exceeded:` | non-retryable |
| agy too old / wrong protocol | `pi-agy-bridge is unavailable:` | retryable |

A successful `end_turn` that spent output tokens or emitted reasoning but produced no visible answer gets one same-session retry for a normal answer or protocol tool call; usage from both attempts is aggregated. A second whitespace-only answer, or a truly empty zero-output reply, keeps the error above.

Own messages avoid bare three-digit numbers because the classifier reads them as HTTP statuses.

## Upgrade path

`compat/matrix.json` lists the tested agy versions, the minimum, known-bad versions and the ACP protocol. At handshake `deriveFeatures` negotiates optional features with fallbacks (system prompt inside the conversation resource, history inlined as text, no images). A protocol or minimum-version mismatch stops the provider with an actionable message; a newer untested version only warns once.

The backend can refuse a prompt that the protocol accepts. From 2026-11-14 (agy 1.5.9) a session whose system prompt arrived through the append hook was refused with `RESOURCE_EXHAUSTED`; 0.1-0.4 detected that (notice, or the 1.5.14 silent refusal through a probe) and retried inline. Since 0.5.0 the system text is always inline, so that machinery is gone. agy reports each retry as an `agent_message_chunk` ("⚠ API error (attempt N): ..."); the Translator keeps these out of the answer, agy's own retries ride out a short throttle, and only agy giving up becomes an error (`agy quota exceeded: Antigravity answered RESOURCE_EXHAUSTED ...`, worded so pi-ai does not retry on top while pi-fallback-chains rotates). `UPGRADING.md` is the runbook; the probe and the SDK canary cost no quota.

## Tests

`npm test` is hermetic: a fake `agy acp` (`tests/fixtures/fake-acp-server.mjs`, built on the recorded 1.5.3 handshake) drives the real connection, pool and stream code. `tests/ecosystem.test.ts` imports the real classifier of pi-fallback-chains and the real rewrite notifier of pi-context. The live checks against the real agy (`tests/live.test.ts`, `tests/live/*.mjs`, `npm run live:free` / `test:live` / `live:quota` / `live:continuity`) are described in `tests/live/README.md`; `scripts/pi-rpc-check.mjs` exercises a real pi.
