# Changelog

User-facing changes to `@roddcode/pi-antigravity-native`.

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
