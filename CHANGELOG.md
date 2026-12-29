# Changelog

User-facing changes to `@roddcode/pi-antigravity-native`.

## [0.7.0] - 2026-12-29

### Added
- **Lazy startup and cross-process discovery lock:** `src/index.ts` now defers heavy runtime, UI, setup, doctor, search, image, and reference-cost catalog imports until Antigravity is actually used. On Windows 11 with Node `24.22.3` and Gentle Shell `5.6.1`, extension module import dropped from `273 ms` to `53-88 ms` (`PI_TIMING=1`), raw Node ESM import dropped from `3,668 ms` to `285 ms`, and 8 concurrent sessions discovering against an empty cache now spawn 1 `agy acp` process instead of 8 (and 0 processes on a fresh persisted last-good discovery cache).
- **Multi-OS `/agy-native setup` binary and version diagnostics:** `src/acp/command.ts` checks standard Windows, macOS (Homebrew and `/usr/local/bin`), and Linux install locations and verifies actual executable files. `/agy-native setup` and `/agy-native doctor` report the sanitized resolved binary path and source, distinguish incompatible `agy` versions (`FAIL agy version`), and print user-facing `agy update` and OS-specific install instructions.

### Fixed
- **Markdown code-fence safety and native orchestration boundaries:** `ToolCallStreamParser` no longer parses `<pi_tool_call>` examples inside outer Markdown fenced code blocks (` ``` ` / `~~~`), while preserving real calls after closed fences and inner fenced JSON. In normal sessions, unmapped permission-free `agy` orchestration tools (`define_subagent`, `manage_subagents`, `swarm`, `run_workflow`, `send_message`, `manage_task`, `schedule`) are cancelled immediately and poison session reuse.
- **Cancel-window permission race and replay tail packing:** `AcpProcess` withholds `session/request_permission` replies (`NO_REPLY`) only while `session/cancel` is already in flight for that session so `agy`'s cancel abandons the pending request cleanly, while keeping reject-only responses on every active turn. Multi-part cold replay now packs trailing history blocks into the final live turn whenever they fit within 128 KiB, saving one model round-trip.

### Notes
- ACP `elicitation` was evaluated and deferred to preserve the `nothing parked` invariant; Pi and Gentle Shell already provide non-parked interactive question tools.

## [0.6.2] - 2026-12-29

### Fixed
- **Inbound JSON-RPC validation and stdout guard:** a valid JSON line that is not a JSON-RPC object (such as `null`, primitives, arrays, or a non-string `method`) no longer throws `TypeError` in `src/acp/jsonrpc.ts`; it increments `parseErrors`, calls `onParseError`, and keeps the session alive. Malformed response `error` payloads are normalized safely, and `src/acp/connection.ts` guards `feed()` inside the stdout listener.
- **Per-frame 32 MiB UTF-8 byte cap:** inbound framing in `src/acp/jsonrpc.ts` now enforces `MAX_FRAME_BYTES` in UTF-8 bytes (matching outbound `outboundFrameError`, including split surrogate pairs across chunks) and checks each newline-delimited frame independently instead of summing multiple valid frames delivered in one `feed()` chunk.
- **Failed tool-call turns and error images in transcript replay:** `src/transcript.ts` drops failed (`error` or `aborted`) assistant turns that emitted tool calls together with their stale tool results (preserving partial prose from aborted turns without tool calls and `closeOpenCalls` behavior) and flattens images inside `isError: true` tool results to `[image omitted]`.
- **Multi-part replay hardening:** each sequential `runReplayPart` turn in `src/stream.ts` now appends an explicit closing ACK/no-tools footer after the attached history block, cancels immediately on any stray native `tool_call` or `PERMISSION_DENIED_UPDATE`, and fails closed with a retryable error before the live user prompt is sent.

### Documentation
- Both READMEs now say which Antigravity plans work, how the extension affects quota compared with `agy` alone, and who handles the Google sign-in.

### Tests
- Added adversarial JSON-RPC framing and validation tests in `tests/frame-guard.test.ts` and deterministic competitor regression tests in `tests/competitor-regressions.test.ts` covering `Rahul #197`, `Ackneal #55`, `Ackneal #57`, `Zac #183`, and `Zac #179`.

## [0.6.1] - 2026-12-27

### Fixed
- **README on npm:** the npm package page shows this README again. Version 0.6.0 was published through npm's staged flow, which left the page empty although the README was inside the package.

## [0.6.0] - 2026-12-26

### Added
- **Optional `generate_image` tool:** `/agy-native images on` lets any active model create or edit an image with Antigravity's own `image-generator` subagent. It accepts an aspect ratio, up to three reference images and an output path. The file is saved inside the project (`generated-images/` by default), never overwrites another one, and is returned to the model. Each call asks for one attempt. `PI_AGY_IMAGE_TIMEOUT_SEC` sets the time limit (180 by default).
- **Quota for every Google account:** an extra account now reports its own 5-hour and weekly limits in `/agy-native quota <id>`, the status chip, the low-quota warnings and Gentle Shell. The bridge asks that account's own `agy` with `/usage`, which spends no model turn, and sends it only when `agy` announces the command. `/agy-native quota all` lists every account.

### Documentation
- `docs/CONFIGURATION.md` lists every environment variable, and the README starts with prompts you can try.

### Fixed
- **Several of `agy`'s own tools in one reply:** Claude sometimes uses `agy`'s built-in `read_file` and similar tools instead of the bridge's format. The bridge kept the first call and dropped the others, so the model had to ask again. It now passes every one of them to Pi. `agy` still runs none of them.

### Notes
- Antigravity limits images separately from chat and does not report that limit. The tool distinguishes a spent limit from a server without free capacity.
- API-key accounts still have no subscription quota, and the bridge never switches accounts by itself.

## [0.5.0] - 2026-12-26

### Added
- **Parallel tool calls:** a model can ask for several independent tools in one reply, and Pi receives them all. Before, every reply was limited to one call. Reading four files with `claude-sonnet-5-5` went from five turns and 9.1 s to two turns and 4.2 s in one measured run. `PI_AGY_PARALLEL_MS` (250 by default) sets how long the bridge waits for another call. To cancel at the first call as in 0.4.0, set both `PI_AGY_PARALLEL_MS` and `PI_AGY_SETTLE_MS` to 0.

### Fixed
- **Conversations summarized by `agy`:** `agy` could replace part of a conversation with its own summary while Pi still held the full history. The bridge now raises `agy`'s threshold to 95% of the context window so Pi compacts first, and replays Pi's history if `agy` still summarizes a continued session. `PI_AGY_AUTO_COMPACT` changes the threshold, `off` keeps `agy`'s default, and an existing `AGY_CLI_AUTO_COMPACT_OVERRIDE` wins.
- **Interrupted tool calls:** a call that never returned is now sent to the model as not completed, so it does not assume that it ran.

### Changed
- Existing conversations are replayed once after the update, because the tool instructions changed.

## [0.4.1] - 2026-12-25

### Fixed
- **Gemini sessions that never used the prompt cache:** when the first turn of a session was a tool call, the bridge cancelled it, and `agy 1.6.4` then served every later tool turn uncached until one turn completed. The bridge now lets a session's first tool turn end on its own, which took about 145 ms in the measured run, and cancels later tool turns as before. In the same four-turn Gentle Shell task with `gemini-4-neon`, uncached input went from 135,331 to 40,309 tokens, with 93% to 94% of the prompt cached from the second turn. Claude models were already cached and did not change. If the model keeps writing or calls another tool, the turn is cancelled at once; `PI_AGY_SETTLE_MS` sets the limit (2,000 ms by default, 0 restores the old behavior).

## [0.4.0] - 2026-12-25

### Added
- **Guided first run (`/agy-native setup`):** checks that `agy` is found, the handshake and sign-in work, models are discovered and quota when available. It prints one pass/fail line per step, stops at the first failure with the exact next action, spends no model turn and works without a TUI. Quota failing or being unavailable is informational and never fails setup. It appears in completions and help.
- **Optional `google_search` tool:** `/agy-native search on|off` persists the choice under the bridge home and toggles the tool at once (`/agy-native search` prints its state). It is off by default and hidden from the model. Each call opens a fresh one-shot default-agent session on the default account's shared pool and process, selects the default model at its lowest advertised thinking level, sends no Pi history or system prompt, and closes the session afterwards. A result is returned only when a completed native `search_web` call was observed; answers are bounded and framed as untrusted web content with source links kept as returned. Every permission request stays rejected; abort cancels the ACP turn promptly; a bounded total timeout and quota, auth or missing-`agy` errors surface readably without retry.
- **Spanish README:** `README.es.md` mirrors `README.md`, with language links at the top of both files, and ships in the npm tarball.
- **Brand artwork:** both READMEs open with an animated dot-matrix banner (`assets/banner.gif`), and `package.json` declares `pi.image` with a static card (`assets/hero.png`) for package galleries.
- **Demo recording:** both READMEs show a real Gentle Shell session (`assets/demo.gif`).

### Changed
- **README structure:** the README now leads with what the package is, install and a three-step quickstart, followed by capabilities, subagent use, a complete command table, troubleshooting and terms. The ACP integration details moved to `docs/HOW-IT-WORKS.md`; caching measurements and compatibility evidence remain in `docs/COMPATIBILITY.md`, reusing the existing matrix.

### Fixed
- **Sessions that opened without a model:** when several sessions start at once, Pi can choose the startup model before this provider is marked as available, and the session opens as `unknown`. The extension now restores the saved `agy/*` model for that session, or the one a resumed session last used. It never replaces a chosen model or the saved default.
- **Gentle Shell detection:** `gentle-shell --home <dir>` and `--link` are recognized as Gentle Shell, so the Pi status chip no longer duplicates its native quota view there. `/agy-native doctor` also reports the real host mode instead of always `tui`.
- **User-facing messages:** messages that named `/agy-bridge` now name `/agy-native` (`pi-antigravity-native` as the product name), and upgrade guidance that pointed to the missing `UPGRADING.md` now points to `ARCHITECTURE.md`.

## [0.3.1] - 2026-12-25

### Fixed
- **Leading-slash prompts stay in the data plane (`67090b8`):** prompts matching `/^\s*\//` route as native ACP `embeddedContext` `text/plain` resource blocks (`pi://user-message.txt`) with unchanged user bytes (no zero-width characters, escaping or prefixes), keeping them in the data plane on `agy 1.6.4` cold and warm turns. When `embeddedContext` is false, prompts fall back to `text` blocks and `agy`'s own slash-command dispatch remains outside the bridge's control.
- **Doctor diagnostics (`560c872`):** `/agy-native doctor` reports live `gentle-pi:usage-source/v1` registration health (`hydrated`, `activeSources`) and the sanitized last ACP turn error via `SessionPool.status()`.
- **Conversation store and disconnect resilience (`a89b25f`):** `checkConversation` and step queries use `ORDER BY idx LIMIT 1 OFFSET ?` ordinal boundaries for non-dense SQLite `idx`; a dedicated fake-ACP integration test pins post-mutation disconnect with zero prompt replay.

### Tests
- **Compatibility and live verification (`806c664` + `67090b8`):** `agy 1.6.4` was verified on Windows 11 x64, not a universal guarantee across future versions. The drift probe exited 0 and was identical to `agy-1.6.1.json`; live qualification passed 9/9 on `67090b8` (120.0s) and on `806c664` (77.6s); warm `/usage` was verified through resource routing (`in=2,166`, `cacheRead=10,376`, `out=136`, not intercepted).
- **Controlled prompt-caching benchmark on `agy 1.6.4` (`gemini-4-neon`, 178,084-character corpus, Windows 11 x64):** cold turn `in=69,418`, `cacheRead=66,886` (`replayParts=2`); warm continuation `in=2,153`, `cacheRead=67,371` (~96.9% cached); warm `toolUse`/`toolResult` `in=2,150/2,153`, `cacheRead=67,475/67,576`; short ~12.5k warm continuation `in=2,182`, `cacheRead=10,358` (~82.6% cached). This benchmark measures uncached input tokens reported by `agy`; it does not promise total cost or latency reductions, attributes caching to the upstream provider while confirming adapter serialization preserves it, and keeps `session/fork` (first forked turn served uncached: `in=69,612`, `cacheRead=0`) and `session/resume` (continuity verified in live qualification, cache across restart not separately isolated) distinct.
- **Deterministic and packaging checks:** `pnpm exec tsc --noEmit` exited 0; `node --test tests/*.test.ts` reported 165 tests (156 pass, 0 fail, 9 live skipped); `node compat/probe-cli.ts` exited 0 identical to `agy-1.6.1.json`; `npm pack --dry-run --json` listed 65 entries with no `tests/`, `odd/`, `.env`, credentials or local artifacts; editorial checks reported 0 errors.

## [0.3.0] - 2026-12-20

### Added
- **Handshake-only models and reasoning levels:** models, level variants and display names are derived from the `agy acp` `session/new` handshake. Gemini Helium and future models or levels appear without a bridge change. `audio` and `sessionFork` capabilities are parsed from `initialize`.
- **Fork reuse across Pi sessions:** when another Pi session shares an idle session's exact prefix and the server advertises `session/fork`, the pool copies that session instead of replaying history. Unsupported or failed forks replay normally, and the source session stays usable.
- **Upstream hardening ported from `pi-agy-bridge` 0.5.18:** phantom-completion detection and one nudge (`PI_AGY_PHANTOM_TOKENS`, default 32,000); stable protocol revision in the session hash; mid-conversation system/tool deltas inline in warm sessions; bare-tag tool envelopes, fenced JSON repair and evidence-only tool results; `invoke_subagent` mapped to Pi `Agent`; multi-hunk `edit_file`; fail-closed `Append`/`AllowMultiple`/`Cwd`; stall-cause diagnosis from agy records; trace rotation; echo filtering of `<SYSTEM_MESSAGE>` blocks.

### Changed
- **No static model catalog:** `FALLBACK_DESCRIPTORS` and `STATIC_MODELS` were removed. The provider starts with cached discovery or none, publishes only discovered models, and the doctor reports discovered models only.
- **Quota source unchanged by `/usage`:** `agy acp` advertises `/usage` and answers it at zero tokens in human Markdown; `agy usage --json` remains the structured source.
- **Pool retained:** `agy server` is the interactive CLI and Agent View server; `agy acp` exposes no attach flag, so the single-process pool remains.

### Fixed
- **Empty output, quota and executor classification:** reasoning/whitespace-only replies get one bounded same-session recovery; `Model produced invalid output` / `Output retries exhausted` classify as retryable empty output instead of quota; rolling 5-hour usage-limit notices and terminal zero-output backend failures classify as quota/backend errors; whole-reply `⚠ NOT_FOUND` / `⚠ agent executor error` are rejected as backend failures; billed answers that begin with a warning stay answers unless they are short agy notices.
- **Config, tool and error fidelity:** `session/set_config_option` responses are checked against the requested model/thinking level when the server reports `configOptions`; JSON-RPC `data` details, `AggregateError` contents and errno codes survive into error classification; redaction covers stable Google token shapes, URL credentials and credential query values; the SQLite empty-output/executor step classifier is shared with stall diagnosis.
- **Usage and protocol robustness:** multi-step/replay token sums are clamped to the single-step window while billed cost stays exact; `max_turn_requests` is a retryable backend error; unpaired surrogates are replaced before prompt chunking; subagent child sessions skip duplicate provider registration; mid-conversation system/tool deltas keep the warm session instead of forcing a replay.
- **Early ACP updates:** updates that arrive in the same chunk as `session/new`, resume or fork are buffered with a bound and delivered to the listener in order, so `usage_update` context windows and future notifications are not dropped. Closed sessions ignore late updates instead of retaining pending entries.
- **Native tool identity:** a native `agy` `tool_call` keeps its ACP `toolCallId` in the Pi tool call.
- **Answer and recovery fidelity:** text held by the `<SYSTEM_MESSAGE>` echo filter is flushed before parsed tool calls instead of being dropped; duplicate line tracking in the final retry-notice chunk was removed; `isExecutorNotice` accepts only standard gRPC status/code pairs (a prose `⚠ HTTP (code 404)` warning stays answer text); `leaseCount` is cumulative again for stall attribution; deterministic tests prove recovery paths neither replay an executed tool nor send a recovery prompt on a turn that called one.
- **Opaque model metadata:** per-model Pi limits no longer branch on `gemini`/`claude` id prefixes; the window stays observed-or-default, and image transport is gated by the advertised ACP prompt capability.
- **1.6.1 compatibility:** baseline recorded and `1.6.1` added to the matrix; the `read_file` output-prefix change, media-only prompts and OAuth refresh were checked and need no bridge change.

### Tests
- Live qualification: nine cases pass 9/9 on `agy 1.6.1` (2026-12-20, 85.8s) on the published 0.3.0 runtime tree: packed install, real turn and usage, high thinking, cancel, after-cancel on same pid, restart, persisted resume without replay, concurrent sessions, foreign route. An earlier 2026-12-19 run (96.1s) predated the upstream sync ports and is not attributed to this candidate.
- Host smoke with the published tarball (Windows 11, `agy 1.6.1`, zero-token registration/discovery plus live read tool, streaming, continuity and abort): Pi standalone `1.10.0`, Gentle Shell CLI `5.3.0` and Gentle Shell GPUI `0.1.37` exposed `agy-native`, discovered eight agy models including Gemini Helium, selected `gemini-4-neon` low and `gemini-helium` high, ran a native `read` tool (returned `0.3.0`), streamed text, refreshed the agy 5-hour/weekly quota source, continued the session (`OK2`) and aborted mid-stream (`stopReason: aborted`). Herdr `0.1.21` and Gentle Shell Desktop assets were installed on the host; a separate Herdr-layout UI session was not run. The host startups print a transient `No models available` warning before async discovery settles (~3s).
- Deterministic: 1.6.1 `session/new` fixture (Helium, no Argon), opaque unknown model ids and `max` level, removed models/levels, catalog replacement without resurrection, media-only transcript, provider discovery before and after, feature flags, early-update delivery, native tool id, unknown update and field tolerance, fork reuse, fallback and absent capability, phantom completion, empty-output recovery, recovery without tool replay, config readback failure, inline system deltas, bare-tag/fenced tool protocol, native tool mappings, error classification, redaction, stall diagnosis and system-message filtering.
- Differential: native `agy` vs extension file-read task; numbers and the cache-threshold explanation are in `docs/COMPATIBILITY.md`. Upstream sync source references and decisions are recorded there too.
- Source check: `pnpm exec tsc --noEmit`, `node compat/probe-cli.ts` identical, `npm pack --dry-run --json` (65 entries, no tests/odd), editorial checks 0 errors, and the full deterministic suite (154 tests: 145 pass, 9 live skipped) after the fixes.

### Known limitations
- Pi `1.8.0` message content only carries text and images; ACP `audio` and PDF or video cannot be transported by the host. No renderer is required or added.
- `agy 1.6.1` `session/fork` offered no `cursorId` or `cursor_update`; reuse is limited to an idle session whose latest point exactly matches the new Pi session's prefix.
- Standalone Pi (`1.10.0`), Gentle Shell CLI (`5.3.0`) and Gentle Shell GPUI (`0.1.37`) passed the published-tarball host smoke (registration, discovery, model/thinking selection, live read tool, streaming, quota source, continuity and abort). Herdr `0.1.21` and Gentle Shell Desktop assets were installed on the same host, but a separate Herdr-layout UI session was not run. The hosts printed a transient `No models available` warning at startup before async model discovery completed.
- `session/load` is not used because it replays history; `session/resume` covers restart continuity without replay.
- The differential is one live sample; its `cacheRead=0` on the extension side is consistent with upstream 0.5.18's documented agy cache threshold (~16k prompt tokens; extension first prompt ~12.1k input tokens vs native ~21.4k), a plausible documented explanation rather than causal proof. A controlled short/long-context, continuation/fork/tool/restart comparison remains pending; weekly quota was about 2% after the 2026-12-20 qualification and host smoke.
- Upstream sync sources were read from the published npm tarballs and local Git clones; `timmyjl12/pi-agy-bridge`'s GitHub repository returned 404, so its tests/issues/PRs were not available and its published tarball carries no tests. Peer architectures (MCP parked-turn bridges, direct OAuth/HTTP transports, extra search/image tools) were not adopted; see `docs/COMPATIBILITY.md`.

## [0.2.0] - 2026-12-12

### Added
- **Structured error diagnostics:** a failure the bridge classified now publishes `AssistantMessage.diagnostics` with `type: "agy_error"` and `details.code` taken from the existing classification, beside the readable `errorMessage` that Pi's fallback classifiers match. `resetAt` appears only when `agy` announced a reset on a quota error; `scope` and `retryable` are never invented. A failure nothing recognises stays text-only, and an aborted turn stays an abort with no structure. Gentle reads this field when it builds a `/bug` report; it does not change the model or quota labels in the UI.
- **Live qualification suite:** `tests/live-qualification.test.ts` runs nine cases against a real, signed-in `agy` only when `PI_AGY_QUALIFY=1`. Without it every case is skipped with that reason, and the file opens no process, socket or credential.

### Fixed
- **Outbound frame cap:** a JSON-RPC frame this bridge is about to write above 32 MiB now fails only that call with an explicit error, instead of being written unbounded. Responses and error frames degrade to a controlled `-32000` reply so a peer is never left waiting, and other sessions on the shared process are untouched. This bounds a single frame; it is not a cap on a turn's accumulated output, on pending messages or on total memory.
- **Doctor:** the report states the effective sign-in method and whether subscription quota is reportable, and redacts home paths that appear *inside* a handshake failure or `agy` stderr tail, not only at the start of a line.
- **SQLite worker:** a completed conversation-store read used to keep the host process alive for up to 30 seconds. The worker is now referenced only while a query is outstanding and released as soon as the queue is empty.

### Tests
- Persisted resume across a real process restart: the conversation is reattached with `session/resume`, model and thinking level reapplied, and a stale record forces a clean replay instead of a wrong attach.
- Gentle conformance: usage-source descriptor and refresh, ordered stream event sequence, malformed and out-of-domain quota degradation, and fallback provider identity.
- Prompt fidelity: command-looking user text reaches ACP verbatim, with no zero-width insertion.

### Known limitations
- **Publication decision:** the nine skipped live cases do not block this release. They stay documented as skipped, and CI plus the isolated tarball load are the evidence that ships with the version.
- The live qualification suite has never been executed: Antigravity answered `Eligibility check failed` for this machine's account, so its nine cases remain unproven against a real `agy`.
- Whether `agy` acts on command-looking prompt text is still unproven; the bridge does not rewrite user prose.
- Cross-process resume of a conversation prompted by another client falls back to a replay, which is the tested behaviour.

## [0.1.1] - 2026-12-09

### Fixed
- **Provider and account isolation:** a model whose provider or API is not the runtime's own account is refused before the transcript is read, a session is acquired or a callback runs, so a host mis-dispatch can no longer run an `agy` turn or report its answer, or its quota error, as another provider's. A model pinned to an alias removed by a rename is refused instead of being served by the account that kept the runtime.
- **Quota source:** quota comes from `agy usage --json`, which runs no turn (`num_turns: 0`, `total_tokens: 0`) and answers while the quota is exhausted. The previous `agy --print /usage` form ran a turn and returned `RESOURCE_EXHAUSTED` exactly when the quota was gone.
- **Quota attribution:** a report is produced only for the account `agy usage` can address (the default account in Google sign-in mode). An extra account or an API-key account reports that its quota is unavailable instead of showing the machine's default login. Cached reports are keyed by account and sign-in mode, so a mode switch cannot serve the previous mode's numbers.
- **Quota identity across sign-in changes:** the Gentle Shell usage source is registered only after the stored sign-in mode is read, so a session that starts with an API key never advertises a Google quota source. Every descriptor re-checks the account and mode when it fetches and after the query returns, so a source that became obsolete stops answering instead of publishing the previous identity's numbers, and a status refresh still running when the mode changes is dropped.
- **Quota fidelity:** an unmatched model family no longer borrows another family's buckets, and severity, `limitReached` and reset selection read the exact fraction. Rounding is display-only with a minimum of 1% remaining, so 0.4% reads as low while a true zero stays exhausted. A value outside the source's `[0, 1]` domain is rejected instead of clamped: 2.5 no longer reads as untouched and a negative no longer reads as exhausted, and a payload with no valid window fails the query rather than caching an empty snapshot.
- **Quota cache ordering:** snapshots are ordered by when a query started, not when it finished, so a slow older query can no longer overwrite a newer one. An explicit cache write or delete is newer than every query in flight, and a failed newer query leaves the last valid snapshot standing.
- **Quota lifecycle:** an already-aborted caller rejects before spawning, each consumer keeps its own abortable view over one shared query, the deduplication key covers account, environment and timeout but never a caller's signal, process status wins over a valid-looking payload, and a timeout tears down the whole child process tree.
- **Account identity:** an extra account whose `agy` log states neither token storage, an email nor a signed-out result now fails retryably as an unknown identity, instead of being recorded as a compatibility failure that killed a healthy process and hid the account for five minutes.
- **Process teardown:** POSIX children are detached into their own process group so teardown reaches their descendants; Windows still uses `taskkill /T`.
- **Tool cancellation:** when `agy` ignores a tool-turn cancel, Pi still receives `toolUse`. The bridge drops the affected session, lets concurrent turns finish, and replaces the process before admitting new work.
- **Effective ACP history:** when a `onPayload` hook rewrites the prompt, the bridge no longer reuses that ACP session or its persisted resume record, because the conversation `agy` holds no longer matches the transcript Pi reports. Reuse stays intact for unchanged payloads.
- **Turn budget:** a request's `timeoutMs` now covers pool admission, the drain wait, every replay part and the final turn. When it expires, that request sends nothing and cancels no other session.
- **Lifecycle and diagnostics:** the ACP handshake advertises this package's version instead of the upstream `0.5.3`; `doctor` redacts only complete home-path prefixes; the cross-process prune throttle is an exclusive claim, so a burst cannot make every process prune at once; a stopped pool no longer reports a dead process's handshake.

### Changed
- Documentation now states where the zero-token claim holds: `agy usage --json` only, for the default account. The `0.1.0` entry claimed zero tokens for the `--print` form, which was not verified and is not true.
- Preparation against `agy 1.5.26` reported two added `mcpCapabilities.http` capabilities against `1.5.25`. The released candidate records the `agy 1.5.27` baseline instead: its only delta is `promptCapabilities.audio` turning on, which this bridge does not consume because it reads `embeddedContext` and `image` and sends no audio. The free probe reports `identical` against that baseline.

### Known limitations
- When a tool cancel is ignored, new work waits for the retiring process and spends its own `timeoutMs` on that wait. The behavior has been tested with fake ACP, not a live `agy` turn.
- The conversation-store step check assumes a dense, zero-based `idx`; no `<sessionId>.db` fixture proves it.
- API-key mode proves the key is advertised and accepted, not that it served the process.
- Cross-process persisted resume, conversation recording, the idle reaper and TTL trimming remain untested end to end; only the resume-record drop after a rewritten prompt has a regression. Prune throttling and failed-walk handling have focused tests; the integration suite does not exercise startup pruning.
- POSIX process-group teardown is wired and unit-tested but not executed on this machine; CI must confirm the real descendant kill.
- No authenticated `agy` turn or live quota measurement was possible for this release: the installed CLI answered `Eligibility check failed: Your current account is not eligible for Antigravity` for `agy usage --json`. The bridge treats that as a failed query and shows no numbers.

## [0.1.0] - 2026-12-07

### Added
- Initial release built on `@timmyjl12/pi-agy-bridge@0.5.3` (`agy acp`, native Pi tool execution without parked turns, native thinking streaming, default-agent quota rate).
- `/agy-native quota` command using `agy --print /usage --output-format json` (0 tokens) with TTL caching, `onResponse` quota headers (`x-antigravity-quota-5h`, `x-antigravity-quota-weekly`, `x-ratelimit-remaining`), native Gentle Shell subscription usage integration via `gentle-pi:usage-source/v1` (active-bucket scoping + post-turn refresh in CLI and GPUI Desktop), plain-text status bar fallback (`agy-quota`) for standalone Pi, and once-per-threshold low-quota warnings.
- `/agy-native doctor` host detection (`Pi`, `Gentle Shell`, `Gentle Shell Desktop RPC`), home-path redaction, and cached quota summary.
- `agy 1.5.25` compatibility baseline (`compat/baselines/agy-1.5.25.json`).
- Unit, concurrency, and simulated ACP integration tests (`node --test tests/*.test.ts`) plus CI for Windows, Linux, and macOS.
