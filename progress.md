# Progress

## Phase 0: Project Setup

The setup as it was built. Temporal has since replaced Inngest ([orchestration-temporal.md](design/orchestration-temporal.md)).

- [x] Initialize Node.js project (`package.json`, `tsconfig.json`, Biome, Vitest)
- [x] Set up TypeScript build (tsx watch for dev, tsup for production)
- [x] Install core dependencies (Anthropic SDK, Drizzle, Zod v4, Pino, Remeda, neverthrow, ts-pattern, etc.)
- [x] Directory structure
- [x] Docker infra via testcontainers (`scripts/dev-infra.ts`, `dev/containers.ts`)
- [x] Drizzle schema across per-domain stores
- [x] Generate Drizzle migration and verify against PostgreSQL
- [x] End-to-end message pipeline — LLM abstraction, agentic loop, orchestration
- [x] Unit tests, stores against PGlite
- [x] Verify Hindsight connects to PostgreSQL + pgvector
- [x] Main entrypoint (`src/main.ts`) — `serve` and `seed` commands
- [x] Seed script (`src/seed.ts`) — idempotent database seeding for single-user deployment
- [x] Three-tier test structure — unit (PGlite), integration (Docker + in-process), e2e (Docker container)
- [x] CI pipeline — typecheck, lint, unit tests, integration tests, Docker-based e2e, Codecov coverage, JUnit test reports
- [x] Slim Hindsight image for tests — llmock fixture replay, no Ollama dependency
- [x] Basic health check endpoint (HTTP) — `GET /health` with IETF `application/health+json` body, bound to `0.0.0.0:9090`, liveness-only
- [x] Liveness checks ([design/liveness.md](design/liveness.md) → Surface) — the check registry, `/health`'s `warn` status with `checks` for a valid web session, the `cogmo.check.status` gauge, verdict log lines, and the Telegram receive loop's sub-state
- [x] Cron heartbeats ([design/liveness.md](design/liveness.md) → Cron heartbeats) — a `crons:heartbeat` entry per scheduled function, read from its Temporal Schedule and last completed run
- [x] Memory health ([design/liveness.md](design/liveness.md) → Memory) — `memory:recall`, whose probe also ends the skipping of auto-recall during an outage, and `memory:operations` for a Hindsight operation stuck in `processing`

## Phase 1: MVP — Conversation + Memory

The minimum useful system: talk to it, it remembers things.

