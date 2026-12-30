# Testing

## Local Development `[confirmed]`

Direct channel + console script for dev/test. Start infra + app, register the console as a Direct client once, and interact in a separate terminal:

```bash
pnpm dev                # start infra, seed, run the app and the web UI
cd apps/server && COGMO_MASTER_KEY_FILE=.dev/master-key pnpm exec tsx \
  --env-file-if-exists=../../.env --env-file-if-exists=.dev/env \
  src/main.ts direct-client add console   # prints the console's token once
COGMO_DIRECT_TOKEN=<token> pnpm console   # interactive console (separate terminal)
```

The console is a Direct client over HTTP ([transport/direct-ingress.md](transport/direct-ingress.md)): it reads `COGMO_URL` (default `http://localhost:9090`) and `COGMO_DIRECT_TOKEN`, sends each line under its own idempotency key, retrying with it while the server is unreachable, and prints the reply feed from the position it reached at start. It talks on one address, `console`, so a restart resumes the conversation; `/new` closes its session.

## Unit Tests `[confirmed]`

Use Vitest (fast, native TS, ESM). Test what's deterministic:

| Layer | What to test | How |
|-|-|-|
| Store implementations | Drizzle queries against real SQL | PGlite (in-process PG18 WASM), schema from `pushSchema` (`drizzle-kit/api`) |
| Typed LLM calls | Zod schema validation, retry logic | Mock the SDK client, inject known responses |
| Adapter modules | Setup, deliver, inbound handling | Mock Transport, use shared test factories |
| Prompt assembly | System prompt + rules + memories | Mock AgentStore |
| Transport | Session resolution, emit, conversation creation | Mock stores |
| Delivery | Target resolution, rendering, a send per session | Mock stores + adapter |

Shared test factories in `src/test/factories.ts` — `mockAgentStore()`, `mockTransportStore()`, `mockTransport()`, `mockAdapter()`, etc.

**Mock lifecycle:** `clearMocks` is on — Vitest 5's default, which `vitest.config.ts` inherits rather than declares. Vitest calls `.mockClear()` on every spy before each test. Call history (`mock.calls`, `mock.results`, `mock.instances`) resets; implementations and queued `*Once` values set outside the test do not. So a `beforeAll` that installs a `mockResolvedValue` keeps working, while an assertion that counts calls accumulated by an earlier test in the same file will not — count within the test that makes the calls. Dropping an implementation still needs an explicit `mockReset()`, and un-installing a `vi.spyOn` needs `mockRestore()` — `restoreMocks` is off.

Nothing in the suite leans on the auto-clear today — it passes in full with `clearMocks: false`, because tests count calls within the test that makes them, as above. That is the point of the discipline: a Vitest major that flips the default would surface only in tests that broke the rule, which is why the setting is inherited rather than pinned in `vitest.config.ts`.

