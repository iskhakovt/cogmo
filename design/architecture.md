# Architecture

## Core Principles `[confirmed]`

**Memory is a dumb store** — all intelligence lives in Claude sessions. Hindsight stores and retrieves; Claude decides what matters.

**Stateless per invocation** — the Node.js process stays up (HTTP server, Inngest Connect workers), but each agent invocation is stateless. Webhook triggers fresh agent call, agent reads latest config/memory from DB, calls tools (in-process, skills, MCP), responds, done. No in-memory state carries between invocations. This means framework "immutable at runtime" limitations don't apply — self-evolution is just "edit config/prompts between invocations."

**Model-agnostic API tier** — orchestrator uses raw SDK calls. Interactive tier can be Claude Sonnet, GPT, or Grok — swap providers without touching orchestration. Background work (Observer extraction, scheduled turns) goes through the same provider routing; `claude -p` headless (subscription) runs only coding delegation ([coding-delegation.md](coding-delegation.md)).

## Topology: Orchestrator-Worker (Hub-and-Spoke) `[confirmed]`

No peer mesh (17x error amplification in Google/MIT research, 0 production successes, Cursor's 20-agent flat deployment failed). Orchestrator-worker with centralized validation (4.4x error rate vs 17.2x without).

```
                    +-----------------------+
                    |   Evolution Supervisor |  (async background)
                    |   - reviews extractions|
                    |   - evolves prompts    |
                    |   - updates configs    |
                    +-----------+-----------+
                                |
                    +-----------v-----------+
                    |     Orchestrator       |
                    |   - routes requests    |
                    |   - holds secrets      |
                    |   - validates outputs  |
                    +-----------+-----------+
                                |
              +-----------------+------------------+
              |                 |                   |
    +---------v---+   +---------v---+   +----------v--+
    | Conversation|   | Ingestion   |   | Extraction  |
    | Agent       |   | Agents      |   | Agent       |
    |             |   | (email,cal) |   | (Observer)  |
    +-------------+   +-------------+   +-------------+
```

The Evolution Supervisor and Ingestion Agents are planned ([evolution.md](evolution.md), [scheduling.md](scheduling.md)). Workers built so far beside the Conversation and Extraction agents: scheduled tasks, skills, coding delegation, sub-agents and pipelines.

## Data Flow `[confirmed]`

```
INGESTION (scheduled, planned)               RETRIEVAL (interactive)

  [Email / Calendar / Strava / ...]            [User on Telegram]
              |                                        |
     provider-routed API (background)         provider-routed API (per-token)
     "extract important facts"                "answer using memory"
              |                                        |
     hindsight.retain(fact, network)          hindsight.recall(query)
              |                                        |
              +------------ Hindsight TS SDK ----------+
                                   |
                              PostgreSQL
                         (pgvector + memories)
```

## Three Memory Write Paths `[confirmed]`

| Path | Trigger | Method |
|-|-|-|
| Real-time | User says "remember X" | User intent, staged in `pending_memories` at once; the Observer classifies and retains it |
| Post-conversation (Observer) | Chat idle for `SESSION_IDLE_TIMEOUT_MINUTES` (default 60) | Bot code extracts facts from transcript |
| Scheduled ingestion | `scheduled_tasks` row + ticker fan-out (see [scheduling.md](scheduling.md)) | Pull email/calendar/etc, extract, `retain()` |

## Two-Tier Memory `[confirmed]`

| Tier | Contents | Storage |
|-|-|-|
| Private | Per-agent conversation context, scratchpad | Session-scoped rows in PostgreSQL |
| Shared | Facts, preferences, decisions, people, events | Hindsight (PostgreSQL + pgvector). All agents read/write. `agent_id` column tracks provenance |

## Multi-Agent Memory Consistency `[proposed]`

Additive-only writes. Never fail a write. Hindsight consolidates each `retain()` into existing observations ([memory.md](memory.md)).

## Component Map `[proposed]`

| Component | Implementation | Runs as |
|-|-|-|
| Orchestrator | Temporal workflows and activities + raw SDK tool dispatch | Main Node.js process (Temporal worker) |
| Conversation agent | `handle-message`, the turn workflow on its conversation's lane, triggered by `turn/wake` once `route-wake` has routed the debounced `inbound/ready` ([turn-workflow.md](turn-workflow.md)) | Workflows and activities in main process |
| Scheduled tasks | `scheduled-task-ticker` Temporal cron fanning out to `scheduled-task-fire` | Workflows and activities in main process |
| Ingestion agents (planned) | Temporal crons | Workflows and activities in main process |
| Extraction agent | The Observer, a Temporal function triggered by `conversation/idle` ([observation.md](observation.md)) | Workflows and activities in main process |
| Evolution supervisor (planned) | A Temporal cron | Workflows and activities in main process |
| Memory | Hindsight HTTP client → self-hosted Hindsight server | Docker service (Python, uses PostgreSQL + pgvector internally) |
| Orchestration | Temporal (self-hosted); Inngest beside it, running no function ([orchestration-temporal.md](orchestration-temporal.md)) | Services beside the main process |
| Interfaces | Channel adapters (`AdapterModule` contract) | Table-driven: direct (HTTP routes and a reply feed on the in-process server, [transport/direct-ingress.md](transport/direct-ingress.md)), Telegram (long polling), Web UI (oRPC + SSE from the in-process server, [web-ui.md](web-ui.md)) |
| MCP integrations | MCP client SDK | Per-integration MCP servers |
| Skills runtime | Pyodide workers and containers ([skills.md](skills.md)) | Worker threads in main process; sibling containers |
| Sandbox | containers on a rootless Docker daemon behind a Docker API proxy ([sandbox.md](sandbox.md)) | Sibling containers reaped by `sandbox-reaper` |
| Coding delegation | `coding-task-*` functions driving `claude -p` ([coding-delegation.md](coding-delegation.md)) | CLI subprocess inside a sandbox container |
| Pipelines | `pipeline-stage-runner` on its conversation's turn lane, and the gate functions ([pipelines.md](pipelines.md)) | Workflows and activities in main process |

## Orchestration Coupling `[confirmed]`

Orchestration is Temporal ([orchestration-temporal.md](orchestration-temporal.md)), and the code depends on it on purpose, in three layers:

| Layer | Where | Depends on |
|-|-|-|
| Functions | `defineFunction` in the domain module that owns the work (`agent/pipeline/stage-functions.ts`, …) | The flow layer in `src/temporal/flow/`: triggers, lanes, debounce, `cancelOn` and crons are its configuration |
| Workflows | `<name>.workflow.ts` beside the use cases it calls | Temporal's workflow SDK, and pure modules and types |
| Use cases | One file per action in the domain module, bound to an activity at boot | No engine: plain functions over injected deps, and `EventPublisher` (`send`) or the owed-event store where they emit |

An event is typed by `src/inngest/events.ts` and sent through the publisher (`createDualPublisher`), which reaches Inngest and Temporal; no function runs on Inngest. The `Durable` port in `src/inngest/durable.ts` types what the agent loop's step runner and a turn's preparation call, which run each body inline.

A fully engine-neutral layer is not built. Replacing the engine means re-deciding function configuration, failure handling and replay semantics, not swapping an adapter, and a wrapper doesn't change that ([decisions.md](decisions.md) → Decision Table: Orchestration abstraction).

## Hindsight Deployment `[confirmed]`

Hindsight is a **client-server system**. `@vectorize-io/hindsight-client` is a pure HTTP client; the server (`ghcr.io/vectorize-io/hindsight`) is a self-hosted Python service that manages its own PostgreSQL + pgvector storage. Runs as a Docker service alongside our app.

- **Server image:** `ghcr.io/vectorize-io/hindsight:latest`
- **Ports:** 8888 (API), 9999 (UI)
- **LLM provider:** Configurable — supports Anthropic, OpenAI, Ollama, etc. Uses LLM for memory extraction and reflection.
- **Storage:** Can share our PostgreSQL instance (separate database/schema) or use its embedded Postgres.
- **Client config:** Just `baseUrl` + optional `apiKey`. No database connections from our app.

## Background Tasks: Claude Code Agent SDK `[research]`

Not adopted: background work runs on the provider-routed API tier, and coding delegation drives the `claude -p` CLI inside a sandbox container ([coding-delegation.md](coding-delegation.md)). Kept as research.

Three tiers of LLM calls:

| Tier | When | How | Cost |
|-|-|-|-|
| Anthropic SDK (`client.messages.create`) | Interactive chat (user waiting) | In-process, per-token billing | ~$80-400/mo |
| Claude Agent SDK (`claude-agent-sdk`) | Background tasks (extraction, ingestion) | Subprocess via SDK, subscription auth | $0 (subscription) |
| Claude Agent SDK (long-running) | Coding tasks (refactor, fix tests) | Subprocess, isolated worktree, 30+ min | $0 (subscription) |

### Claude Agent SDK (not raw `claude -p`)

Reference: `claude-code-telegram` (deployed on nucleus as `@nucleus_claude_bot`) uses `claude-agent-sdk` Python SDK, which drives the Claude Code CLI as a subprocess. The SDK provides:
- Session resumption (multi-turn via `options.resume = session_id`)
- Streaming (real-time `AssistantMessage`, `ToolUseBlock`, `ResultMessage`)
- Tool permission callbacks (`can_use_tool` for security gating)
- Cost tracking (`total_cost_usd` on `ResultMessage`)
- MCP server passthrough
- Built-in sandbox support (`sandbox.enabled`)

TypeScript equivalent: `@anthropic-ai/claude-agent-sdk` — verify maturity before adopting.

Architecture: `Our app → claude-agent-sdk → claude CLI process → Anthropic API`

### Async pattern for long-running tasks

Long-running Claude Code sessions (coding tasks, 30+ min) should NOT block a workflow step. Instead, decouple via events:

1. Spawn Claude Code session as detached process
2. Workflow suspends via `step.waitForEvent("claude-task/completed", timeout: "2h")`
3. Wrapper/hook sends completion event when session finishes
4. Workflow resumes, collects results

### Session isolation for coding tasks `[research]`

Only coding tasks need filesystem isolation (chat, extraction, ingestion don't touch the filesystem).

| Approach | Isolation | Overhead | When to use |
|-|-|-|-|
| **Git worktrees** | Branch-level, shared .git | Instant, minimal disk | Coding tasks on own repo |
| **Claude Code sandbox** | Process-level (seccomp/namespace) | Minimal | Always for subprocess tasks |
| **Container per session** | Full filesystem + process | Slower startup, more RAM | Untrusted code execution |

Recommended combo: **git worktree + Claude Code sandbox**. Worktree prevents main branch corruption, sandbox prevents process escape. No containers needed for personal use.

Workflow pattern:
```
event: coding-task/requested
  → step: create worktree + branch
  → step: spawn claude-agent-sdk session (cwd = worktree)
  → waitForEvent("coding-task/completed")
  → step: review results (diff, test output)
  → step: merge or request human approval
  → step: cleanup worktree
```