- [x] Agentic loop as a durable function — event-driven, with each Claude call and tool execution an activity of its own
- [x] Typed LLM calls — `chatTyped()` with Zod schemas, `responseFormat`, `ThinkingBlock`, retry with feedback injection
- [x] Telegram adapter — grammY, long polling, DMs only, `AdapterModule` contract
- [x] Channel registry — table-driven adapter discovery via `AdapterModule` + `satisfies` barrel
- [x] Direct channel adapter — registered clients over HTTP, reply feed
- [x] Memory: Hindsight integration — `retain()`, `recall()`, `reflect()`
- [x] Memory: 4 networks (world, bank, opinion, observation) — tag-based classification (`network:world/bank/opinion/observation`), Observer extraction with `chatTyped()`, `retainBatch` with `observation_scopes: "combined"`
- [x] Memory: route intention gate — profile-level `auto_recall` setting; the heuristic gate skips greetings, acks and continuations. `llm` behaves as `always` until an LLM gate is built (todo.md)
- [x] `memory_recall` and `memory_retain` tools for the agent
- [x] Core memory blocks — DB table, `core_memory_update`/`core_memory_read` tools, injected into system prompt
- [x] Auto-recall — search memory with the user's message on turns the gate lets through, show the memories in the turn's context block (user-role, stored with the turn, deduplicated against earlier turns)
- [x] Post-conversation Observer — Temporal function triggered by `conversation/idle` event (Stage 1 evolution)
- [x] Instruction file (Stage 1 evolution) — correction extraction via chatTyped(), persisted to steeringRules with graduation + consolidation
- [x] Steering rules table in PostgreSQL — injected into system prompt per invocation
- [ ] Explicit instructions as rules — `rule_set` / `rule_remove`, per-user ownership, `/rules` and `cogmo rules` ([design/evolution.md](design/evolution.md) → Explicit Instructions)
- [ ] Append-only transcript — history append-only within an epoch, checked by a transcript head ([design/prompt-caching.md](design/prompt-caching.md) → Append-only Transcript). In use; left are one prefix per conversation and Rollout steps 8 and 10 (todo.md)
- [x] Crash recovery — a turn resumes from its stored iterations and tool results; contract documented in `design/crash-recovery.md`
- [x] Session lifecycle — idle timer, resolveSession staleness, `/new` command, debounce wiring
- [x] Context window management — countTokens() on LlmProvider, model registry, three-layer compaction pipeline, pair-aware compaction, durable summaries (`conversation_summaries`) written by the 80%-budget strategy and by `/compact`
- [x] Full tool invocation history — `messages.content` stores content blocks (text, tool calls and results, thinking, attachment references), not just final text
- [x] Message batching — the debounce router on Temporal, with turns admitting by explicit batch membership and a busy policy (design/turn-batching.md)
- [x] Response routing — source routing via DeliveryRouter, getSourceSessions + getReceiveAllSessions
- [x] Telegram auth — user ID allowlist via `user_identities` DB rows, enforced by the adapter's sender gate (`senders.admits`), which drops a stranger's update silently
- [x] System prompt assembly — auto-generated from tool registry + service guidance + conditional onboarding
- [x] Streaming responses — unified DeliveryRouter, StreamingAdapter/StreamHandle, TelegramStreamHandle
- [x] Web tools — web_search (Tavily), web_answer (Perplexity Sonar), fetch_url (readability + SSRF)
- [x] File tools — read_file/write_file/list_files on S3-compatible storage, `Service.files` namespace
- [x] Image support — ImageBlock type, Anthropic + OpenAI adapters, Telegram photo handler, AttachmentStore
- [x] OpenAI-compatible LLM adapter — covers OpenAI, xAI, OpenRouter via official SDK
- [x] Store pattern — `agent/store/` and `transport/store/` with interfaces + Drizzle implementations
- [x] Transport layer — `Adapter`, `Transport` interfaces, event-driven inbound pipeline (`inbound/arrived`, `response/ready`)
- [x] Unified delivery — `DeliveryRouter` replaces per-channel respond functions, handles streaming + batch
- [x] neverthrow at Transport boundary — `emit()` and `createConversation()` return `Result<T, TransportError>`
- [x] `#private` fields, and a private constructor with an async factory where a class initializes asynchronously
- [x] Console script — `scripts/console.ts`, a readline client of the Direct HTTP API
- [x] Encrypted secrets at rest ([design/infrastructure.md](design/infrastructure.md) → Secrets)
- [x] Multi-provider LLM ([design/providers.md](design/providers.md))
- [x] Channel management — `createIdentity`, `updateChannelCredentials`, `removeChannel` on transport store, identity resolution wired in `createConversation`
- [x] Seed refactor — `src/setup/seed.ts` with named exports, reusable by wizard and CLI
- [x] Guided setup wizard — `cogmo setup`, re-runnable, with `--reset` scopes and a `--non-interactive` mode ([design/setup.md](design/setup.md))
- [x] Telegram response formatting — `marked` + custom HTML post-processor, `renderOutput` on AdapterModule, `steering_rules.channel_type` scope, channel-scoped rules seeded at setup
- [x] Image generation — `generate_image` over the Vercel AI SDK ([design/image-generation.md](design/image-generation.md))
- [x] Agents-as-tools — `subagent__<name>` tools, each a tool-free specialist ([design/agents.md](design/agents.md))

## Phase 2: Scheduling + Ingestion

The agent does things on its own, not just when you talk to it.

Phase 2 is anchored on one new primitive — **user/agent-defined scheduled tasks** — that subsumes "morning briefing", ingestion polling, and any "remind me at X" surface. Static cron functions stay for system-wide maintenance (reapers, cleanup). See [scheduling.md](design/scheduling.md) → Agent Self-Scheduling.

