# Progress

## Phase 0: Project Setup

These items record the setup as it was built. Temporal has since replaced Inngest ([orchestration-temporal.md](design/orchestration-temporal.md)).

- [x] Initialize Node.js project (`package.json`, `tsconfig.json`, Biome, Vitest)
- [x] Set up TypeScript build (tsx watch for dev, tsup for production)
- [x] Install core dependencies (Anthropic SDK, Drizzle, Zod v4, Pino, Remeda, neverthrow, ts-pattern, etc.)
- [x] Set up directory structure (`src/agent/`, `src/transport/`, `src/db/`, `src/inngest/`, `src/llm/`, `src/memory/`)
- [x] Docker infra via testcontainers (`scripts/dev-infra.ts`, `dev/containers.ts`)
- [x] Drizzle schema — 9 tables across two stores (`agent/store/`, `transport/store/`)
- [x] Generate Drizzle migration and verify against PostgreSQL
- [x] Set up Inngest — SDK installed, Docker container configured, events typed
- [x] End-to-end message pipeline — LLM abstraction, agentic loop, Inngest orchestration
- [x] Unit tests — 115 tests (31 PGlite store tests + 84 mocked tests)
- [x] Verify Hindsight connects to PostgreSQL + pgvector
- [x] Main entrypoint (`src/main.ts`) — `serve` and `seed` commands
- [x] Seed script (`src/seed.ts`) — idempotent database seeding for single-user deployment
- [x] Three-tier test structure — unit (PGlite), integration (Docker + in-process), e2e (Docker container)
- [x] CI pipeline — typecheck, lint, unit tests, integration tests, Docker-based e2e, Codecov coverage, JUnit test reports
- [x] Slim Hindsight image for tests — llmock fixture replay, no Ollama dependency
- [x] Basic health check endpoint (HTTP) — `GET /health` with IETF `application/health+json` body, bound to `0.0.0.0:9090`, liveness-only
- [x] Liveness checks ([design/liveness.md](design/liveness.md), Rollout step 2) — the check registry, `/health`'s `warn` status with `checks` for a valid web session, the `cogmo.check.status` gauge, verdict log lines, and the Telegram receive loop's sub-state
- [x] Cron heartbeats ([design/liveness.md](design/liveness.md), Rollout step 3) — a `crons:heartbeat` entry per scheduled function, read from its Temporal Schedule and last completed run
- [x] Memory health ([design/liveness.md](design/liveness.md) → Memory) — `memory:recall`, whose probe also ends the skipping of auto-recall during an outage, and `memory:operations` for a Hindsight operation stuck in `processing`

## Phase 1: MVP — Conversation + Memory

The minimum useful system: talk to it, it remembers things.

