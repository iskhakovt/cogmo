# Architecture

## Core Principles `[confirmed]`

**Memory is a dumb store** — all intelligence lives in Claude sessions. Hindsight stores and retrieves; Claude decides what matters.

**Stateless per invocation** — the Node.js process stays up (HTTP server, Temporal worker), but each agent invocation is stateless. An event starts a fresh agent call, the agent reads latest config/memory from DB, calls tools (in-process, skills, MCP), responds, done. No in-memory state carries between invocations. This means framework "immutable at runtime" limitations don't apply — self-evolution is just "edit config/prompts between invocations."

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
| Shared | Facts, preferences, decisions, people, events | Hindsight (PostgreSQL + pgvector). Which facts an agent reads and writes follows its profile's scope and class, and a private profile writes none; each memory's tags and metadata (`source`, `skill`) record its provenance |

## Multi-Agent Memory Consistency `[confirmed]`

Additive-only writes: agents never overwrite each other's memories, so concurrent writes need no coordination. A write Hindsight can't take is retried later from Postgres. Hindsight consolidates each `retain()` into existing observations ([memory.md](memory.md)).

## Component Map `[confirmed]`

| Component | Implementation | Runs as |
|-|-|-|
| Orchestrator | Temporal workflows and activities + raw SDK tool dispatch | Main Node.js process (Temporal worker) |
| Conversation agent | `handle-message`, the turn workflow on its conversation's lane, triggered by `turn/wake` once `route-wake` has routed the debounced `inbound/ready` ([turn-workflow.md](turn-workflow.md)) | Workflows and activities in main process |
| Scheduled tasks | `scheduled-task-ticker` Temporal cron fanning out to `scheduled-task-fire` | Workflows and activities in main process |
| Ingestion agents (planned) | Temporal crons | Workflows and activities in main process |
| Extraction agent | The Observer, a Temporal function triggered by `conversation/idle` ([observation.md](observation.md)) | Workflows and activities in main process |
| Evolution supervisor (planned) | A Temporal cron | Workflows and activities in main process |
| Memory | Hindsight HTTP client → self-hosted Hindsight server | Docker service (Python, uses PostgreSQL + pgvector internally) |
| Orchestration | Temporal (self-hosted; [orchestration-temporal.md](orchestration-temporal.md)) | Service beside the main process |
| Interfaces | Channel adapters (`AdapterModule` contract) | Table-driven: direct (HTTP routes and a reply feed on the in-process server, [transport/direct-ingress.md](transport/direct-ingress.md)), Telegram (long polling), Web UI (oRPC + SSE from the in-process server, [web-ui.md](web-ui.md)) |
| MCP integrations | MCP client SDK | Per-integration MCP servers |
| Skills runtime | Pyodide workers and containers ([skills.md](skills.md)) | One child process per wasm task; sibling containers |
| Skills egress proxy | `src/skills/egress/`, on when `COGMO_SKILLS_EGRESS_DIR` is set ([skills.md](skills.md) → Egress proxy) | Child process |
| Sandbox | containers on a rootless Docker daemon behind a Docker API proxy ([sandbox.md](sandbox.md)) | Sibling containers reaped by `sandbox-reaper` |
| Coding delegation | `coding-task-*` functions driving `claude -p` ([coding-delegation.md](coding-delegation.md)) | CLI subprocess inside a sandbox container |
| Pipelines | `pipeline-stage-runner` on its conversation's turn lane, and the gate functions ([pipelines.md](pipelines.md)) | Workflows and activities in main process |
| Connector server | gRPC over h2c for processes that dial in ([connectors.md](connectors.md)) | Main process, on `CONNECTOR_PORT` |
| Owed-event relay | Publishes the events a committed transaction owes ([owed-events.md](owed-events.md)) | Main process |
| Voice | Speech-to-text and text-to-speech providers ([voice.md](voice.md)) | Main process |
| Liveness checks | Check registry behind `/health` and the check gauge ([liveness.md](liveness.md)) | Main process |

## Orchestration Coupling `[confirmed]`

Orchestration is Temporal ([orchestration-temporal.md](orchestration-temporal.md)), and the code depends on it on purpose, in three layers:

| Layer | Where | Depends on |
|-|-|-|
| Functions | `defineFunction` in the domain module that owns the work (`agent/pipeline/stage-functions.ts`, …) | The flow layer in `src/temporal/flow/`: triggers, lanes, debounce, `cancelOn` and crons are its configuration |
| Workflows | `<name>.workflow.ts` beside the use cases it calls | Temporal's workflow SDK, and pure modules and types |
| Use cases | One file per action in the domain module, bound to an activity at boot | No engine: plain functions over injected deps, and `EventPublisher` (`send`) or the owed-event store where they emit |

An event is typed by `src/temporal/events.ts` and sent through the publisher (`createPublisher`, `src/temporal/publisher.ts`), which starts, signals or cancels every function the event concerns and drops one that concerns none.

A fully engine-neutral layer is not built. Replacing the engine means re-deciding function configuration, failure handling and replay semantics, not swapping an adapter, and a wrapper doesn't change that ([decisions.md](decisions.md) → Decision Table: Orchestration abstraction).

## Hindsight Deployment `[confirmed]`

Hindsight is a self-hosted Python server that keeps its own PostgreSQL + pgvector storage. Cogmo reaches it only over HTTP, through `@vectorize-io/hindsight-client`, with `HINDSIGHT_URL` and `HINDSIGHT_API_KEY`, both required. The server's version must be inside `cogmo.hindsightCompat` (`apps/server/package.json`), or boot refuses it. It calls an LLM of its own for extraction and reflection. How to run it: [deploy.md](../deploy.md); how it is configured: [memory.md](memory.md) → Hindsight Provider Configuration.