- [x] Post-conversation extraction — Observer on `conversation/idle`
- [x] Human-in-the-loop — Telegram callback buttons over DB-parked state; the tap's event resumes the work in a separate function
- [x] Concurrency control — a Temporal lane per conversation, shared by chat turns and pipeline stages; a global cap is deferred until measured
- [x] `scheduled_tasks` table + 1-min ticker — recurring (cron + IANA timezone) and one-off tasks; the ticker advances `next_run_at`, writes a `scheduled_task_fires` row and owes `agent/scheduled-task.fire` in one transaction, and after an outage fires only the latest slot, within the task's `lateness` ([scheduling.md](design/scheduling.md))
- [x] `schedule_task` / `list_tasks` / `remove_task` agent tools — cron and `runAt` validation, per-user task cap, structured errors the model self-corrects from; `schedule_task` keys its row on the durable tool call's idempotency key
- [x] Synthetic conversation turn on fire — the fire handler reuses the engaged conversation or rotates onto a fresh one, persists a `source='scheduled'` inbound carrying the scheduled-for timestamp (so the model is self-aware about catch-up), and re-enters `handle-message` via `inbound/arrived`
- [ ] Wizard recurring-tasks step — optional, opt-in flow for "morning briefing at 7:30am" and similar; writes one `scheduled_tasks` row; re-runnable, removable via `/schedules`. Morning briefing is one *instance* of the primitive, not a special-cased function.
- [x] `/schedules` channel command — view enabled + disabled, disable/enable/delete; identity-checked transport entry point (mirrors `/skills`)
- [ ] First ingestion agent: Gmail (MCP) — depends on MCP client Phase D (OAuth 2.1 + DCR, see todo); polling cadence is itself a `scheduled_tasks` row that runs an ingestion prompt
- [ ] First ingestion agent: Google Calendar (MCP) — same shape as Gmail
- [ ] Dual-mode monitoring for ingestion — embedding scan first, LLM only when relevant

## Phase 3: Skill Library + More Integrations

The agent extends its own capabilities — authors small Python programs ("skills") that run in sandboxed workers, invoked as LLM tools or on cron. Design: [skills.md](design/skills.md).

### P3.1 — Foundation

- [x] Skills store
- [x] `SkillManifestSchema` and the manifest parser
- [x] Local skills repo — a bare git repo at `$COGMO_SKILLS_PATH` whose `main` only Cogmo moves

### P3.2 — Runtime

- [x] Worker JSON-RPC protocol
- [x] Wasm-tier worker (Pyodide) — one child process per task under Node's permission model; WebAssembly memory growth is capped, and a hard limit on the whole process waits on the per-child cgroup (`wasmMemoryBounded`)
- [x] Container-tier worker — a Python subprocess inside a sandbox container
- [x] Dispatcher — one task over the transport, with concurrent ctx calls
  - [x] Pool warming and sizing, container tier; a wasm-tier pool is deferred (todo.md)
  - [x] Pre-fork supervisor, container tier; PEP 734 subinterpreters are deferred (todo.md)
  - [ ] Deep-walk PyProxy destruction in `pyodide-worker.ts` — needed only once a wasm worker runs more than one task
- [x] Python `ctx` SDK — one `cogmo_ctx` package for both tiers, gated by the manifest and audited
  - [x] `http.request` — limited to the manifest's `network.allow`; sent through the egress proxy where that is on
  - [ ] `attachments.upload/download` (Service.files via S3) — needed before image-producing skills
  - [ ] `llm.complete` — needed before any skill calls an LLM through Cogmo's provider routing (also unblocks cost tracking in P3.5)
  - [ ] `notify(channel, message)` — outbound delivery via existing `DeliveryRouter` for cron/event-driven skills
  - [ ] `memory.recall.limit` semantics — today a client-side slice of a `maxTokens` budget: add a count upstream in Hindsight, keep the slice, or drop `limit`, once something uses it

### P3.3 — Deployment pipeline