- [x] Agentic loop as a durable function — event-driven, with each Claude call and tool execution an activity of its own
- [x] Typed LLM calls — `chatTyped()` with Zod schemas, `responseFormat`, `ThinkingBlock`, retry with feedback injection
- [x] Telegram adapter — grammY, long polling, DMs only, `AdapterModule` contract
- [x] Channel registry — table-driven adapter discovery via `AdapterModule` + `satisfies` barrel
- [x] Direct channel adapter — registered clients over HTTP, reply feed
- [x] Memory: Hindsight integration — `retain()`, `recall()`, `reflect()`
- [x] Memory: 4 networks (world, bank, opinion, observation) — tag-based classification (`network:world/bank/opinion/observation`), Observer extraction with `chatTyped()`, `retainBatch` with `observation_scopes: "per_tag"`
- [x] Memory: route intention gate — profile-level `auto_recall` setting (`off/always/heuristic/llm`), heuristic gate skips greetings/acks/continuations
- [x] `memory_recall` and `memory_retain` tools for the agent
- [x] Core memory blocks — DB table, `core_memory_update`/`core_memory_read` tools, injected into system prompt
- [x] Auto-recall — embed user message each turn, show the memories in the turn's context block (user-role, stored with the turn, deduplicated against earlier turns)
- [x] Post-conversation Observer — Temporal function triggered by `conversation/idle` event (Stage 1 evolution)
- [x] Instruction file (Stage 1 evolution) — correction extraction via chatTyped(), persisted to steeringRules with graduation + consolidation
- [x] Steering rules table in PostgreSQL — injected into system prompt per invocation
- [ ] Explicit instructions as rules — `rule_set` / `rule_remove`, per-user ownership, `/rules` and `cogmo rules` ([design/evolution.md](design/evolution.md) → Explicit Instructions)
- [ ] Append-only transcript — history append-only within an epoch, checked by a transcript head ([design/prompt-caching.md](design/prompt-caching.md) → Append-only Transcript). In use; left are one prefix per conversation and Rollout steps 8 and 10 (todo.md)
- [x] ~~Internal tag stripping~~ — removed; native thinking blocks + tool calls cover the use cases
- [x] Crash recovery — a turn resumes from its stored iterations and tool results; contract documented in `design/crash-recovery.md`
- [x] Session lifecycle — idle timer, resolveSession staleness, `/new` command, debounce wiring
- [x] Context window management — countTokens() on LlmProvider, model registry, three-layer compaction pipeline, pair-aware compaction, durable summaries (`conversation_summaries`) written by the 80%-budget strategy and by `/compact`
- [x] Full tool invocation history — messages.content stores ContentBlock[] (text, tool_use, tool_result, image, thinking), not just final text
- [x] Message batching — the debounce router on Temporal, with turns admitting by explicit batch membership and a busy policy (design/turn-batching.md)
- [x] Response routing — source routing via DeliveryRouter, getSourceSessions + getReceiveAllSessions
- [x] Telegram auth — user ID allowlist via `user_identities` DB rows, enforced by the adapter's sender gate (`senders.admits`), which drops a stranger's update silently
- [x] System prompt assembly — auto-generated from tool registry + service guidance + conditional onboarding
- [x] Streaming responses — unified DeliveryRouter, StreamingAdapter/StreamHandle, TelegramStreamHandle
- [x] Web tools — web_search (Tavily), web_answer (Perplexity Sonar), fetch_url (readability + SSRF)
- [x] File tools — read_file/write_file/list_files via S3 (MinIO), Service.files namespace
- [x] Image support — ImageBlock type, Anthropic + OpenAI adapters, Telegram photo handler, AttachmentStore
- [x] OpenAI-compatible LLM adapter — covers OpenAI, xAI, OpenRouter via official SDK
- [x] Store pattern — `agent/store/` and `transport/store/` with interfaces + Drizzle implementations
- [x] Transport layer — `Adapter`, `Transport` interfaces, event-driven inbound pipeline (`inbound/arrived`, `response/ready`)
- [x] Unified delivery — `DeliveryRouter` replaces per-channel respond functions, handles streaming + batch
- [x] neverthrow at Transport boundary — `emit()` and `createConversation()` return `Result<T, TransportError>`
- [x] `#private` fields + `private constructor` + `static async create()` on all classes
- [x] Console script — `scripts/console.ts`, standalone readline + DB polling client
- [x] Encrypted secrets at rest — `secrets` table, AES-256-GCM via `@noble/ciphers`, HKDF key derivation via `@noble/hashes`, `_FILE` Docker secrets convention, `ConfigResolver` (DB-first env-fallback), `gen-key` CLI
- [x] Multi-provider LLM — `llm_providers` table, `model_providers` routing table (position-based priority), provider dispatch in bootstrap via model → provider resolution, Anthropic + OpenAI-compatible adapters
- [x] Channel management — `createIdentity`, `updateChannelCredentials`, `removeChannel` on transport store, identity resolution wired in `createConversation`
- [x] Seed refactor — `src/setup/seed.ts` with named exports, reusable by wizard and CLI
- [x] Guided setup wizard — `cogmo setup` via `@clack/prompts`, provider validation (`/v1/models`, `getMe`), Telegram channel + allowlist, re-runnable (Keep/Modify/Skip), `--reset` scopes, `--non-interactive` mode (fully reads `COGMO_*` env vars with `_FILE` support, validates before writing, idempotent on re-run), post-setup "how do I know it's working?" block with bot username
- [x] Telegram response formatting — `marked` + custom HTML post-processor, `renderOutput` on AdapterModule, `steering_rules.channel_type` scope, channel-scoped rules seeded at setup
- [x] Image generation — `generate_image` tool via Vercel AI SDK + `@ai-sdk/fal`, curated model catalog, mid-stream delivery via `tool_result` events in Telegram stream handle, batch delivery step-wrapped, integration test via scoped `fetch` injection (fal-mock)
- [x] Agents-as-tools (sub-agents) — `sub_agents` catalog binding a routable model to a `subagent__<name>` tool, v0 text-in/text-out delegation to a tool-free specialist (orchestrator holds the tools), per-profile via `tool_set` globs (no join table), `cogmo subagent add/list/remove` CLI

## Phase 2: Scheduling + Ingestion

The agent does things on its own, not just when you talk to it.

Phase 2 is anchored on one new primitive — **user/agent-defined scheduled tasks** — that subsumes "morning briefing", ingestion polling, and any "remind me at X" surface. Static cron functions stay for system-wide maintenance (reapers, cleanup). See [scheduling.md](design/scheduling.md) → Agent Self-Scheduling.

- [x] Post-conversation extraction — Observer on `conversation/idle` (shipped in Phase 1, triggered by the idle timer once a conversation goes quiet)
- [x] Human-in-the-loop — Telegram callback buttons over DB-parked state (shipped via coding slice 2 plan approval + slice 3 tool gate; reusable primitive). Plan approval parks the task at `awaiting_approval`; the tap's event resumes it in a separate function (`coding-task-execute`).
- [x] Concurrency control — per-conversation FIFO (shipped: the per-conversation Temporal lane that chat turns and pipeline stages share); global cap deferred until measured
- [x] `scheduled_tasks` table + 1-min ticker dispatcher — DB-backed registry for recurring (croner cron + IANA timezone) and one-off (`runAt`) tasks; the ticker locks due rows with `FOR UPDATE SKIP LOCKED`, advances `next_run_at` in the same tx, and fans out `agent/scheduled-task.fire` with bus-dedup id `${taskId}:${scheduledFor}`; `catchup_missed` selects one-fire-per-outage vs. drain
- [x] `schedule_task` / `list_tasks` / `remove_task` agent tools — cron and `runAt` validation, per-user task cap, structured errors the model self-corrects from; `schedule_task` keys its row on the durable tool call's idempotency key
- [x] Synthetic conversation turn on fire — the fire handler reuses the engaged conversation or rotates onto a fresh one, persists a `source='scheduled'` inbound carrying the scheduled-for timestamp (so the model is self-aware about catch-up), and re-enters `handle-message` via `inbound/arrived`
- [ ] Wizard recurring-tasks step — optional, opt-in flow for "morning briefing at 7:30am" and similar; writes one `scheduled_tasks` row; re-runnable, removable via `/schedules`. Morning briefing is one *instance* of the primitive, not a special-cased function.
- [x] `/schedules` channel command — view enabled + disabled, disable/enable/delete; identity-checked transport entry point (mirrors `/skills`)
- [ ] First ingestion agent: Gmail (MCP) — depends on MCP client Phase D (OAuth 2.1 + DCR, see todo); polling cadence is itself a `scheduled_tasks` row that runs an ingestion prompt
- [ ] First ingestion agent: Google Calendar (MCP) — same shape as Gmail
- [ ] Dual-mode monitoring for ingestion — embedding scan first, LLM only when relevant

