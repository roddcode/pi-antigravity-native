# Configuration

You do not need any of these settings for normal use. Everyday options live in `/agy-native`.

Set them as environment variables before starting Pi or Gentle Shell. An invalid value falls back to its default.

## Setup and accounts

| Variable | Default | What it does |
|---|---|---|
| `PI_AGY_COMMAND` | `agy` | The Antigravity CLI to run. `AGY_BIN` also works |
| `PI_AGY_HOME` | `<agent folder>/pi-agy-bridge` | Where the extension keeps its own data |
| `PI_AGY_ACCOUNTS` | none | Extra account IDs, separated by commas |
| `PI_AGY_ACCOUNT_<ID>_EMAIL` | none | The Google account expected for one of those IDs |
| `PI_AGY_NO_BROWSER` | off | `1` shows the sign-in link instead of opening the browser |
| `PI_AGY_FOLLOW_DIR` | `~/.gemini` | The `agy` settings folder whose AI credits choice the default account follows. `off` ignores it |

## Quota, cache and tools

| Variable | Default | What it does |
|---|---|---|
| `PI_AGY_PARALLEL_MS` | `250` | How long to wait for another tool call in the same reply |
| `PI_AGY_SETTLE_MS` | `2000` | How long a new session may take to end its first tool turn, so `agy` caches the prompt |
| `PI_AGY_AUTO_COMPACT` | `95%` | When `agy` may summarize a conversation by itself. `off` keeps `agy`'s default |
| `PI_AGY_SEARCH_TIMEOUT_SEC` | `90` | Time limit of one `google_search` call |
| `PI_AGY_IMAGE_TIMEOUT_SEC` | `180` | Time limit of one `generate_image` call |

## Sessions and storage

| Variable | Default | What it does |
|---|---|---|
| `PI_AGY_RESUME` | on | Continues a stored `agy` conversation after a restart. `0` sends the history again |
| `PI_AGY_MAX_SESSIONS` | `8` | Sessions kept ready for reuse, per account |
| `PI_AGY_SESSION_TTL_MIN` | `5` | Minutes before an unused session is closed |
| `PI_AGY_TOOL_TTL_MIN` | `30` | The same, while Pi is running a tool |
| `PI_AGY_IDLE_MIN` | `10` | Minutes before an idle `agy` process is stopped |
| `PI_AGY_KEEP_DAYS` | `7` | Days before the extension's own old conversations are deleted. `0` keeps them |
| `PI_AGY_MAX_REPLAY_KB` | `8192` | Largest history sent when a conversation starts again |

## Failures and diagnosis

| Variable | Default | What it does |
|---|---|---|
| `PI_AGY_SILENCE_SEC` | `120` | Seconds without any sign of life before a turn is stopped. `0` disables the check |
| `PI_AGY_CONTROL_TIMEOUT_SEC` | `60` | Time limit for starting and configuring sessions |
| `PI_AGY_CANCEL_GRACE_MS` | `3000` | How long `agy` may take to accept a cancel before its process is stopped |
| `PI_AGY_BACKEND_RETRIES` | `3` | Failed attempts `agy` may make in a row before the turn is stopped. `0` leaves it to the silence check |
| `PI_AGY_PHANTOM_TOKENS` | `32000` | Hidden tokens after which an answer that ran no tool is asked once to continue. `0` disables it |
| `PI_AGY_TRACE` | off | `1` writes a trace for diagnosing problems |