- [x] Risk classifier — an AST walk over `skill.py` against the manifest's declared effects. A UX gate, not a security boundary: the container and the per-secret allowlists are
- [x] `register` — checks a branch, then moves `main` to it at once, or on approval where the risk tier asks for one
- [x] `approveDeploy`, `denyDeploy`, `rollback`
  - [x] Deploy outcome notifications on active Telegram chats, with Disable or Approve / Deny (the CLI only, when the disclosure doesn't fit a message); `auto` is capped at `notify` until `reviewPanel`
- [x] `register_skill` agent tool
- [x] `cogmo skills` CLI
- [x] `/disable`, `/enable` and `/skills` channel commands

### P3.4 — Invocation

- [x] Dynamic tool registration — each turn offers the live skills its profile, and in a pipeline its stage, allows
  - [ ] Progressive disclosure: swap the full SKILL.md body into the tool description on selection (today the description is the manifest's one-line `description` field only)
- [x] Output validation against the skill's schema
- [x] Cron scheduling — `skill-cron-ticker` and `skill-cron-fire`
- [x] At-most-once invocation — a keyed run with recovery points; a run that died mid-task is refused, never re-run ([skills-runs.md](design/skills-runs.md) → At-most-once invocation)
- [ ] Skill discovery retrieval layer — `search_skills(query)` tool (semantic search over manifest descriptions). Added when tool-list tokens exceed ~5k or tool-selection accuracy drops on evals

### P3.5 — Telemetry & cost

- [x] `skill_context_calls` audit log — `ctx.*` RPCs by method and target, never the value, best effort; retention is undecided
- [x] `skill_runs` tracking — sha, run-as user and profile, error kind, resource usage
- [ ] Cost accounting — LLM tokens via `ctx.llm.complete()` (pricing table per model), declared `cost_per_call_usd` summed per run, dispatcher enforces daily/monthly budgets from `SKILL.md.budget`. Blocked on `ctx.llm.complete` (P3.2 remainder).

### P3.6 — Skills autonomy

The agent drafts a skill, which goes live after automated checks and either a reviewer panel or the owner's approval. Design: [skills-authoring.md](design/skills-authoring.md); slices in todo.md → Skills autonomy.

- [x] Egress proxy — where `COGMO_SKILLS_EGRESS_DIR` is set, a running skill reaches only the hosts it declares; register installs dependencies through it from PyPI, and answers the skill's import and tests with placeholders
- [x] Bound secrets at the proxy (S8) — `ctx.secrets.get` returns a placeholder, which the proxy substitutes only at the secret's bound destination
- [ ] OAuth refresh for bound secrets (S8) — the proxy trades a stored refresh token for the access token it sends
- [x] Skill drafts, first version (S9, S10) — `draft_skill`, spec approval, a coding task, approval of the result ([skill-drafts.md](design/skill-drafts.md))
- [x] Scheduled results — what a scheduled run returns is sent to its user, and the conversation's next turn knows it ([skills-runs.md](design/skills-runs.md) → Scheduled results)
- [ ] Skill drafts, verify stage and automatic rounds (S10b)
- [ ] Review stage (S11) — Claude Code and Codex reviewers in a read-only sandbox
- [ ] Failure handling (S12) — scheduled skills on the scheduler that fires prompts, notifications for failed cron and event runs, one re-fire of a cron run that ended in a pausing failure, auto-disable on repeated defects, and audit views

### P3.7 — Deferred (future `[research]`)

- [ ] Inter-skill composition — `ctx.skills.invoke(name, inputs)` orchestrator-mediated, recursion cap, permission intersection
- [ ] Agent-led repair loop — on `skill/failed`, spawn an orchestrator run to diagnose + patch + re-register (aligns with evolution stage 3+)
- [ ] Audit fail-closed for sensitive ctx methods — today a failed audit write is logged and the skill continues, so `secrets.get` can return a value with no row. Decide after a threat-model review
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

Cogmo delegates heavy coding tasks (and, planned, evolution-driven code changes) to `claude -p` running in isolated containers; `codex exec` is planned. Design: [sandbox.md](design/sandbox.md), [coding-delegation.md](design/coding-delegation.md).

### P1 — core loop

- [x] Sandbox containers — sibling containers, lineage by label, crash recovery ([sandbox.md](design/sandbox.md))
- [x] Claude backend, plan mode — `delegate_coding`, the `cogmo-devbase` image, Container E2E in CI
- [x] Plan approval and execute — Telegram gate, revise, one progress message edited in place
- [x] Docker API proxy and reaper — containers a task creates go through a policy-checking socket proxy, share the task's cgroup parent and are reaped every minute. The CLI runs without per-tool prompts: the sandbox is the boundary
- [x] Verify, push and PR — signed commits, HTTPS push through an askpass helper, GitHub identities, `/repo add`

### P2 — breadth + hardening

- [ ] Codex backend — second `CodingBackend` impl behind same interface
- [x] Proxy authorization boundary — a registry allowlist is a `p2` in todo.md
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

### Test infrastructure & e2e coverage

Some need infrastructure the integration tier lacks (a Telegram Test DC, a real GitHub PAT).

- [ ] **Reaper on real Docker** — containers past their TTL are gone from Docker, and their rows are `reaped`.
- [ ] **Container teardown on task failure** — the container is stopped through the Docker API, not only `stopTask()` mocked.
- [ ] **Container memory limit** — a memory hog in a task container is OOM-killed on the rootless daemon. A limit on the whole task's slice isn't set; once it is, test that the kernel enforces it there.
- [ ] **Buildx siblings** — inside a task container, run `docker buildx build`; verify a buildkitd sibling appears with correct `cogmo.*` labels and the proxy's HTTP/1.1 upgrade handler proxies the gRPC-over-HTTP/2 traffic. Covers the slice 3 `/session` upgrade path end-to-end.
- [ ] **Full delegate→PR e2e** — a run on an ordinary repo with a real PR API. The skill-authoring integration test covers plan to PR on real Docker and Temporal with a stubbed GitHub API and a replayed model.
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
- [x] Phase 1a — in-process UI server, oRPC read API over `Transport`, session cookie and login token
- [x] Phase 1b — minimal SPA: login and one read screen
- [x] Phase 2a — live streaming chat over SSE
- [ ] Phase 2b — reconnect durability: per-turn monotonic event sequence + `Last-Event-ID` DB replay so a mid-stream refresh resumes seamlessly
- [x] Phase 3a — app shell, theme, command palette and routes; MEMORY is a placeholder
- [x] Phase 3b — contract-first oRPC and read-only AGENT and SYSTEM screens
- [x] Web UI component tests in a real browser, in a CI job of their own
- [ ] Phase 4 — hero screens: memory browser, coding-task live view, evolution audit
- [ ] Phase 5 — responsive (container-query mobile) + polish + code-split
- [ ] Voice (deferred) — mic-in / audio-out in chat; programmatic OpenAPI channel (deferred)

## Phase 8: User-Defined Pipelines

Free-text pipeline definitions compiled into typed stage envelopes, executed durably with human gates, bounded loops, and long external waits. Design: [pipelines.md](design/pipelines.md).

- [x] Slice 1 — definitions: free text compiled to typed stages, preview, activation
- [x] Slice 2 — linear runs with agent stages and human gates, no loops, waits, cron or Revise
- [ ] Slice 3 — loops + parked waits + cron + admission: back-edges with iteration reset and the `until` LLM evaluator; `wait` stages with `wait_key` resume and ticker-fired `TimeoutAction` (remind×N re-arm); cron triggers riding `scheduled_tasks`; `queued` status, `max_concurrent_runs`, per-definition quotas. Adds runtime dep `@marcbachmann/cel-js` for wait filters.
- [ ] Slice 4 — integration breadth (independent items): coding delegation invokable from an `agentic` stage (`plan` / `pr_metadata` artifact kinds); first external event source (GitHub PR review via tunnel webhook or ETag poller) to close the review-loop example.

## Monitoring Thresholds (Scaling Triggers)

| Signal | Action |
|-|-|
| RAM pressure or swap | Move to larger host or optimise |
| API costs unsustainable | Evaluate local inference for background tasks |
| pgvector index > 1GB | Evaluate dedicated vector store |
| >50 skills OR tool-list tokens > ~5k OR selection accuracy drop | Add `search_skills` retrieval layer (P3.4), hierarchical organization if still needed |