(Subscription-backed background coding tasks live in Phase 6 via `claude -p` / `codex exec` subprocess — see [Phase 6: Autonomous Coding + Sandbox](#phase-6-autonomous-coding--sandbox). The Agent SDK path is not used here; it requires API keys, not subscriptions.)

## Phase 3: Skill Library + More Integrations

The agent extends its own capabilities — authors small Python programs ("skills") that run in sandboxed workers, invoked as LLM tools or on cron. Design: [skills.md](design/skills.md).

### P3.1 — Foundation

- [x] Skills store — `skills`, `skill_deploys`, `skill_runs`, `skill_context_calls` tables; Drizzle schema (`src/skills/store/schema.ts`, migration `0017_tough_bedlam.sql`); `SkillStore` interface + `DrizzleSkillStore` impl; PGlite unit tests
- [x] `SkillManifestSchema` — canonical Zod schema in `src/skills/types.ts` (name, description, tier, isolation, triggers, schedule, inputs/outputs, effects, secrets, resources, budget, cost_per_call_usd); `SKILL_EFFECTS` constant; manifest parser in `src/skills/manifest.ts` strips frontmatter, returns `Result`
- [x] Local skills repo bootstrap — `bootstrapSkillsRepo()` in `src/skills/repo.ts` idempotently initializes bare git repo at `$COGMO_SKILLS_PATH`; pre-receive hook enforces "main only via Cogmo" + force-push ban; wired into `src/index.ts` boot path

### P3.2 — Runtime

- [x] Worker JSON-RPC protocol — framing + request/response shapes in `src/skills/protocol.ts`; Zod schemas for `TaskInvoke` / `TaskResult` / `CtxCall` / `CtxResult`; typed Python exceptions → typed TS errors
- [x] Wasm-tier worker (Pyodide) — `runOnWorker()` in `src/skills/worker-wasm/host.ts` forks one child per task under Node's permission model (fs-read grants for the Pyodide distribution, the package cache and the task's wheel directory; `--allow-worker`; `--disallow-code-generation-from-strings`), with `env: {}`, a frozen `jsglobals` of two timers, a `WebAssembly.Memory.grow` cap, `fetch`/`XMLHttpRequest`/`WebSocket` deleted before skill code, the IPC interrupt then `SIGKILL` of the process group (a result after the interrupt is `wall_clock_exceeded`), exit on IPC disconnect and process-group records the boot reaps; dependencies come from a host-fetched, hash-verified wheel directory and a host-filled, hash-verified package cache, with register load-testing native built-ins under the flags; `wasm-lint` rejects imports of `js`, `pyodide_js`, `pyodide.ffi`, `pyodide.code`, `pyodide.http` and `micropip`. Sets `wasmHardened`; `wasmMemoryBounded` waits on the per-child cgroup.
- [x] Container-tier worker — Python subprocess inside a task container (reuses [sandbox.md](design/sandbox.md) `Sandbox` interface), per-run cgroup slice via sandbox cgroup parent. Spawn-per-task shipped in P3.2.A, warm pool in P3.2.B.1, pre-fork supervisor in P3.2.B.2 — `isolation: subinterpreter | recycle` enum honoured at the worker level (recycle retires the worker after its task; subinterpreter is the default fork-per-task model). PEP 734 subinterpreters deferred until ecosystem maturity (see todo).
- [x] Dispatcher (P3.1 shape) — `Dispatcher` in `src/skills/dispatcher.ts` drives a single task over the transport with concurrent ctx-call correlation. Both tiers' channels run on the pure state machine in `src/skills/worker-state.ts`, which the dispatcher shells. Pool warming, min/max worker tracking, replacement-after-N-tasks, health checks deferred until the container tier lands.
  - [x] Pool warming + sizing (container-tier, P3.2.B.1) — `ContainerWorkerPool` in `src/skills/worker-container/pool.ts`: min=1 / max=3, spawn-on-demand up to max, recycle every 500 tasks or 24h age, idle sweep above min after 30min; the pool's bookkeeping runs on the pure machine in `src/skills/worker-container/pool-state.ts`. Wasm-tier (Pyodide) pool deferred — see todo.
  - [x] Pre-fork supervisor (container-tier, P3.2.B.2) — `supervisor.py` runs once per warm worker, forks a fresh child per `task_invoke` (~10-30ms COW from a parent that pre-imports `asyncio` / `json` / `traceback` / `uuid`). Wall-clock kill via `os.pidfd_open` + `selectors.select(timeout=...)` + `SIGKILL`. Children inherit stdin/stdout cleanly (real `os.fork()`), so the existing `runner.py` ctx-bridge runs unchanged in the child. `isolation: recycle` poisons the worker after the task. PEP 734 subinterpreters deferred — see todo.
  - [ ] Deep-walk PyProxy destruction in `pyodide-worker.ts`'s `runTask` — P3.1 destroys only the top-level proxy because workers are one-shot; warm wasm-tier pool would leak nested PyProxies across tasks unless the conversion does a recursive destroy or the wasm bridge (`py/task.py`) uses `pyodide.ffi.create_proxy` discipline. Reactivates when wasm-tier pooling lands.
- [x] Python `ctx` SDK (v1 subset) — `DefaultCtxHandler` in `src/skills/ctx-handler.ts` ships 10 methods: `secrets.get`, `memory.recall`, `memory.remember`, `files.read`, `files.write`, `files.list`, `http.request`, `now`, `user`, `log.info`; manifest-gated; audit row per call. Both tiers ship one `cogmo_ctx` package (`images/skills/src/cogmo_ctx/`) with a bridge each, `ctx.run()` from `task_invoke` and `SkillError` (`skill_failed`, `skill_retryable`), and a skill's pydantic `Input` and `Output` applied by `cogmo_ctx._run.call_run` on both tiers (`input_invalid`, `output_invalid`); its result types and the worker protocol's JSON Schemas are generated from the Zod contract (`ctx-contract.ts`), checked for staleness in CI
  - [x] `http.request` — the wasm tier's only network path (Pyodide has no sockets), performed by the host and gated on the manifest's `network.allow` list, with absence meaning no network. Present in the container tier as well. Stage 1 of `design/skills.md` → Secret exposure and egress control; stage 2's egress proxy (pinned connections, per-run credentials, a row per request) carries it where `COGMO_SKILLS_EGRESS_DIR` is set, with container-tier workers' own sockets and register's sessions; the later stages (placeholder substitution for bound secrets, short-lived credentials) are in todo.md.
  - [ ] `attachments.upload/download` (Service.files via S3) — needed before image-producing skills
  - [ ] `llm.complete` — needed before any skill calls an LLM through Cogmo's provider routing (also unblocks cost tracking in P3.5)
  - [ ] `notify(channel, message)` — outbound delivery via existing `DeliveryRouter` for cron/event-driven skills
  - [ ] `memory.recall.limit` semantics — currently slices client-side from a `maxTokens` budget; decide between adding an item-count `limit` upstream in Hindsight, keeping the client-side slice, or dropping `limit` from the Python ctx surface entirely. Decide once a real consumer materialises.

### P3.3 — Deployment pipeline

- [x] Risk classifier — `classifyManifest` in `src/skills/classifier.ts` runs a tree-sitter Python AST walk over `skill.py` (rules in `ast-rules.ts`), detects undeclared effects (`subprocess.*`, `os.system`, `open(..., "w")`, `smtplib`, `stripe`, …), rejects the deploy with per-effect labels when the manifest doesn't match, and promotes truly side-effect-free skills to the `auto` tier. Stub `classifyManifestStub` retained as the fallback when the parser load throws (logged with `event: classifier_fallback`); it mirrors the declaration-driven gates, including secrets-alongside-network, since `notify` deploys live and a degraded classifier must not be the looser one. UX gate, not a security boundary — `getattr(__import__("os"), "system")(...)`-style bypasses are a known false negative; the container + `effects`-driven secret allowlists carry the actual security weight.
- [x] `register` RPC — `SkillRunner.register({branch})` reads SKILL.md + skill.py from the branch tip, advisory-lock per skill name (`pg_advisory_xact_lock(hashtext("skill_register:" + name))`), no-op + pending-deploy + fast-forward checks, atomic `git update-ref refs/heads/main` + DB upsert in one transaction. Returns synchronous `RegisterResult` (`live` / `pending_approval` / `no_op` / `rejected`).
- [x] `approveDeploy` / `denyDeploy` / `rollback` RPCs — `approveDeploy({pendingId})` advances main + flips deploy to `live` (re-checks fast-forward at approve time); `denyDeploy({pendingId, reason})` resolves the pending row to `denied` (`not_found` / `not_pending` with the row's status when nothing was pending); `rollback({name, toGitSha})` rewinds main + re-classifies the target SHA. Telegram approval keyboard wiring is a follow-up sub-item below.
  - [x] Deploy outcome notifications — `announceDeployOutcome` emits `skills/deploy/outcome` for a live or pending deploy of every register caller (`register_skill`, the coding-task auto-register); `skill-deploy-outcome` posts it on every active chat, live (with Disable) or pending approval (Approve / Deny), with reasons, effects, hosts, secrets, dependencies and schedule, and the auto-register posts its own rejection with its errors; `transport.skills.{approveDeploy,denyDeploy,disableById}` are the identity-checked callback targets; `/skills` and `cogmo skills list` name pending deploy ids; the wasm tier is capped at `notify` until `wasmHardened`, and `auto` stays capped until `reviewPanel` too.
- [x] `register_skill` agent tool — `src/skills/skills-tool.ts` + `Service.skills` namespace; wraps the RPC. `SKILLS_PROMPT_GUIDANCE` sends a new skill to `draft_skill` and a change to `delegate_coding`.
- [x] `cogmo skills` CLI — full surface: `register <branch>`, `approve <pendingId>`, `deny <pendingId> [reason]`, `rollback <name> <sha>`, `deregister <name>`, plus the existing `list` / `run`.
- [x] `/disable <skill>`, `/enable <skill>` channel commands — Telegram shortcuts plus a `/skills` listing surface (enabled + disabled). `/enable` refuses skills whose current sha was never live (denied-on-first-deploy guard); enable/disable are idempotent on already-enabled / already-disabled rows.

### P3.4 — Invocation

- [x] Dynamic tool registration — `handle-message` rebuilds the tool list each turn: clones the bootstrap registry via `ToolRegistry.snapshot()`, then merges in one tool per live skill via `SkillRunner.listToolDefs()` + `buildSkillToolSpec`. Skills registered between turns appear immediately; disabled / rolled-back skills disappear. Source loading is keyed by `(name, gitSha)` so re-deploys invalidate cache automatically. Container-tier SKILL.md body swapping on selection is a follow-up:
  - [ ] Progressive disclosure: swap the full SKILL.md body into the tool description on selection (today the description is the manifest's one-line `description` field only)
- [x] Outputs validation against `manifest.outputs` JSON Schema in `runner.invoke` — ajv-compiled and run before persisting; mismatch becomes `status=error` with the schema-failure detail.
- [x] Cron scheduling — parallel `skill-cron-ticker` (1-min Temporal Schedule, `src/skills/cron-ticker.ts`) locks rows from `skills` where `schedule IS NOT NULL AND disabled = false AND next_run_at <= now()`, advances `next_run_at` via `computeNextRun` shared with the agent-scheduled-prompt ticker, fans out `skills/cron.fire`. The `skill-cron-fire` handler (`src/skills/cron-fire.ts`) calls `runner.invoke` with empty inputs and `trigger='cron'`; manifest-author foot-guns (`required` inputs on a cron-scheduled skill) surface as a `skipped: invalid_inputs` result instead of a retry storm. Disabled / deregistered between tick and fire returns `skipped: skill_not_found` / `skill_disabled`. See changelog `2026-05-19-skill-cron-dispatch.md`.
- [x] At-most-once invocation — `runner.invoke` accepts an `idempotencyKey` parameter and participates in a Stripe-pattern `recovery_point` state machine at the DB layer (`started → dispatched → executed → finished`, `dispatched` written with `deadline_at` immediately before `task_invoke`). Retries with the same key replay or finalize without re-running the skill body. `skill-runs-sweeper` (every 5 min) finishes a run left at `started` for 15 min as `host_lost` and one `dispatched` past its deadline as `result_lost`, re-firing nothing; a keyed retry then replays that error. Cron-fire passes `skill-cron:${skillId}:${scheduledFor}` (same shape as the event-bus dedup id). Conservative refusal on mid-execute crashes via `SkillInflightCrashedError`; future manifest flag `idempotent_invocation: true` would opt into optimistic re-execute. Agent-loop tool dispatch deferred (needs `toolUseId` threaded). Pattern chosen over Inngest-step-splitting after research across Temporal, Brandur/Stripe, exactly-once.github.io, and the transactional-outbox literature converged on "DB-level beats framework-level." See changelog `2026-05-19-skill-runs-idempotency.md` and `design/skills.md` → At-most-once invocation.
- [ ] Skill discovery retrieval layer — `search_skills(query)` tool (semantic search over manifest descriptions). Added when tool-list tokens exceed ~5k or tool-selection accuracy drops on evals

### P3.5 — Telemetry & cost

- [x] `skill_context_calls` audit log — every `ctx.*` RPC persisted with method + target (name only, never value), indexed by `run_id`; retention policy deferred
- [x] `skill_runs` tracking — each run records its `git_sha`, run-as user and profile (null on runs from before the columns), `shadow`, and on failure an `error_kind` (`skill_run_error_kind`; defect, expected, pausing, lost and legacy classes, design/skills.md → Run failures). `resource_usage` JSONB column on `skill_runs` (`SkillRunResourceUsageSchema`, validated on read+write via `jsonbZod`). `wallClockMs` is host-derived from `finishedAt - createdAt` and always set; `peakMemoryBytes` rides back via the `task_result.rusage` block populated by container-tier `runner.py` calling `getrusage(RUSAGE_SELF).ru_maxrss * 1024` just before emit. Wasm-tier (Pyodide WASM) leaves `peakMemoryBytes=null` — `getrusage` is process-wide and would inflate under concurrent workers; container-tier synthesised results (wall-clock kill, supervisor watchdog) also leave it null. See changelog `2026-05-19-skill-runs-resource-usage.md`.
- [ ] Cost accounting — LLM tokens via `ctx.llm.complete()` (pricing table per model), declared `cost_per_call_usd` summed per run, dispatcher enforces daily/monthly budgets from `SKILL.md.budget`. Blocked on `ctx.llm.complete` (P3.2 remainder).

### P3.6 — Skills autonomy

The agent drafts a skill, which goes live after automated checks and either a reviewer panel or the owner's approval. Design: [skills.md](design/skills.md) → Authoring pipeline; slices in todo.md → Skills autonomy.

- [x] Egress proxy — where `COGMO_SKILLS_EGRESS_DIR` is set, a running skill reaches only the hosts it declares; register installs dependencies through it from PyPI, and answers the skill's import and tests with placeholders
- [x] Bound secrets at the proxy (S8) — `ctx.secrets.get` returns a placeholder, which the proxy substitutes only at the secret's bound destination
- [ ] OAuth refresh for bound secrets (S8) — the proxy trades a stored refresh token for the access token it sends
- [x] Skill drafts, first version (S9, S10) — `draft_skill`, spec approval, a coding task, approval of the result ([skill-drafts.md](design/skill-drafts.md))
- [x] Scheduled results — what a scheduled run returns is sent to its user, and the conversation's next turn knows it ([skills.md](design/skills.md) → Scheduled results)
- [ ] Skill drafts, verify stage and automatic rounds (S10b)
- [ ] Review stage (S11) — Claude Code and Codex reviewers in a read-only sandbox
- [ ] Failure handling (S12) — notifications for failed cron and event runs, one re-fire of a cron run that ended in a pausing failure, auto-disable on repeated defects, and audit views

### P3.7 — Deferred (future `[research]`)

- [ ] Inter-skill composition — `ctx.skills.invoke(name, inputs)` orchestrator-mediated, recursion cap, permission intersection
- [ ] Agent-led repair loop — on `skill/failed`, spawn an orchestrator run to diagnose + patch + re-register (aligns with evolution stage 3+)
- [ ] Audit fail-closed semantics for sensitive ctx methods — P3.1 `ctx-handler.#audit` is fail-open: a DB hiccup logs a warn but lets the skill continue, so a successful `secrets.get` can return the value to Python without the audit row landing. Decide (after threat-model review) whether sensitive methods like `secrets.get` should refuse to return on audit failure while low-risk methods like `now()` stay fail-open. (TODO marker in `src/skills/ctx-handler.ts` `#audit`.)
- [ ] Additional integrations (as needed): Strava, banking, GitHub — Phase 3 scope retained

## Phase 4: Prompt Optimization

The agent improves its own prompts.

- [ ] Evaluation rubrics — LLM-as-judge per task type
- [ ] Bootstrapped few-shot — collect passing traces as demos (~20 conversations)
- [ ] Textual feedback in metrics — return *why* a score was low
- [ ] Instruction candidate generation — 5-10 alternatives with tip randomization
- [ ] ACE playbook pattern — living document with delta edits (add/modify/remove)
- [ ] Signal capture table — session signals with reliability ratings

## Phase 5: Signal Pipeline + Evolutionary Search

- [ ] Full capture -> evaluate -> rewrite -> test -> deploy loop
- [ ] Anti-pattern enforcement — no instruction bloat, no contradictions
- [ ] Bounded code mutation with tree-structured archive (Stage 6)
- [ ] Lineage tracing for all evolution changes

(Sandbox execution for generated code is delivered by Phase 6 — see [Phase 6: Autonomous Coding + Sandbox](#phase-6-autonomous-coding--sandbox).)

## Phase 6: Autonomous Coding + Sandbox

Cogmo delegates heavy coding tasks (and evolution-driven code changes) to `claude -p` / `codex exec` running in isolated containers. Design: [sandbox.md](design/sandbox.md), [coding-delegation.md](design/coding-delegation.md).

### P1 — core loop

- [x] Sandbox primitives (slice 1 — partial: `containers` + `cogmo_instances` tables, sibling-container creation, Docker-label lineage, supervisor + crash recovery via instance-label reconcile. Deferred to slice 3: socket proxy, reaper cron, cgroup parent, `networks` + `volumes` tables — they only earn their keep once execute-mode tool calls can spawn child containers.)
- [x] Claude backend (plan-only) — subprocess wrap of `claude -p`, JSONL stream parsing, session-id capture, `plan_ready` event; prompt skeleton with task-specific slots only (repo conventions come from Claude Code's native memory tiers — managed policy + user-global + project — not prompt injection); `coding_tasks` / `coding_repos` tables; `delegate_coding` agent tool + `Service.coding` namespace starts the orchestrator; `cogmo/devbase:slice1` image (Node 24 + claude-code 2.1.119); GHA Container E2E job verifies the runtime delivers userns isolation
- [x] Plan approval + execute (slice 2) — Telegram inline-keyboard gate (Approve / Revise / Cancel) with strict identity check via `transportStore.resolveUser`; atomic `approvePlanIfPending` makes double-tap idempotent; conversational revise (cancel + re-delegate); `ClaudeCodeBackend.execute(ctx, sessionId)` runs `claude --resume <sid> --permission-mode acceptEdits`; durable `coding-task-execute` function reuses-or-recreates the task container; per-task `CodingProgressSubscriber` edits a single Telegram message in place across plan + execute via the new `CodingStreamingRegistry` (in-process EventEmitter pub/sub, matches industry split for token streams); `Service.coding.delegate` becomes the async submit path; admission check lands at the boundary; `pending_verify` enum value (migration 0011) names the post-execute transient between `executing` and `verifying`
- [x] Tool gate (slice 3) — Docker socket proxy with policy on `POST /containers/create` (deny privileged / host-net / host-path binds / dangerous caps; inject runtime + cgroup parent + Cogmo labels) and wholesale block on `/swarm` / `/plugins` / `/nodes`; per-task Unix socket bind-mounted at `/var/run/docker.sock` so child container creation flows through the proxy; reaper cron runs every minute (TTL pass + orphan detection + stale-row sweep + networks/volumes); cgroup parent (`cogmo-task-<id>.slice`) pins every container in the task tree to the same systemd subtree; pure in-process policy table (`src/agent/coding/policy.ts`) classifies tool calls — default-broad allow, narrow prompt set on external state changes only, empty deny set; `ClaudeCodeBackend.execute` drops `--permission-mode acceptEdits` and routes every tool call through stream-json `control_request` / `control_response` over stdin; orchestrator wires `policy.evaluate` + `coding_tool_decisions` log replay + Telegram inline keyboard (Once / Task / Deny) with `step.waitForEvent` blocking until the user taps; new tables `networks`, `volumes`, `coding_tool_decisions` (migration 0012); design markers `Tool gate`, `Proxy Design`, `Reaper`, `Lifecycle`, `Networks/Volumes/Images`, `Crash Recovery`, `Data Model` upgraded to `[confirmed]`.
- [x] Verify + push + draft PR (slice 4) — `coding-task-verify` function on `coding/task/cli-done` drives `runVerify` → `commitAndPush` → `openPullRequest` as activities; status flows `pending_verify → verifying → pushed → pr_open`; SSH-signed commits via per-invocation `git -c gpg.format=ssh -c user.signingkey=<path> commit -S`; HTTPS push via `GIT_ASKPASS` helper material in `${SANDBOX_ASKPASS_DIR}/<task-id>/` mounted read-only at `/.cogmo-askpass/`; draft PR via `@octokit/rest` v22 with title=task.goal trunc 70 chars, body=plan + verify output. New `github_identity:<name>` secret convention bundles `{pat, sshPrivateKey, sshPublicKey}` (atomic by `GitHubIdentitySchema`), per-repo override via `coding_repos.identity_name`. Setup wizard generates an Ed25519 signing keypair via `micro-key-producer/ssh.js` and prints the public key + GitHub settings link. `Transport.repos.cloneAndAdd` + Telegram `/repo add` FSM dialog clones private repos using the bot PAT through a one-shot host-side askpass helper. Schema: `coding_repos.identity_name` + `verify_timeout_seconds`; `coding_tasks.pr_url` replaced with `coding_tasks.pr_metadata JSONB`. Design markers `Flow` / `Git Identity` / `Repo Registry` / `Merge gate` upgraded to `[confirmed]`. WIP-ref push on verify-fail deferred (todo p3).

### P2 — breadth + hardening

- [ ] Codex backend — second `CodingBackend` impl behind same interface
- [x] Proxy authorization boundary — the create and exec allowlist, container and exec ownership, child container rows, upgraded streams (slices 1–4), the image registry-host rule (slice 5a), the network routes (slice 5c), the volume routes (slice 5d) and owned networks and volumes in the container create policy (slice 5e); a registry allowlist is a `p2` in todo.md
- [ ] Devcontainer parsing — honour `.devcontainer/devcontainer.json` via devcontainer CLI
- [ ] Vault socket for credentials — disk-based `.git-credentials` replaced with per-task Unix socket helper
- [ ] GitHub App migration — installation tokens with ~1h expiry
- [ ] Extract sandbox proxy to sidecar — `cogmo sandbox-proxy` subcommand, tRPC control plane
- [ ] Automated self-modification surface — admission & rate limiting (global cap, per-source quotas, failure backoff, user-priority scheduler); wire `trigger_source IN ('evolution','signal_pipeline')` (the plan→execute handoff for those sources is in place — the plan run clears their gate and emits; what is missing is anything that files such a task); expose steering-rules / prompts direct read/write capabilities
- [ ] Coding-scoped steering rules in `DefaultPromptSource` — layer `coding-claude` / `coding-codex` profile rules into the prompt skeleton

### P3 — polish

- [ ] Parallel tasks per repo — raise `max_concurrent_tasks`; install-lock on shared cache volumes (option B), narrow to pip after measurement (option C)
- [ ] BuildKit policy enforcement — gRPC inspection via moby/buildkit SDK; block unapproved `FROM` lines, inspect secret mounts
- [ ] Observer repo-knowledge loop — post-task Observer files a `trigger_source='evolution'` coding task whose goal is a `CLAUDE.md` edit; native Claude Code memory loads it on future tasks (no Cogmo-private store)
- [ ] Plan-age confirmation — "still want to proceed?" Telegram prompt when execution would start >24h after approval

### Test infrastructure & e2e coverage (deferred to broader integration tier)

These items came out of the testing retrospective on PRs #76/#78/#80/#86 (resolved 2026-04-30). They aren't slices of the coding loop itself; some need infrastructure the integration tier lacks (a Telegram Test DC, a real GitHub PAT). Promote to Next individually when it lands.

- [ ] **Reaper actual-Docker integration** — testcontainers-backed test that creates real containers, lets TTL expire, runs `runReap`, asserts containers are gone from Docker AND DB rows are marked `reaped`. Slice G item.
- [ ] **Container teardown on task failure (real Docker)** — task fails during plan/execute → orchestrator's failure cascade → container actually stopped via Docker API (not just `stopTask()` mocked). Slice G item.
- [ ] **Cgroup parent enforcement** — spawn a memory-hog workload inside a task container with a 128 MB limit; expect OOM kill; verify the kernel enforces at the slice level on the rootless daemon.
- [ ] **Buildx siblings** — inside a task container, run `docker buildx build`; verify a buildkitd sibling appears with correct `cogmo.*` labels and the proxy's HTTP/1.1 upgrade handler proxies the gRPC-over-HTTP/2 traffic. Covers the slice 3 `/session` upgrade path end-to-end.
- [ ] **Full delegate→PR e2e** — single test exercising the full flow: real Temporal + real Postgres + real Docker + Claude Code CLI + Gitea (or GitHub test repo). Today each phase has its own integration test; nothing covers all four phases as one flow.
- [ ] **Octokit real-API smoke** — at minimum, validate the `pulls.create` request payload shape against octokit's schema locally (without a real API call). Optionally a manual job against a test-org repo with a stored PAT.
- [ ] **Telegram message delivery integration** — real Telegram Test DC + tgintegration (TypeScript/mtcute), validate progress-message editing, plan-approval keyboard tap. Already noted as `p3` in `todo.md`.
- [ ] **PR-open → Telegram audit invariant** — cross-module test asserting `status === pr_open` produces `coding/task/pr-opened` event AND a Telegram message reaches the conversation's session.
- [ ] **Setup wizard e2e** — fake-tty test running `cogmo setup` with scripted input, asserting config is written correctly.
- [ ] **Version-pinning canaries** — explicit tests that octokit, dockerode, Claude CLI flag set haven't drifted. Pin versions in fixtures and assert the CLI/API surface our code uses still exists. Currently a runtime regression would only surface in an integration test.

### Connectors

A process outside Cogmo that dials in over gRPC and runs part of its work. Design: [connectors.md](design/connectors.md).

- [x] Slice 1 — the gRPC contract (`packages/connector-proto/`), the connector server on `CONNECTOR_PORT`, and `cogmo connector`
- [ ] Slice 2 — coding tasks on a connector
- [ ] Slice 3 — the Paseo connector and a contract suite
- [ ] Slice 4 — channel connectors

## Phase 7: Web UI

Single-user browser cockpit — a chat channel + the admin surface over `Transport`. Design: [web-ui.md](design/web-ui.md).

- [x] Phase 0 — workspace split (`apps/* + packages/*`, backend stays package `cogmo`, `packages/contracts` types-only with a compile-time parity guard, `apps/web` scaffolded)
- [x] Phase 1a — in-process UI server (promoted health server) + oRPC admin API over `Transport` (read surface) + fail-closed auth: server-side session cookie (`web_sessions`) + HKDF-derived login token; trusted-header strategy deferred
- [x] Phase 1b — minimal SPA proof: Vite 8 + React 19, login (token -> cookie) + one `models.list` read screen over a hand-typed oRPC client served via sirv; Dockerfile SPA build stage
- [x] Phase 2a — live streaming chat. Backend: `WebUiAdapter` (SSE `StreamingAdapter`) + `WebStreamRegistry` bridge + chat routes (create / `:cid/stream` / send) + per-tab `receive:"all"` sessions. SPA: `assistant-ui` `ExternalStoreRuntime` + `eventsource-client` SSE reader + `convertMessage`, history load on open (`conversations.getMessages`), new-chat/send.
- [ ] Phase 2b — reconnect durability: per-turn monotonic event sequence + `Last-Event-ID` DB replay so a mid-stream refresh resumes seamlessly
- [x] Phase 3a — app shell + theme. Inverted-L shell (slim section-nav + section pane), cmdk command palette, TanStack Router code-based route tree over the four sections, dark/light toggle (`data-theme` + localStorage), Tailwind v4 OKLCH "Ledger" token system + self-hosted IBM Plex; CHAT wired into its section, MEMORY/AGENT/SYSTEM as placeholder stubs.
- [x] Phase 3b — contract-first oRPC + read-mostly AGENT/SYSTEM screens. `webContract` in `packages/contracts` (server `implement`s it, SPA derives a fully-typed client); `contracts` ships TS source bundled into the server. AGENT (profiles / models / MCP servers / skills) + SYSTEM (scheduled tasks + evolution audit with a detail drawer) as ruled Ledger tables over the typed client, with loading + inline `Result`-error states, replacing the 3a stubs. MEMORY stays a stub (Phase 4).
- [x] Web UI component-test harness — `apps/web` gains a Browser-Mode tier (Vitest Browser Mode, real Chromium via Playwright) beside the Node converter tier; covers the AGENT/SYSTEM screens, `screen-kit`, `use-resource`, `use-theme`, `CommandPalette`, and the `App` auth boundary. CI runs them in a dedicated web-tests job (Chromium installed there).
- [ ] Phase 4 — hero screens: memory browser, coding-task live view, evolution audit
- [ ] Phase 5 — responsive (container-query mobile) + polish + code-split
- [ ] Voice (deferred) — mic-in / audio-out in chat; programmatic OpenAPI channel (deferred)

## Phase 8: User-Defined Pipelines

Free-text pipeline definitions compiled into typed stage envelopes, executed durably with human gates, bounded loops, and long external waits. Design: [pipelines.md](design/pipelines.md).

- [x] Slice 1 — definitions spine: `pipeline_definitions` table + store, `PipelineDefinitionSchema` (Stage / TimeoutAction / StageOutput, ms-style duration grammar), compiler use case (typed LLM contract + deterministic validation pass), Telegram preview + confirm/activate, version flip. Includes a ~10-case free-text → expected-envelope eval set in the record/replay tier. No execution.
- [x] Slice 2 — run engine MVP: `start_pipeline` tool opens an idempotent run on its own conversation (the user's sessions routed onto it); `pipeline-stage-runner` executes one stage per `pipeline/stage.due` with the persist/emit step split; `agentic` stages run as agent turns (persisted as `source='pipeline'` inbounds) under per-stage tool allowlists with pipeline tools always excluded, producing `text`/`json` artifacts; `gate` stages park in the DB at `waiting_gate` with an Approve / Cancel Telegram keyboard, a timeout waiter (`proceed` / `abort` / `remind`), and a resolver whose conditional transition settles tap-vs-timeout races. Linear command-triggered pipelines only — no loops, no `wait` stages, no cron, no Revise.
- [ ] Slice 3 — loops + parked waits + cron + admission: back-edges with iteration reset and the `until` LLM evaluator; `wait` stages with `wait_key` resume and ticker-fired `TimeoutAction` (remind×N re-arm); cron triggers riding `scheduled_tasks`; `queued` status, `max_concurrent_runs`, per-definition quotas. Adds runtime dep `@marcbachmann/cel-js` for wait filters.
- [ ] Slice 4 — integration breadth (independent items): coding delegation invokable from an `agentic` stage (`plan` / `pr_metadata` artifact kinds); first external event source (GitHub PR review via tunnel webhook or ETag poller) to close the review-loop example.

## Monitoring Thresholds (Scaling Triggers)

| Signal | Action |
|-|-|
| RAM pressure or swap | Move to larger host or optimise |
| API costs unsustainable | Evaluate local inference for background tasks |
| pgvector index > 1GB | Evaluate dedicated vector store |
| >50 skills OR tool-list tokens > ~5k OR selection accuracy drop | Add `search_skills` retrieval layer (P3.4), hierarchical organization if still needed |
