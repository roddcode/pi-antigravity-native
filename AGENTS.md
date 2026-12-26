# AGENTS.md: Operational Bootstrap

## Scope

`@roddcode/pi-antigravity-native` is a Pi Coding Agent provider extension bridging Google's official `agy acp` server. Do not add harness features, custom UI frameworks, memory stores, or runtime npm dependencies.

## Project goal

Be the best way to use Antigravity models in Pi and Gentle Shell. Decide with these rules:

1. **The host leads.** Pi owns the loop, tools, approvals and history. Use what Pi and Gentle Shell already offer before adding anything.
2. **Gentle Shell is a first-class host.** A feature is finished when it works there too: native quota, subagents, more than one session.
3. **Fewer turns, fewer tokens, less waiting.** Measure real sessions before and after, and fix the largest cost first.
4. **Claims need evidence.** Record the version, the system and the numbers. Say what was not tested.
5. **Learn from every project, write our own.** Read how others behave, reproduce the problem here, then design and test the fix in this codebase. Copied code keeps its notice in `THIRD_PARTY_NOTICES.md`.
6. **A new user succeeds in minutes.** Setup, errors and docs say what to do next.

## Commands

```sh
pnpm install                  # install devDependencies (zero runtime deps)
pnpm exec tsc --noEmit              # strict TypeScript check
node scripts/preflight.mjs    # REQUIRED before every push: both Node versions, then the process tests on a busy machine
node --test tests/*.test.ts   # unit, concurrency, and fake-ACP integration tests
PI_AGY_QUALIFY=1 node --test tests/live-qualification.test.ts   # opt-in, real signed-in agy, spends quota
node compat/probe-cli.ts      # free live drift probe against installed `agy` (0 tokens)
npm pack --dry-run            # verify published tarball contents
npm pack --json               # filename, files, shasum (SHA-1) and integrity (SHA-512)
```

## Non-obvious constraints

- **Zero runtime dependencies:** `package.json` must not add `dependencies`; rely on Node 22+ built-ins and Pi `peerDependencies`.
- **Never pass `--agent` or `systemPrompt.append` to `agy acp`:** `agy 1.5.17` billed custom-agent sessions (`agentScript=true`) at ~4x quota. Users report that Google reverted it (google-antigravity/antigravity-cli#1890); measure it here before changing this rule. Keep default-agent mode (`src/acp/staging.ts`, `src/session-pool.ts`).
- **Nothing parked:** Tool calls must end the active ACP turn and return `stopReason: "toolUse"` to Pi: by cancelling it, or on a session with no completed turn, by letting `agy` end it within `PI_AGY_SETTLE_MS` so the prompt gets cached. Never hold open HTTP/RPC requests waiting for Pi tool execution.
- **No credential access:** Never read, log, or forward OAuth tokens; strip `GEMINI_API_KEY` / `GOOGLE_API_KEY` from spawned `agy` environments unless an account is explicitly in `api-key` mode.
- **Windows first-class:** All tests and process cleanup (`src/acp/process-tree.ts`, `src/atomic-write.ts`, `src/conversation-lock.ts`) must pass natively on Windows without POSIX-only shell assumptions.

## Tests that CI will not break

0.6.0 failed CI twice with a green local suite. Both causes are now checked by `scripts/preflight.mjs`; do not push without it, and do not rerun CI hoping for a pass.

- **Test on Node 22 and Node 24.** A test that awaits something only an `unref()` timer will end is *cancelled* on Node 22, and a cancelled test fails CI while `fail` says 0. Keep a handle alive in the test.
- **Never read another process's log once.** The caller is answered before the fake `agy` writes what it received. Wait for the line.
- **A time limit under test must not include starting a process.** Warm the pool first, and allow seconds, not milliseconds.
- **Upper bounds are only for stuck tests:** use 10 to 30 s. CI machines are several times slower than a laptop.
- **When CI fails, read the job log first** (`gh api --allow-escape-sequences repos/<owner>/<repo>/actions/jobs/<id>/logs`), reproduce it here, then fix every test with the same pattern.

## Mandatory gates by change type

| Change | Required verification |
|---|---|
| `src/tool-protocol.ts`, `src/native-tools.ts` | `pnpm exec tsc --noEmit` + `tests/tool-protocol.test.ts` + `tests/native-tools.test.ts` |
| `src/stream.ts`, `src/session-pool.ts`, `src/acp/*` | `pnpm exec tsc --noEmit` + `tests/acp-integration.test.ts` |
| `src/quota.ts`, `src/account-usage.ts`, `src/doctor.ts` | `pnpm exec tsc --noEmit` + `tests/quota.test.ts` + `tests/account-usage.test.ts` + `tests/extension.test.ts` |
| `src/setup.ts`, `src/model-recovery.ts` | `pnpm exec tsc --noEmit` + `tests/setup.test.ts` + `tests/model-recovery.test.ts` |
| `src/search.ts` | `pnpm exec tsc --noEmit` + `tests/search.test.ts`; keep the ACP permission policy reject-only |
| `src/image.ts`, `src/optional-tool.ts` | `pnpm exec tsc --noEmit` + `tests/image.test.ts` + `tests/search.test.ts`; keep the reject-only policy and writes inside the project |
| `src/config.ts` | `pnpm exec tsc --noEmit`; update `docs/CONFIGURATION.md` in the same change |
| `src/conversation-lock.ts`, `src/atomic-write.ts` | `pnpm exec tsc --noEmit` + `tests/conversation-lock.test.ts` |
| `agy` version upgrade | `node compat/probe-cli.ts` + update `compat/baselines/` & `compat/matrix.json` |
| Release / packaging | All tests green + `npm pack --dry-run` + `docs/COMPATIBILITY.md` updated |

## Selective reading map

- Contracts, lifecycle, and invariant enforcement: [ARCHITECTURE.md](ARCHITECTURE.md)
- Trust boundaries, secrets, and permissions: [SECURITY.md](SECURITY.md)
- User-level explanation of sessions, tools, quota and search: [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)
- Environment variables and defaults: [docs/CONFIGURATION.md](docs/CONFIGURATION.md)
- Verified hosts, OS, and `agy` versions: [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)
- Upstream attributions: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

## Definition of Done

1. `pnpm exec tsc --noEmit` exits 0.
2. `node scripts/preflight.mjs` passes on Windows (Node 22 and 24, and under load).
3. No unverified claims added to `README.md` or `docs/COMPATIBILITY.md`. User-visible changes update `README.md` and `README.es.md` together.
4. Any new invariant has a deterministic test or is explicitly marked `GAP` in `ARCHITECTURE.md`.
