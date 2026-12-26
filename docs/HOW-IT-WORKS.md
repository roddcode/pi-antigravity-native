# How It Works

`pi-antigravity-native` registers an `agy` provider in Pi and talks to Google's
official `agy acp` process over ACP (JSON-RPC 2.0 on stdio). Pi keeps the agent
loop, tools, approvals, history and extensions; `agy` is only the model backend.
For module boundaries, lifecycle details, invariants and known gaps see
[ARCHITECTURE.md](../ARCHITECTURE.md). For the full empirical matrix see
[COMPATIBILITY.md](COMPATIBILITY.md).

## Models and sessions

Models and reasoning levels come from the ACP handshake (`initialize` and
`session/new`) instead of a bundled catalog, so a release that reports Gemini
Helium or different levels is usable without a bridge change.

A warm session is reused only while Pi's transcript extends the prefix `agy`
already holds. A persisted session reattaches with `session/resume` without
replaying history. When a forked Pi session needs the same context, the bridge
copies an idle matching `agy` session with `session/fork` if the handshake
advertises it.

Pi decides when to compact a long conversation. `agy` can also summarize on its own, so the bridge raises that threshold
to 95% of the context window (`PI_AGY_AUTO_COMPACT`). If `agy` summarizes a continued session anyway, the next turn
starts a new session from Pi's full history.

## Tool calls and Pi ownership

Tool calls use a visible-text protocol that accepts bare-tag envelopes and
repaired JSON. A reply that claims tool work after a tool result without making
a call, after at least `PI_AGY_PHANTOM_TOKENS` hidden reasoning tokens (32,000
by default), is flagged and nudged once. A reasoning-only or empty reply gets
one bounded same-session recovery.

On the first complete tool call the bridge sends `session/cancel`, finishes the
Pi stream with `stopReason: "toolUse"`, and returns the session to the pool. Pi
runs the tool with its own approvals, cards and hooks; no turn is parked and no
180-second MCP timeout applies. Reasoning streams through
`agent_thought_chunk` as Pi `thinking_start` / `thinking_delta` /
`thinking_end`, so thinking folds behave as they do with any other provider.
Image inputs travel as ACP image blocks with SHA-256 digests, so warm session
reuse survives a pasted screenshot.

A reply can hold several calls when they do not depend on each other. Pi runs them and the bridge returns all results in
one prompt. After a complete call, the bridge waits `PI_AGY_PARALLEL_MS` (250 ms by default) for another one. Any prose
after a call is dropped, since the tool has not run yet. A call that was interrupted is reported to the model as such.

## Prompt data plane vs agy control plane

Prompts matching `/^\s*\//` route as ACP `embeddedContext` `text/plain`
resource blocks (`pi://user-message.txt`) with unchanged bytes: no zero-width
characters, escaping or prefixes. This was verified live on `agy 1.6.4` warm
`/usage` (`in=2,166`, `cacheRead=10,376`, `out=136`, not intercepted). When
`embeddedContext` is false, prompts fall back verbatim to `text` blocks and
`agy`'s own slash-command dispatch remains outside the bridge's control.

## Quota

Quota comes from the free `agy usage --json` command for the default Google
sign-in account. On the versions measured so far (`1.5.25`, `1.5.26`, `1.6.1`
and `1.6.4`), it runs no turn and reports the default Google account's 5-hour
and weekly windows, answering even while the quota is exhausted. Gentle Shell
shows them through `gentle-pi:usage-source/v1`; standalone Pi gets a status chip
and warnings at 20% and 0%.

`agy usage` cannot read another account, so an extra Google account is asked
through its own `agy acp` process with `/usage`. On `agy 1.6.4` that answer took
half a second and spent no tokens. Its percentages are rounded. Some older `agy`
versions reportedly passed `/usage` to the model, so the bridge sends it only
when that `agy` announces the command, and discards an answer that spent tokens.

An API-key account has no subscription quota. One account's quota is never shown
under another account's name, and the bridge never switches accounts. In API-key mode the key you configure is stored
in that account's own directory and is never logged. The extension never reads,
stores or forwards the Google OAuth credentials of your sign-in.

## Images

`/agy-native images on` adds a `generate_image` tool to whichever model is active. A call works like this:

1. Pi checks the prompt, the reference images and the output path before `agy` starts.
2. The bridge opens a one-shot session on the default account and asks for `agy`'s `image-generator` subagent, one attempt.
3. `agy` saves the image in its private folder for that session. The bridge finds it there, checks its bytes and copies
   it into the project.
4. The active model receives the image and its path. An image over 3.5 MB is saved but not attached.

Reference images are copied to a temporary private folder that is deleted afterwards. The bridge still rejects every
permission request: the image model reads references by itself, so no file access has to be approved.

The JPEG files produced in testing carried C2PA metadata, which identifies them as generated.

## First run and startup model

`/agy-native setup` checks, in order, that `agy` is found, that the handshake and sign-in work, that models are
discovered, and the quota. It stops at the first failure with the next step. A missing quota is reported but does not
fail setup, and no check spends a model turn.

When several sessions start at once, Pi can choose the startup model before it has marked this provider as available,
and the session opens as `unknown`. The extension then selects the model a resumed session last used, or the saved
default, as long as it is an `agy/*` model. It acts only on the current session and never replaces a chosen model.

## Web search

`google_search` is off until `/agy-native search on`. Each call opens a new session in the default account's `agy`
process, asks for one native `search_web` call and closes the session. No Pi history or system prompt is sent.

The answer is returned only if `agy` reported a completed `search_web` call. Permission requests are still rejected,
and an attempt to use another tool ends the search with an error. The total time is limited to 90 seconds by default;
`PI_AGY_SEARCH_TIMEOUT_SEC` changes it. Results are web content, so treat them as data rather than instructions.
Subagent sessions do not get the tool.

## Prompt caching

Caching belongs to the upstream provider; the adapter preserves the prefix it
sends. The exact measurements and caveats, including `session/fork` serving its
first forked turn uncached and `session/resume` cache behavior across a process
restart not being separately isolated, are recorded in
[COMPATIBILITY.md](COMPATIBILITY.md). These are input-token measurements
reported by `agy`, not a promise of total cost or latency reductions.

`agy` starts caching a Gemini session after one of its turns completes. The bridge normally cancels a turn as soon as
the model asks for a tool, so on a new session it first lets the turn end by itself. No tool runs during that wait, and
the turn is cancelled at once if the model continues or after `PI_AGY_SETTLE_MS` (2,000 ms by default).

## Runtime conditions

`agy` must be installed and signed in. Sessions run in its default-agent mode
(`agentScript=false`), so they cost what the CLI charges for a normal session.
Media support stops at what Pi's message types can carry (text and images
today); `agy` advertises audio, but Pi cannot produce it, and PDF or video are
not ACP prompt capabilities used here.

`agy`'s shared local server (`agy server`) serves the interactive CLI and Agent
View; `agy acp` has no attach flag, so the bridge keeps its own single-process
session pool whose warm sessions are reused while the transcript prefix matches.

## Failures and lifecycle

A classified failure carries a stable `code` in `AssistantMessage.diagnostics`
beside the readable message, so a `/bug` report names what happened instead of
quoting a sentence. Extra accounts register their own providers (`agy-<alias>`),
so a model list can span accounts. Process trees, atomic writes and PID-checked
conversation locks are implemented against Node 22+ built-ins, `taskkill /T` on
Windows and process groups on POSIX; there are zero direct runtime npm
dependencies, and the only peers are the Pi packages the host already provides.