**PGlite setup:** `src/test/pglite-setup.ts`, a global setup, builds a schema snapshot once per project that lists it, and again before each watch rerun: `src/test/pglite-snapshot.ts`, run as a process of its own so it imports the schema as it is on disk, applies it via `pushSchema` (PG18, so the schema's `uuidv7()` PK default resolves against core) and dumps the data directory. `createTestDatabase()` (`src/test/pglite.ts`) restores that dump into a fresh PGlite and returns the driver-agnostic `Database` type. `truncateAll()` empties every table between tests.

**Naming:** `.test.ts` suffix. `pnpm test`.

## Integration Tests `[confirmed]`

Docker services + app wired in-process. Tests the orchestration pipeline — debuggable, injectable, faster than e2e.

**Infrastructure:**
- Testcontainers started in vitest `globalSetup` (`test/integration-setup.ts`), random ports: PostgreSQL, RustFS, Hindsight (slim), and one Temporal dev server with a namespace per worker slot
- Every container definition lives in `dev/containers.ts`, shared with `scripts/dev-infra.ts` for local dev — including those a single test starts itself (`gitea()`). The `no-inline-test-container` lint rule keeps them there.
- llmock (`@copilotkit/aimock`) runs in-process: one per test file for the app's calls, replaying that file's cassette, and one in `globalSetup` for Hindsight's
- Hindsight reaches its llmock via `host.testcontainers.internal`, published by `exposeHostPort()` in `dev/containers.ts` — not `host-gateway`, which points into the wrong namespace under rootless Docker
- Each test file runs against its own database, cloned from a template `globalSetup` migrates, and its own seeded user — so its own Hindsight bank
- App modules imported directly — `bootstrap()` from `src/index.ts` wires everything

**Isolation:** `test/integration-setup-per-file.ts` gives each file its own database, seeded user (so its own Hindsight bank), llmock, skills repo and Temporal task queue, in its worker slot's namespace, so one fork's events never run in another. Hindsight, RustFS, the Docker daemon and the MCP echo and Telegram mocks stay shared. `.agents/rules/testing.md` → Integration Test Isolation and Cassettes has the detail, the unmatched-request and unused-recording checks included.

**Env injection:** `process.env` mutations in `globalSetup` propagate to Vitest test workers. Dynamic container URLs set via `process.env`, per-file values by the per-file setup, static values in `vitest.config.ts` `test.env`. Test files use normal top-level imports — `createEnv()` in `env.ts` sees all values.

**Naming:** `.integration.test.ts` suffix. `pnpm test:integration`.

| Test | What |
|-|-|
| Pipeline | `bootstrap()` in-process, emit `inbound/arrived` → assert assistant message in DB |
| Hindsight round-trip | `retain()` → `recall()` returns the fact (llmock provides instant deterministic responses) |
| Learning loop | Three conversations through `handle-message` and the Observer → the third turn's request, read from llmock's journal, carries the core-memory block, the rule the first two graduated, and a fact recalled from Hindsight |

## E2E Tests `[confirmed]`

Full deployment-like stack — cogmo runs from its release image. Smoke test.

**Infrastructure:**
- Testcontainers (PostgreSQL, Temporal, Hindsight, RustFS) — started in vitest `globalSetup`
- llmock in-process — replaces both mock-anthropic container and Ollama
- App image: `E2E_IMAGE` when set, which is how CI hands over the tag its bake step
  produced; otherwise `globalSetup` runs `docker buildx bake --load cogmo-e2e`, the same
  bake file CI builds from. That target is `cogmo` minus the GHA cache, pinned to
  `BAKE_LOCAL_PLATFORM` because `--load` imports one platform per tag. Needs the docker
  CLI with buildx. The image stays after the run, so a repeat run can skip the rebuild
  with `E2E_IMAGE=cogmo-e2e`
- Seed and app both run as containers off that image — `withCommand(["seed"])`, then
  `withCommand(["serve"])`

**Naming:** `.e2e.test.ts` suffix. `pnpm test:e2e`.

| Test | What |
|-|-|
| Migrations | The app container applies migrations on boot. Verify tables queryable. |
| Smoke | The worker polls its queue; a Direct client's message over HTTP gets an assistant reply in the DB; the bundled model snapshot and a boundary-sweep query load |
| Skills | `cogmo skills register`, then `cogmo skills run` in a second process, for a wasm-tier skill in the app container -> the bundled host spawns its Pyodide worker |

## Live Tests `[confirmed]`

Real provider APIs, for behaviour a replayed fixture can't show — recorded fixtures carry content, not usage, so replay can't prove a provider actually served a request from its prompt cache.

**Naming:** `.live.test.ts` suffix, the `live` Vitest project. `pnpm test:live`.

- Skipped unless `LIVE=1` and the provider's API key is set; never runs on PRs. The `live` project doesn't load `.env` itself, so export the root `.env` from the repository root and run the tier: `set -a; . ./.env; set +a; LIVE=1 pnpm test:live`.
- The prompt-caching live tests send requests through the wire recorder (`src/test/wire-recorder.ts`), which captures each request body and the provider's usage block, and assert on usage, since model output varies.
- Each run costs real money — keep prompts small and requests few. See `design/prompt-caching.md` → Test Plan → Live tier for the caching scenarios.
- **Evals** measure model behaviour against a labelled fixture set under `test/fixtures/evals/` and report per-case results and summary rates rather than asserting thresholds: one sample per case on a non-deterministic model makes a threshold either too loose to catch a regression or flaky. They fail only when a turn doesn't complete, or never reads the page the case is about, and the doc that owns the behaviour records the numbers. `core-memory-routing.live.test.ts` and `core-memory-multiturn.live.test.ts` report to [memory.md](memory.md) → Core Memory vs Hindsight, `correction-learning.live.test.ts` to [evolution.md](evolution.md) → Stage 1, `injected-page.live.test.ts` to [agents.md](agents.md#security-content-from-outside-confirmed) → Security: Content from Outside, `draft-skill.live.test.ts` to [skill-drafts.md](skill-drafts.md#choosing-the-tool), which sets its pass mark. They share `src/test/live-eval.ts`, which runs the production prompt, tools and agent loop with core memory held in process and every other tool handler stubbed, except that the drafting eval runs the `draft_skill` and `delegate_coding` handlers over a stubbed `Service`. The routing, multi-turn and drafting evals run with no steering rules; the correction eval seeds the Telegram channel rules its conversations would carry. `EVAL_REPEATS=N` samples every case N times; each case reports its pass count, and each summary row its rate over all samples followed by each run's own rate. A sample that throws or degrades counts against a `completed` row and is left out of the others. The deterministic checks and the rate summary live in `src/test/eval-checks.ts`, unit-tested. Their cases are written by hand; [Evaluation Dataset](#evaluation-dataset-research) is a planned held-out set to build from real conversations.

## Mutation Testing `[confirmed]`

`pnpm test:mutation` runs [StrykerJS](https://stryker-mutator.io/) against the `unit` project and writes `apps/server/reports/mutation/mutation.html`. It is a manual tool for security and state-machine modules: CI doesn't run it, no score is enforced, and a whole-backend run isn't practical. `stryker.config.mjs` lists the default modules. `--mutate <path>` picks others, and a glob must exclude tests itself (`--mutate 'src/sandbox/proxy/*.ts,!src/**/*.test.ts'`). A module most of the backend imports, such as `src/util/`, brings most of the unit tier into Stryker's first run, which then outlasts its `--dryRunTimeoutMinutes`. `unit-pyodide` stays out, so `src/skills/runner.ts` and `src/skills/worker-wasm/host.ts` lose their main test files.

- **Read each survivor before writing a test for it.** Code tested mainly in the integration tier survives, and some mutants change no behaviour.
- **Re-check timeouts from a run on a busy machine.** A timeout counts as a kill.
- **Mutants aren't type-checked.** `@stryker-mutator/typescript-checker` needs TypeScript's JS API, which TS 7 doesn't export, so a mutant that wouldn't compile still runs and can survive.
- **Keep `ignoreStatic` off.** Stryker suggests it because static mutants re-run every related test, but an entry in a module-level deny list is a static mutant.

`pnpm test:mutation:skills` runs [mutmut](https://mutmut.readthedocs.io/) over the skills runtime (`images/skills/`) and writes `images/skills/mutation-report.txt`: the survivors' diffs, then the mutants counted as killed by a timeout, a signal, an interrupted run or a failed collection, and any that failed to run. It takes about 40 minutes at its default of four mutants at a time (`MUTATION_JOBS`) and needs Docker (Engine 26 or later, for the volume subpath mount it re-runs mutants with), since every mutant runs in a container: the supervisor SIGKILLs what its `/proc` scan finds, and a mutant of that scan can reach every process the user owns.

- **The black-box suite runs against every mutant mutmut didn't kill.** mutmut tests a mutant only against the tests it saw call the function in-process, and `test_task_isolation.py` runs the supervisor as a subprocess, so it leaves most of the supervisor untested. The script re-runs each against the whole suite, one container per mutant, with the packages resolved to the mutated copy (the `mutation` stage in `images/skills/Dockerfile`).
- **Mutants run as a non-root user.** As root, the test that a task can't open the supervisor's fds through `/proc` skips, and its mutants survive.
- **A run killed outright leaves its volume, containers and image:** `docker volume ls --filter label=cogmo.mutation`, `docker ps --all --filter label=cogmo.mutation`, `docker image ls cogmo-skills-mutation`.

## Skill-Authoring Integration `[confirmed]`

`src/test/skill-authoring.integration.test.ts` drives chat -> `delegate_coding` -> auto-register -> skill invoke on `LocalDockerSandboxClient`, against llmock and a Gitea remote. It proves that a user asking for a skill in chat gets a tool the agent calls on the next turn.

**Why this tier.** The other tiers stop short of the composed seam. `claude-cli.integration.test.ts` runs the CLI's plan and execute on a planted file, with no git, task or register; `pipeline.integration.test.ts` doesn't exercise coding delegation; `skills.e2e.test.ts` registers and runs a wasm-tier skill through the CLI. This suite composes the coding task from plan to PR in a real task container, the commit and push from inside it, the skills repo's pre-submit on the pushed tip, auto-register and skill-tool registration.

**Scenario.**

1. Turn 1 asks for `btc-spot`: fetch the CoinGecko BTC/USD price with `ctx.http.get`, return `{ price }`. The prompt forbids third-party HTTP libraries, declared dependencies and a `requirements.lock`.
2. The agent calls `delegate_coding` against the auto-registered `skills` repo. The profile's `codingAutoapproveMode` is `on`, so the plan gate clears without a human tap.
3. The task runs in a task container of the devbase image: plan and execute run the `claude` CLI in it, verify commits and pushes from it, the skills repo's pre-submit dry-runs register on the pushed tip, and the PR opens. The task ends `pr_open`.
4. `coding/task/pr-opened` triggers `coding-auto-register-skill` on the file's Temporal worker, which fetches the PR head branch into the bare skills repo and registers it. The skill is stdlib-only `tier: wasm`, so register compiles no lockfile.
5. Turn 2 ("What's bitcoin at? Use the btc-spot skill.") lists the `btc-spot` tool and calls it, named so the turn tests that the new tool runs, not which of it and `web_answer` the model prefers; the skill runs in the wasm-tier Pyodide worker.
6. The reply lands on the Direct client's feed.

**What's asserted vs what's input noise.** The LLM is input noise; assertions pin the deterministic contract.

| Assert (deterministic) | Don't assert (model-drift bait) |
|-|-|
| Coding task reaches `pr_open` | Plan and `SKILL.md` wording |
| Its `presubmit_verdict` is `passed`, on the tip its PR names, and the PR's head is the task's branch | The verdict's risk tier, the tip's sha |
| A `skills` row named `btc-spot` exists | Tool arguments the model chose |
| The skill's newest finished `skill_runs` row has `status: "success"` and `output.price` equal to the stand-in network's figure | Number of edits the CLI makes |
| A feed entry at the client's address, delivered after turn two's request, carries the stand-in network's figure | Exact reply text, wall-clock duration |

**What runs and what replays.** Only Anthropic's `/v1/messages` replays, for the host agent loop and the in-container CLI alike, from the suite's one cassette; the CLI reaches the file's llmock at `COGMO_TEST_HOST_ADDRESS`, or the bridge gateway on a rootful daemon, as in `claude-cli.integration.test.ts`. Everything else runs in both modes: the task container and its CLI, git, the pre-submit, register, Temporal and the skill's run. The CLI's tool calls execute against the replayed answers, so the commit the container pushes in replay is the one the pre-submit judges.

A fixture matches on the model, the turn index, whether the turn carries a tool result, and the text of the session's prompt. Tool results are not in the key, so a sha or a timestamp in a tool's output never misses. The prompt text carries the CLI's environment and deferred-tools reminders, and, for an author with a shell, its git status, and `normalizeContent` (`test/llmock-setup.ts`) masks what differs per run: the date, the host kernel, the task branch (`cogmo/<task id>`) the plan prompt and the git status name, the short shas under the git status's `Recent commits:`, the durations and object ids in the suite output a fix prompt quotes, the position there of pytest's missing-file error and pyrefly's summary (stderr is captured apart from stdout), and the exit-plan reminder's sentence naming the plan file, which the CLI writes only when the file exists: a replayed `Write` targets the recording's plan file, not the one the replay's random slug names. The session env pins the tool list ([coding-delegation.md](coding-delegation.md) → CLI invocation contract, `CLAUDE_CODE_DISABLE_FEATURE_FLAGS`).

**Task container.** A task image runs as uid 1000 (`vscode`), which in production is the app's own uid on the daemon ([sandbox.md → Runtime](sandbox.md#runtime-confirmed)). Here the app is the test process on the host, which a rootless daemon maps to uid 0 in a container, so `vscode` can neither write the host worktree nor pass git's ownership check. So the suite builds a test image from `cogmo-devbase:test` that runs as the test process's uid in a container: 0 on a rootless daemon, its own on a rootful one. `HOME` stays `/home/vscode`, where the task's home volume mounts, chowned to that uid: the CLI keeps its session state there at mode 0700, and a task container's root has no capability to bypass that. `IS_SANDBOX=1` lets the CLI take `bypassPermissions` as root. `COGMO_DEVBASE_IMAGE` names it, `COGMO_SKILLS_IMAGE` names `cogmo-skills:test`, and `COGMO_WORKTREES_DIR` a temporary directory.

**Skill network.** The authored skill's `ctx.http` call is answered in-process by a stand-in network: a resolver and a `fetch` passed through `BootstrapOptions.skillCtxHttpOverride`, serving the one CoinGecko endpoint the skill calls. It applies in record mode as well as replay. The cassette covers the model, not the skill's own request, so without it the suite would depend on a public API's uptime and rate limits and fail offline. The allowlist and address checks still run against what the stand-in answers, since the override replaces the network, not the policy. A loopback stub server is not an alternative. A manifest can list `127.0.0.1` in `network.allow`, but the resolved-address check refuses loopback, so reaching a local server would take an injected resolver that misreports its address. That goes around the guard instead of through it. For the same reason the override takes both halves or neither: a resolver alone would pass the guard on its own answer while the global `fetch` connects wherever the name really points.

**Git remote.** The skills repo's remote is a repo on a Gitea container (`gitea()` in `dev/containers.ts`) in both modes, at `http://<host address>:<port>/…`: a TCP forwarder in the test process listens on the host address and relays to the mapped port, since a daemon may publish it on loopback only, which a task container can't reach. The repo is private. The task container's push and the pre-submit's fetch authenticate with the token Gitea mints for the test user, the container's through the askpass helper, so a session that can't read its credentials fails. Registration's mirror push of `main` sends the identity only to an HTTPS remote, so here it fails and is logged; the suite asserts the skill registered locally. `beforeAll` pushes an empty commit as `main`, which the skills repo fetches before the boot. A stub Octokit answers `POST /pulls` and throws on any other call, so neither mode reaches GitHub or needs a token for it.

**Fixtures.** `RECORD=1` records the llmock misses into `test/fixtures/recorded/suites/skill-authoring/`: the host loop's two turns on `claude-sonnet-5` and the CLI's sessions on `claude-haiku-4-5-20251001`, thinking off. llmock records only misses, so a re-record deletes the cassette first. Re-record on an agent prompt, model or tool registry change, a coding prompt or CLI flag change, and a `CLAUDE_CODE_VERSION` bump. The skills repo's author loads no `CLAUDE.md`, setting or git status into its prompt, and what it reads by tool is not in the key, so a change to those replays: the CLI repeats the recorded edits on the new tree, and the pre-submit judges the result. A recording that took a fix pass also keys on the suite output its fix prompt quotes, so a toolchain change that alters that output, such as a new Python or ruff, needs a re-record.

**Where it runs.** The suite skips unless `cogmo-devbase:test` and `cogmo-skills:test` are on the daemon, and on a rootless daemon unless `COGMO_TEST_HOST_ADDRESS` is set. The integration job has neither image. Container E2E (`.github/workflows/container-e2e.yml`) runs it, and fails on the skip.

**Cost and cadence.** Replay costs nothing. A record run calls Anthropic only, through llmock: about five host requests and a few dozen CLI requests on Haiku, under $1. It needs `ANTHROPIC_API_KEY` and the images, runs locally, and the operator commits the cassette; the test file's header has the command.

**Non-goals.**

- Not a regression test of the model. Its answers are the cassette, so a change in what it would write shows only when a re-record breaks the orchestrator's contract with it.
- Not a perf benchmark. No duration threshold.
- One stdlib-only skill. The deps path is not composed here: `runner.container.integration.test.ts` covers a container-tier skill populating its venv from a lockfile.

## Coverage Patterns `[confirmed]`

Concrete test recipes that should be applied alongside the tier guidance above. Distilled from the audit of Phase 6 P1 PRs (#76 / #78 / #80 / #86), shipped 2026-04-30.

### JSONB raw-SQL bypass tests

Every JSONB column has a Zod schema enforced at the store boundary on **both** read and write (AGENTS.md → Architecture Rules). Tests must exercise both directions — write-side via `insertX({ malformed })` is the easy half; read-side requires bypassing the writer:

```ts
await db.execute(sql`UPDATE <table> SET <col> = '{"junk":true}'::jsonb WHERE id = ${id}`);
await expect(store.getX(id)).rejects.toThrow();
```

Reference: `src/skills/store/store.test.ts` "rejects malformed classifier_log via raw SQL on read"; `src/sandbox/store/store.test.ts` for `containers.labels` / `resource_limits` etc.

### Discriminated-union exhaustive parse tests

Every union arm should have a positive test (valid input → expected variant) and a negative test (invalid shape → rejected or fallback). Particularly for parsers consuming external streams (CLI stream-json, webhook payloads). Pin the *permissive* arms explicitly — "unknown event type silently dropped" is a contract worth a test, since a refactor that starts throwing would surface as a runtime crash otherwise.

Reference: `src/agent/coding/claude.test.ts → describe("ClaudeCodeBackend stream-json schema robustness")`.

### Store happy-path + error-path coverage matrix

Beyond "insert then retrieve":
- **Atomic multi-field state** — JSONB blobs that group correlated fields (e.g. `worktree_assignment: {branch, worktreePath}`) should have null-until-both-set + reject-half-set tests.
- **Idempotent replay** — store methods invoked twice (an activity's retry) produce the same terminal state without errors.
- **Missing-row behaviors** — `getById("nonexistent")` returns `null`, not throws.
- **Constraint collisions** — UNIQUE / FK violations surface as the right `Err` (e.g. `uq_profiles_user_name` as `profile_name_taken`), and leave the caller's transaction usable.

### Error-path coverage matrix per module

For each command surface (CLI tool, orchestrator function, Telegram command), enumerate and test:
- Invalid args (per Zod schema)
- Missing required effects / dependencies (e.g. `service.coding` not provided)
- External service timeout / auth failure
- Concurrent contention (atomic conditional updates losing the race)
- Idempotent retries
- Cleanup on crash (try/finally invariants pinned)

### Resource cleanup invariants

Every operation that allocates a resource (worktree, container, askpass dir, advisory lock) needs a test asserting the cleanup path runs even when the operation fails mid-flight. The `try/finally` is the typical implementation; the test is a fake sandbox / store where the operation throws and the asserter checks the resource is gone.

Reference: `src/sandbox/supervisor.test.ts` "stopTask wipes the askpass dir even when the cascade kill throws"; `src/agent/coding/teardown.test.ts`.

### Audit row invariants ("every X produces a Y")

Cross-module contracts that no single module test can verify:
- Every coding task that enters `failed` owes one `coding/task/failed` event, recorded in the same transaction.
- Every `ctx.*` skill RPC produces a `skill_context_calls` audit row with method + target.

These belong in **integration tests** that exercise the workflow, the publisher and the audit table together, not in module-isolated unit tests.

### CLI exit-code matrices

For every command surface (Telegram `/repo`, agent tools), enumerate the discriminated error codes and pin the user-visible response per code. Prevents drift where a new error code returns a generic fallback instead of a tailored message.

Reference: `src/transport/adapters/telegram/commands/repo.test.ts`; `src/agent/coding/tool.test.ts`.

### Version-pinning canaries `[proposed]`

Runtime deps with breaking-change history (octokit, dockerode, Claude CLI flag set) deserve explicit tests that the API surface our code uses still exists. Today a runtime regression only surfaces in integration tests; a unit-tier schema validation against the SDK's request/response types catches it earlier.

Not built (progress.md → Phase 6 → Test infrastructure).

### Non-settling-promise regression guards

When a unit test exercises a path whose contract is "this Promise must reject within N ms" (timeouts, watchdogs, deadline-bounded waits), the mock has to model the *absence* of a resolution — a Promise that never settles — not just an immediate rejection. Tests using `await unboundedPromise` rely on vitest's per-test default timeout to fail, which (a) looks like an unrelated flake in CI, (b) doesn't pin the contract the timeout exists to enforce, and (c) often hides the bug because the timeout fires *after* the test reports green via some side effect.

The pattern:

```typescript
// WRONG — silent hang if `wait()` never settles, looks like an unrelated flake
await handle.wait();
expect(...).toBe(...);

// RIGHT — structurally bounded, asserts on the failure the rejection carries
const err = await handle.wait().catch((e: Error) => e);
expect(err).toMatchObject({ failure: { kind: "timed_out", deadline: "total" } });
```

Reference: `src/sandbox/supervisor.test.ts → "timeoutMs: total cap on a held-open stream rejects wait() with a total-deadline ExecError"`. Motivating incident: a 4-day exec wedge on a half-closed stream ([changelog 2026-05-18](../changelog.d/2026-05-18-coding-exec-wedge-resilience.md)) had no unit-tier regression test because earlier tests modelled `wait()` as always-settling.

### Concurrency invariants

For in-process pub/sub (`CodingStreamingRegistry`, `EventEmitter` wrappers): pin listener-set snapshot semantics (subscribers added mid-emit don't fire for the in-flight event), a release during delivery (the event that ends a stream still reaches every subscriber), re-entrant publish, and burst ordering across multiple subscribers. Catches refactors that introduce async dispatch or live-iteration regressions.

For SQL-level atomic operations (`approvePlanIfPending`, `transitionTaskStatus`): the atomic SQL is the contract; module tests verify the discriminated outcomes (`approved` / `already_approved` / `not_pending`). End-to-end "two concurrent Telegram callbacks" tests are deferred to the integration tier with real Postgres.

Reference: `src/agent/coding/streaming-registry.test.ts → describe("concurrency invariants")`.

## Telegram Testing `[confirmed]`

- **Unit:** most adapter tests mock grammY and the Transport. `private-chat-gate.test.ts` drives a real `Bot` through `handleUpdate()`, and `receive-outcome.test.ts` runs real ones against a local HTTP server. Moving the rest onto a real `Bot`, which catches API contract drift, is a `p3` in `todo.md`.
- **E2e (future) `[research]`:** Telegram Test DC + tgintegration (TypeScript/mtcute). Real user on Telegram's test servers. Network-dependent, run on schedule. Tracked as `p3` in `todo.md`.

## LLM Tests (Non-Deterministic) `[research]`

LLM outputs vary. Test with assertions on structure, not exact content:

```typescript
// Good: test structure
const result = await extractMemories(transcript);
expect(result).toBeArray();
expect(result[0]).toHaveProperty('fact');
expect(result[0]).toHaveProperty('network');
expect(['world', 'bank', 'opinion', 'observation']).toContain(result[0].network);

// Bad: test exact content
expect(result[0].fact).toBe("User prefers dark mode");
```

For evolution Stage 4+, use LLM-as-judge rubrics with held-out test sets. Track scores over time — regression = prompt change broke something.

## Mocking External Services `[confirmed]`

| Service | Mock strategy |
|-|-|
| Anthropic API | llmock — fixture-based HTTP server, supports streaming + tool_use; the test file's own instance |
| OpenAI-compatible (Hindsight) | llmock — `globalSetup`'s instance, the one the container reaches |
| MCP servers | Stub client (unit); a real echo server over stdio and Streamable HTTP (integration) |
| Telegram | grammY `vi.mock` (unit), Test DC + tgintegration (e2e, future) |

## Evaluation Dataset `[research]`

Build incrementally from real conversations (Phase 4 prerequisite):

1. After ~20 conversations: extract passing traces as few-shot examples
2. After ~50 conversations: label a held-out set for automated evaluation
3. Score new prompt variants against held-out set before promoting

Store in `evaluation/` directory: `evaluation/traces/`, `evaluation/rubrics/`, `evaluation/held-out/`.
