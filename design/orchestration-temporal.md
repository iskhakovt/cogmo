# Orchestration on Temporal `[proposed]`

The plan for moving cogmo's orchestration from Inngest to Temporal.

## Decision

Decided by the owner ([decisions.md](decisions.md) → Orchestration); the plan below stays `[proposed]`.

- **Cogmo moves to Temporal**, keeping function configuration declarative through a flow layer ([The flow layer](#the-flow-layer-confirmed)).
- **It ships in one major release** with the other breaking changes, built on the release-train branch `next-major`, which merges into `main` once complete. Operators upgrade once: stop the last Inngest release, start the major. The major takes over what Inngest held by the [Cutover](#cutover-proposed): a boot re-arm from Postgres instead of a drain, under its loss policy.
- **The official SDK, `@temporalio/*`, is approved as a runtime dependency.** It is the only TypeScript SDK, and it ships the native bridge its worker needs.
- **The data-model changes the plan needs are approved:** the three turn tables and the columns slice 6 adds to `turns`, `reply_deliveries`, the `pipeline_runs` columns slice 6b adds (`stage_index`, `origin_turn_id`, `stage_checkpoint`), the user row's unique index, slice 4's keyed cooldown write, the `orchestration_cutovers` table, `cutover_abandoned` in the coding failure-reason enum, and `coding_tasks.verify_output` with its CHECK. The turn's exact shape is [turn-workflow.md → Storage](turn-workflow.md#storage).
- **The cost of moving is the turn pipeline.** About half of the 179 step call sites port mechanically. `handle-message` needs the redesign in [turn-workflow.md](turn-workflow.md).

## Why move `[proposed]`

Inngest re-runs the whole function body at every step boundary. Of the 14 rules in [inngest.md](../.agents/rules/inngest.md), 8 exist only for that model; on Temporal, workflow code replays deterministically and an activity runs once per attempt. The other reasons, second-class self-hosting and flow control cogmo owns, are in [decisions.md](decisions.md) → Orchestration.

| Rule in inngest.md | On Temporal |
|-|-|
| Count your replays; side effects in `step.run` fire live and are suppressed on replay; step results come back with sorted keys; never gate the bare body on state your own steps mutate; the continuation after a parallel group; step ids from model output; the `ToolSpec.durable` policy; bare-body wall-clocks | Retired |
| A memoized result is a contract with runs in flight | `patched()`, and additive argument schemas ([Versioning](#versioning)) |
| Non-determinism upstream of a step | Enforced by the sandbox and the Replayer, not by review |
| A step boundary abandons the function | Workflows unwind: `finally` runs ([The step model](#the-step-model-proposed)) |
| Expensive work goes in a step; `durable` is not exactly-once (idempotency keys); no broad catch | Unchanged, over activities |

**What it costs:**

- the turn-pipeline redesign ([turn-workflow.md](turn-workflow.md));
- per-step latency: 15 ms per activity against Inngest's 2.6 ms, unless a step is a local activity ([Measurements](#measurements));
- a runtime dependency with a native bridge, `@temporalio/worker`;
- Node 26, which the SDK's CI runs but its supported list (20, 22, 24) doesn't yet name ([sdk-typescript#2750](https://github.com/temporalio/sdk-typescript/issues/2750)); 1.26 is the floor, since it gives native `Temporal` deterministic workflow time. Each SDK bump re-runs the flow tests on cogmo's Node before it merges;
- rewriting the replay-test tier and the rule files ([Migration plan](#migration-plan-proposed)).

## Engine choice `[proposed]`

| Engine | Licence, gating | Fit | Verdict |
|-|-|-|-|
| **Temporal** | MIT, nothing gated | Signals, updates, queries, `signalWithStart`, Schedules, child workflows, continue-as-new, `patched()`; a history replayer. No event bus, debounce or per-key limits: the flow layer builds them. Workflow code runs in a deterministic sandbox, so all I/O moves into activities. | **Target** |
| Hatchet | MIT | Its durable tasks may only sleep, wait for events or spawn children ([durable tasks](https://docs.hatchet.run/v1/durable-tasks)), so every LLM and tool call becomes a child task with a queue hop, and nothing enforces their determinism. No debounce, no event-based cancel. | Out on the execution model |
| DBOS | Library MIT | No event-triggered functions. Conductor, its recovery and dashboard layer, needs a paid key in production ([licence](https://dbos.dev/conductor-license)). | Out on gating |
| Restate | BSL | No built-in cron. | Out on licence |
| Absurd | Apache-2.0 | A SQL file and a thin SDK: no concurrency, debounce or throttle. | Too thin |

## What cogmo uses from Inngest

About 40 `createFunction` call sites. Paths are under `apps/server/src/`, and line numbers are of the Inngest code the train starts from.

| Feature | Users |
|-|-|
| Concurrency `{ limit: 1, key }` | Per conversation: `handle-message` (`agent/handle-message.ts:163`), `pipeline-stage-runner` (`agent/pipeline/stage-runner.ts:96`), observer (`agent/evolution/observer.ts:577`), `recover-conversation` (`agent/recover-conversation.ts:47`), `idle-timer` (`agent/idle-timer.ts:19`). Per task: the coding orchestrators (`agent/coding/orchestrator.ts:145`, `:177`), `verify-orchestrator.ts:106`, `scheduling/scheduled-task-fire.ts:24`, the Telegram coding-progress function (`transport/adapters/telegram/inngest-functions.ts:33`). Per run: both failure reconcilers (`agent/reconcile-on-failure.ts:106`, `agent/coding/reconcile-on-failure.ts:138`), `pipeline/gate-resolver.ts:202`. Per skill: `skills/cron-fire-handler.ts:105`. |
| A key shared across functions | `conversationTurnConcurrency`, `scope: "env"`: chat turns and stage turns in one queue (`inngest/concurrency.ts:19`) |
| Global limits | Limit 1: `scheduling/ticker.ts:91`, `model-catalog/refresh-function.ts:32`, `skills/cron-ticker.ts:97`, `skills/deps-reaper-function.ts:73`, `skills/mirror-reconcile.ts:161`, `skills/runs-sweeper.ts:48`, `transport/boundary/janitor.ts:52`. |
| Debounce | Native, keyed on conversation, with a period and an optional ceiling (`agent/debounce.ts:74-78`); the sub-second state machine runs on `cancelOn` timers, with a documented race (`:85`, `:97`). |
| `cancelOn` | `idle-timer.ts:18`, the debounce state machine's timers (`debounce.ts:106`, `:122`), `pipeline/gate-waiter.ts:52`, `transport/boundary/waiter.ts:39` |
| Function `idempotency` | `coding/announce-task-failure.ts:113`, `coding/auto-register-skill.ts:159`, `pipeline/gate-waiter.ts:51`, `transport/boundary/waiter.ts:38` |
| Event dedup ids | On many `sendEvent` calls. The inbound edge sets none (`transport/namespaces/sessions.ts:187`). |
| Cron triggers | The tickers, reapers and sweepers above |
| `waitForEvent` | One: a stage waits for the origin turn's `response/ready` (`pipeline/stage-runner.ts:221`) |
| System event | `inngest/function.failed`, for worker-death reconciliation |
| Not used | Throttle, rate limit, priority, singleton |

## Where state lives `[proposed]`

[state-machines.md](../.agents/rules/state-machines.md) assumes a unit's state is a Postgres row. The flow layer's units (lane, debounce window, fan-out) hold theirs in Temporal workflow history. The rule maps as follows:

| Rule | Postgres unit | Workflow-internal unit |
|-|-|-|
| Durable id | Row key | Workflow id, derived from an event id or a key in event data. Never a clock, model output or a fresh uuid. |
| Status as a `pgEnum` | Column | The server's execution status (running, completed, failed, cancelled, terminated, continued-as-new) plus a workflow-local discriminated union, readable through a query handler |
| Conditional UPDATE | `WHERE id AND status = <from>` | The server serializes every command on a workflow id. The guard is the id plus a start policy (`REJECT_DUPLICATE`, `signalWithStart`), decided by the server atomically, and the caller branches on what it returns. |
| Per-state data, JSONB + Zod + CHECK | Column | Workflow arguments and signal payloads, Zod-parsed in the dispatcher before they are sent |
| A failed state records why | Enum column | A failed job is reported as a `flow/function.failed` event carrying a `reason` from a closed union, which the domain row it concerns maps to its own enum |

Unions in workflow code are matched with ts-pattern's `.exhaustive()`: ts-pattern, Remeda and Zod bundle into the sandbox and run there, which an integration test holds.

**What may live in history:** orchestration state only: a queue, a timer, a loop position, ids and verdicts. History is deleted after the namespace's retention period and nothing else can query it.

**What stays in Postgres:** every domain lifecycle (`coding_tasks`, `pipeline_runs`, `skill_runs`, `turn_observations`, `scheduled_tasks`), unchanged, and the turn, its iterations and its tool calls ([turn-workflow.md](turn-workflow.md)), which follow state-machines.md to the letter.

## The flow layer `[confirmed]`

Inngest's declarative flow control gives one line for a single writer per key, queued runs that hold no worker slot, queues that span functions, and short runs that fit event decoupling. Its costs are a fixed menu whose semantics the vendor owns, engine-internal state nothing can query, and lock-in; cogmo's tests cover a function's config and its handler, and nothing tests that the engine debounces or serializes. The flow layer keeps the declarative surface and builds it from Temporal primitives cogmo owns and can test. It lives in `src/temporal/flow/`.

No native feature gives a per-key FIFO queue whose slot is held for a whole run, or a restartable debounce. Temporal's own per-key serialization pattern, the `mutex` sample in `samples-typescript`, is the lane's shape: a workflow per resource id, reached by `signalWithStart`, that serves requests in order and continues as new when the server suggests it.

| Native feature | Why it doesn't replace the lane or the window |
|-|-|
| Task-queue priority and fairness | Orders and weights tasks on a queue. Its only per-key control is a dispatch rate, not a concurrency limit, and it holds no slot across a run. |
| Update-with-Start | Could return the lane's verdict to the sender, at a round trip per enqueue and a cap of 2,000 updates per run. |
| Standalone Activities (server 1.32) | Could replace the one-activity runs of unlaned functions, as a second mechanism. No lanes, no Schedules. |
| Start delay | It can't be reset, and a Signal-With-Start skips what remains of it. Not a debounce. |
| Worker Deployments | Incompatible with rolling deploys. One process uses `patched()` ([Versioning](#versioning)). |

### Surface

```typescript
defineFunction({
  id: "handle-message",
  trigger: "turn/wake",
  workflowType: "turnWorkflow",
  concurrency: conversationTurnLane,   // { scope, key(data), limit }
  // debounce:   { key(data), order(data), periodMs, timeoutMs }
  // cancelOn:   { event, key(data), order(data) }
  // idempotency: (event) => string
  // cron:       { schedule: "* * * * *", paused }
});
```

| Config | Compiles to |
|-|-|
| `trigger` | A dispatcher route: an emitted event starts or signals each function it triggers |
| `where` `[confirmed]` | A predicate over the trigger's data that the dispatcher evaluates before it starts or enqueues the run; a `false` starts nothing. A consumer of `flow/function.failed` names the functions it concerns, so no other function's trigger or failure details reach its history ([coding-delegation.md](coding-delegation.md#the-lanes-report)). |
| `concurrency` | A [lane](#lane) workflow per key, id `lane:<scope>:<value>`. The scope is the function id unless functions share a lane by naming one scope (`conversation-turn`); functions sharing a lane declare the same limit, checked at boot. A limit with no key is one lane for the function. |
| `debounce` | A [debounce window](#debounce-window) workflow per key |
| `idempotency` | The run's workflow id is `<functionId>:<key>`, started with `REJECT_DUPLICATE`. The key function receives the event, so it can include the event's name. |
| `cancelOn` with `idempotency`: a one-shot waiter | `cancelOn.key`, a function over the cancelling event's data, names the value the idempotency key does. The dispatcher cancels the run id when the event arrives; the run never restarts (`pipeline/gate-waiter.ts:51-52`, `transport/boundary/waiter.ts:38-39`). |
| `cancelOn` with `debounce`: a restartable timer | The event sends the function's window a `cancel` signal. `idle-timer` is `debounce: { key: conversationId, order: messageId, periodMs: idleTimeoutMs }` on `response/ready`, cancelled by `inbound/arrived`. |
| none of these | The run's workflow id is `<functionId>:<event id>`, started with `REJECT_DUPLICATE` |
| `entity: { key(data) }` `[proposed]` | One workflow per key that outlives its trigger, id `<functionId>:<key>`: the dispatcher delivers each event by `signalWithStart`, which signals the open workflow or starts one and signals it. The signal carries nothing, so the workflow reads its row; a duplicate or late event is one more read. The workflow's argument is the key, a row's id. Refused with `concurrency`, `debounce`, `idempotency`, `cancelOn` or `cron`. Its failure or termination is not reported, since no lane runs it: its owner watches the row ([skills.md → Skill lifecycle](skills.md#skill-lifecycle)). |
| `cron` alone | A Temporal Schedule `cron:<functionId>` that starts the function's workflow directly with overlap policy `SKIP`; the server suffixes the started run's workflow id with the scheduled time. The run's trigger id, which its emits derive from, is `cron:<functionId>:<scheduled time, ISO 8601 with milliseconds>`, read from the `TemporalScheduledStartTime` search attribute. `SKIP` is the single flight, so the global limits on today's cron functions need no lane. |
| `cron` with a `trigger` | Both paths enqueue into the function's one unkeyed lane; a tick due while the previous tick workflow is still handing its event over is skipped (`SKIP`). The Schedule starts `cronTickWorkflow`, which hands the lane a `flow/cron.tick` event whose id is the tick's trigger id. The tick's job id is `<functionId>:#cron:<scheduled time>`, a namespace no trigger key reaches, since a key starting with `#` is hashed; the declared trigger's job is named by the function's idempotency key, or else the event's id. The model-catalog refresh is the one user (`agent/model-catalog/refresh-function.ts:32-33`). |

`defineFunction` rejects, at boot, `cancelOn` in any other combination: alone, or with `concurrency`. A cancel can't reach a job queued in a lane, and a restart by workflow id lets a stale trigger destroy a newer run. `idle-timer` has `cancelOn` and `concurrency` today (`agent/idle-timer.ts:18-19`) and becomes a window.

Boot reconciles Schedules with the function registry: it creates the missing, updates the changed and deletes those no function declares. A declaration may start its Schedule paused.

A workflow id longer than 200 characters, or whose rest starts with `#`, becomes `<prefix>:#<sha256 of the rest>`, computed in the dispatcher: event ids nest across hops. A cron tick's job id is the exception, built unhashed. The function ids `lane`, `debounce` and `cron` are refused, since the flow layer's own ids start with them, and so is a function id over 64 characters, which keeps a tick's job id under the hashing length.

### Lane

**Unit:** one concurrency key's queue, workflow id `lane:<scope>:<value>`. A job in it is one run of a function; its id is the run's workflow id from the table above.

```mermaid
stateDiagram-v2
  [*] --> open: signalWithStart(enqueue)
  state open {
    [*] --> queued: enqueue, jobId not queued
    queued --> running: head of queue, a slot free
    running --> ran: child completed
    running --> duplicate: child start refused
    running --> failed: any other outcome, reported
  }
  open --> closing: nothing running, queue empty
  closing --> open: a signal beat the completion
  closing --> [*]: completion accepted
  open --> open: continue-as-new, queue carried
```

| From | To | Guard | Writes |
|-|-|-|-|
| — | `open` | `signalWithStart` on the lane id: the server starts a run only when none is open | Workflow start with `{ laneId, limit, caps, carried: [] }`, and the signal |
| — | `queued` | `enqueue` handler: the job id is neither queued nor running. The lane never refuses a job. | Queue append. A job is its function id, workflow type, job id and event; events carry ids and small data, so a job is a few hundred bytes. Once per run, the lane raises the `laneAlarm` activity when the queue left after it has started what it can is at or above the backlog threshold (`backlogAlarm`, 1,000). |
| `queued` | `running` | Fewer than `limit` running; the job is the queue's head; no continue-as-new due (the last row's caps), unless the queue doesn't fit to carry | Child workflow start: id = job id, `REJECT_DUPLICATE` |
| `running` | `ran` | The child completed | Counter |
| `running` | `duplicate` | The server refused the start: the id is running, or closed within [retention](#event-fan-out) | Counter |
| `running` | `failed` | Anything else: the child failed, timed out, was cancelled or terminated, or the lane's own code threw. The slot is released on every outcome. | `reportFailure` activity: emits `flow/function.failed`, id `failed:<jobId>`, carrying `{ functionId, jobId, event, reason, failure }`. `[confirmed]` (plan slice 5) The report also carries `childRunId`, the child's first execution's run id, an optional field in `flowSchemas` absent when the child never started, and its id becomes `failed:<jobId>@<childRunId>` when there is one, so a consumer matches the exact execution and a later execution of the job id reports under its own id ([coding-delegation.md → The lane's report](coding-delegation.md#the-lanes-report)). `reason` is `failed`, `timed_out`, `cancelled`, `terminated` or `lane_error`; `failure` is the child's `ApplicationFailure` type and details, or null. |
| `open` | `closing` | Nothing running, queue empty, every signal handler finished | Completion command |
| `closing` | `open` | A signal reached the server first: it refuses the completion, and the next workflow task sees the job | — |
| `closing` | completed | The server accepted the completion. The next enqueue starts a new run. | — |
| `open` | `open`, new run | 200 jobs started, 2,000 signals received (under the server's cap of 10,000 per run), or the server suggests it (at 4 MB or 4,096 events); nothing running; the continue-as-new input serializes to at most 1.5 MB, under the 2 MB payload limit | Continue-as-new, the queue and the caps in its arguments |

Illegal: two open runs for one key and a job running twice. The server's workflow-id uniqueness excludes both.

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| The process dies with a job running | `open`, the job `running` | The job's activity times out and retries once a worker is back. The lane holds its slot, and later jobs wait in order. |
| Inside `reportFailure`, before Temporal records it | `running` | The activity retries. The event id (`failed:<jobId>@<childRunId>`, or `failed:<jobId>` for a child that never started) makes consumers see one failure. |
| `reportFailure` out of its attempts (10) | `failed`, unreported | The lane logs at error and moves on. Residual: the failure event is lost; the domain's sweepers and reconcilers are the backstop. |
| Workflow-task failure: a bug or a non-determinism error | `open`, stalled | The server retries the task indefinitely, and every job on the key waits. The `workflows:stalled` liveness entry warns after about a minute ([liveness.md](liveness.md#stalled-workflows-confirmed)); a deploy fixes it. |
| A deploy with the lane open | `open` | [Versioning](#versioning) |
| Two producers enqueue at once | Both `queued` | The server orders the signals. Order is arrival at the server. |
| The same event delivered twice | One job | Dropped while queued or running, `duplicate` after it closed. |
| A backlog, or a storm of signals, while a long job runs | `open`, queue and history growing | The lane continues as new only while its input serializes to at most 1.5 MB, since an oversized input fails the workflow task (`PAYLOADS_TOO_LARGE`); otherwise it keeps draining in its current history and continues once the queue fits. `laneAlarm` (an error log and the `cogmo.flow.lane_alarms` counter) fires at the backlog threshold and when a continue-as-new is skipped; an alarm out of attempts is logged and the lane carries on. |
| 10,000 signals in one run | `open`, enqueues refused | Residual: the server refuses enqueues until the lane continues as new; `emit` retries through it, an edge's direct emit doesn't ([Event fan-out](#event-fan-out)). |
| The history limit (50 MB or 51,200 events) | Terminated | Residual: the queue is lost, as when an operator terminates the lane. |
| An enqueue races the lane's completion or its continue-as-new | `open`, or a new run | The server fails the workflow task with `UNHANDLED_COMMAND` while a signal is buffered and hands the signal to a new task. The buffered-signal test in [Testing](#testing-proposed) pins it. |
| The lane is terminated by an operator | The queue lost; the running child terminated with it; nothing reported | Operator action only. The lane's reporting path dies with it, so domain rows are the backstop: the turn's `turns` row stays `open` with its rows `claimed` until the reconciler fails it `abandoned` ([turn-batching.md → The reconciler](turn-batching.md#the-reconciler-confirmed)), and the sweepers find the rest. |

Queued jobs are entries in the lane's state and hold no worker slot.

### Debounce window

**Unit:** one key's window, workflow id `debounce:<functionId>:<key>`. A window fires the function with the burst's newest event, and the fired run's id derives from that event's id, or, for an orderless window, is the name the window gives it. `order` names an event's position: the reply's message id for the idle timer, the inbound's id for the idle timer's cancel. Both are UUIDv7, comparable across the two kinds. UUIDv7 order across connections isn't commit order, so turn admission decides by the rows' `batch_status`, never by order ([turn-batching.md → Admission](turn-batching.md#admission)).

```mermaid
stateDiagram-v2
  [*] --> closing: signalWithStart
  closing --> open: arrival above the floor
  open --> open: arrival above the floor, period restarts
  open --> open: continue-as-new, state carried
  open --> firing: period passed quietly, or the ceiling reached
  open --> cancelled: cancel above the newest arrival
  firing --> firing: arrival held as the next window
  firing --> open: startRun returned with one held
  firing --> closing: startRun returned with none
  cancelled --> open: arrival above the floor
  closing --> [*]: still settled once handlers finish
  cancelled --> [*]: still settled once handlers finish
```

The floor is the newest order the window has seen, arrival or accepted cancel; an arrival at or below it is dropped and resets nothing.

**Orderless windows.** A function that declares no `order` gets a window with no floor: every arrival passes each "above the floor" guard, so the last arrival to land is handed on, and one landing while the window is `firing` or `closing` opens the next window. A function chooses it when its run reads domain state, not the event, and a low-ordered event can be the only one owed a run, as the debounce router's are ([transport/debounce.md](transport/debounce.md)). The window names each run `<functionId>:<first run id>:<n>`: `workflowInfo().firstExecutionRunId`, unique per window (a key's next window reuses the workflow id) and stable on replay and across continue-as-new, and `n`, its fires so far, which counts only returned fires, so a retried `startRun` reuses the name. `defineFunction` refuses `cancelOn` on an orderless window: a cancel has no order to compare. An arrival redelivered after its window fired is a run of its own, which the function absorbs from domain state.

| From | To | Guard | Writes |
|-|-|-|-|
| — | `closing` | `signalWithStart` on the window id | Workflow start with `{ functionId, periodMs, timeoutMs, caps, carried: null }`, and `orderless: true` for an orderless window |
| `closing`, `cancelled` | `open` | `arrive` above the floor | The event as newest; the floor; the window's start time and quiet deadline |
| `open` | `open` | `arrive` above the floor | The newest event; the floor; the quiet deadline, one period on. The ceiling, `timeoutMs` from the window's first arrival, doesn't move. |
| `open` | `open`, new run | The server suggests continue-as-new, or the run has received 2,000 signals (under the cap of 10,000) | Continue-as-new carrying the caps and, as `carried`, the newest event, the floor, the window's start time and the quiet deadline, and an orderless window's `fires`. A window with no ceiling (`timeoutMs` null: the debounce router's when `DEBOUNCE_MAXWAIT_SECONDS` is 0, `agent/debounce.ts`) can stay open for as long as arrivals keep coming. |
| `open` | `firing` | The quiet deadline or the ceiling passed | `startRun` activity with the newest event, which enqueues or starts the function's run |
| `open` | `cancelled` | `cancel` whose order is above the newest event's; any other cancel, or one in another state, is dropped | The cancel's order as the floor |
| `firing` | `firing` | `arrive` above the floor | The arrival held as the next window |
| `firing` | `open` | `startRun` returned with a next window held | That window |
| `firing` | `closing` | `startRun` returned with none | — |
| `closing`, `cancelled` | completed | Every signal handler finished and nothing reopened the window | Completion command |

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| Inside `startRun`, before Temporal records it | `firing` | The retry starts the same run id, which the lane or `REJECT_DUPLICATE` collapses to one run. |
| `startRun` keeps failing | `firing` | It retries without limit and depends only on the Temporal server. Arrivals meanwhile are kept and open the next window. |
| The process dies while the window is `open` | `open` | The timer is the server's. It fires late by at most the downtime. |
| Workflow-task failure or replay | Unchanged | The window reads time only through the sandbox's deterministic clock. A stalled window delays its key until a deploy, as a stalled lane does. |
| A deploy with a window open | `open` | Period and ceiling are the window's arguments, so a config change applies from the next window. |
| Two arrivals at once | `open` | The server orders the signals; the window keeps the newer by order, whichever landed last, or the last to land when orderless. |
| A retried older trigger lands while a newer window is open | `open`, unchanged | Dropped by order: a stale `response/ready` can't replace or restart a newer idle timer. |
| A retried older cancel lands while a newer window is open | `open`, unchanged | Dropped by order. |
| An arrival retried after its window fired, was cancelled or completed | Dropped, or a new window that fires once more | The first when an ordered window still runs; an orderless one fires again. The second starts a window with no memory: the function it fires re-checks domain state. A late router wake is admitted with whatever rows are still `pending`, `none` when the earlier wake took them, and a stale idle timer finds a newer inbound and emits nothing. |
| An arrival or a cancel races the window's completion or continue-as-new | `open`, or a new window | As the lane's. |
| An operator resets an orderless window | A new run from the reset point | Residual: a reset keeps `firstExecutionRunId` and rebuilds `fires` from the history before the reset point, so a later fire can reuse a name a run already took. The dispatcher takes the duplicate start as done, so that fire wakes nothing and its rows wait for the key's next arrival. |
| Signals keep arriving while the window is `firing` | `firing`, its run's signals counting toward the 10,000 cap | `startRun` depends only on the Temporal server, which also delivers the signals, so a window stuck firing needs a server that accepts signals and refuses starts. At the cap the server rejects further signals: `emit` keeps retrying, an edge's emit fails, and the inbounds stay in Postgres for the next arrival's batch. |

A window hands on one event. The others, dropped arrivals included, lose nothing: each announces a row committed before it was emitted, and the turn batches every unanswered inbound from Postgres ([transport/debounce.md](transport/debounce.md)).

### Event fan-out

**Unit:** the fan-out of one event, keyed on the event's id. The dispatcher is the event bus Temporal lacks. It stores nothing: the unit's state is the set of workflows its ids name, and a fan-out resumes by running again from the top.

Every event has an id from durable state where a row exists; a request edge with no row is the exception:

| Emitter | Event id |
|-|-|
| An edge announcing a committed row | The row: `inbound-arrived-<inboundMessageId>` |
| A workflow | `<trigger event id>:<functionId>:<emit name>`, or a row id where one exists (`fire:<inboundId>`; `[proposed]` owed with the fire's claim instead, [scheduling.md → Admission](scheduling.md#admission)). A cron run's trigger id is `cron:<functionId>:<scheduled time>` (`cron` alone, in [Surface](#surface)). |
| A debounce hand-off | The window's newest event id |
| A run an orderless window named | `<run id>:<emit name>` |
| A lane's failure report | `failed:<jobId>@<childRunId>`, or `failed:<jobId>` for a child that never started |
| A request edge with no row | One id per intent, minted before its first send and reused on every retry (`cogmo model refresh`). An edge whose caller can retry across invocations (HTTP, the web UI) takes the caller's key, scoped by actor and operation, and refuses a reused key with a different payload. |

```mermaid
stateDiagram-v2
  [*] --> cancelling: emit(event)
  cancelling --> triggering: every cancelOn match cancelled or signalled
  triggering --> [*]: every triggered function started or signalled
  cancelling --> cancelling: retry, from the top
  triggering --> cancelling: retry, from the top
```

| Step | Guard | Writes |
|-|-|-|
| Cancel, waiter | The run id `<functionId>:<cancelOn key>`, hashed as [above](#surface), exists; not-found is success | Cancellation request |
| Cancel, timer | The window id `debounce:<functionId>:<cancelOn key>`, hashed likewise, exists; not-found is success | `cancel` signal carrying the event's order |
| Trigger, debounced function | `signalWithStart` on the window id | `arrive` signal |
| Trigger, laned function | `signalWithStart` on the lane id | `enqueue` signal carrying the job |
| Trigger, other function | Start with `REJECT_DUPLICATE`; already-started is success | Workflow start |

**A cancellable function decides from domain state when it fires.** Cancels and starts are separate, retried operations, and a UUIDv7 is allocated before its row commits, so an inbound can order below a reply it follows. The fire-time check is therefore the source of truth and the ordered cancel only an optimization. `idle-timer` emits when the conversation has no unanswered inbound and its newest reply is older than the idle timeout; the gate and boundary waiters act through transitions guarded on the row still being parked.

A workflow emits through the `emit` activity, since a workflow can't start arbitrary workflows; an activity or an edge calls the publisher directly. `emit` retries transient errors without limit. A contract error, a missing field or a Zod failure, is non-retryable.

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| Inside `emit`, part of the fan-out done | Some functions started | The activity retries the whole fan-out; each operation lands on the same ids. |
| An edge dies between its commit and the emit, or mid-fan-out | The row committed, the event partly or not delivered | The inbound edge and the boundary resolve owe their events in the committing transaction, and the relay republishes them; ids, then the consumer guards, absorb a partial fan-out ([owed-events.md](owed-events.md)). Its Inventory lists the edges still to move. |
| `emit` fails on a contract error | Nothing delivered | The workflow fails, and its lane reports it; an unlaned one, a waiter, is not reported, so a gate whose timeout resolution fails this way stays `waiting_gate` until a tap. The turn's `response/ready` goes through `announceReply`, which a refusal doesn't fail ([turn-workflow.md → Activities](turn-workflow.md#activities)). |
| A retried or delayed trigger lands after the cancel meant for its run, or a mis-ordered cancel is dropped | A stale run or window fires | The fire-time check suppresses it. |
| A mis-ordered cancel discards a valid idle window | No window | Residual: one `conversation/idle` is missed until the next reply. |
| A deploy that changes the function registry mid-retry | The retry fans out under the new registry | A function in both registries is deduped by id; one added between attempts runs once. |
| Two emits of one event id | One run per function | Every id derives from the event. |
| Redelivery after the namespace's retention period | A second run | Residual: a closed workflow blocks its id only while the server retains it, so retention is the idempotency window. Set it no shorter than the longest redelivery horizon; domain keys (`scheduled_tasks.idempotency_key`, `skill_runs.idempotency_key`) are unaffected. |

`waitForEvent` has one user, whose wait is bounded at 30 seconds and whose timeout proceeds anyway. It becomes a bounded poll: a loop of a read activity and a workflow sleep.

### Versioning

Cogmo is one process, so a deploy replays every open workflow on the new code; worker versioning isn't used.

- A change to a workflow's command order goes behind `patched()`. Lanes close when empty and continue-as-new every 200 jobs, so their histories are short-lived.
- The caps a lane or window branches on (jobs and signals per run, the backlog alarm, the carry limit) are workflow arguments the dispatcher sets from `FLOW_CAPS` and continue-as-new carries, so a changed value applies to lanes and windows started after it; a continued run keeps its caps.
- `patched()` covers replay only. These are contracts with work in flight, and change additively: job, signal and activity argument schemas, the events held in windows and pending emits, recorded activity results, and failure types and details.
- A removed or renamed workflow type or activity stays registered until no lane holds a job of it and no open workflow can call it.

### Semantic differences from Inngest

| Behaviour | Inngest | Flow layer |
|-|-|-|
| Debounce granularity | 1 s minimum; cogmo's sub-second debounce state machine has a cancel-listener race | Any period, sub-second included ([transport/debounce.md](transport/debounce.md)). |
| Order within a key | Not promised | FIFO by arrival at the server |
| What a concurrency slot holds | An executing step; a sleeping run frees it, and a retried step can run between a younger run's steps (`inngest/concurrency.ts:13-17`) | A whole run, sleeps and retries included |
| `cancelOn` | Any function; a second trigger queues another run | A one-shot waiter, or a debounce window that order protects from stale triggers and cancels |
| Idempotency window | 24 h | The namespace's retention ([Event fan-out](#event-fan-out)) |
| Fan-out | Atomic in the event bus | Not atomic; idempotent by id |
| Worker death | Fails the run; `onFailure` may not fire | The workflow waits: an activity times out and retries when a worker returns |
| A failed run | `onFailure`, and `inngest/function.failed` | The lane's `flow/function.failed` event. Every function with an `onFailure` or a reconciler today is laned; each worker-death reconciler is deleted in the slice that moves the functions it watches. The event fires for every laned function's failure, so a consumer narrows it with `where` before its run starts: `coding-task-run-failed` ([coding-delegation.md → The lane's report](coding-delegation.md#the-lanes-report)). |

## The step model `[proposed]`

`Durable.run(id, closure)` (`inngest/durable.ts:126`) memoizes a closure that captures whatever the function body built. Temporal has no equivalent: workflow code is sandboxed and deterministic, and I/O runs in **activities**, named functions registered on the worker that take serializable arguments.

- **An activity is a use case with its deps bound at boot:** `createScheduledTaskFireActivities(deps)` returns `{ admitScheduledFire: (args) => admitScheduledFire(deps, args) }`. A use case that plans one step moves unchanged.
- **A use case that plans several steps splits:** each step body stays a use-case file and becomes an activity, and the planning becomes workflow code in the owning domain module (`src/agent/scheduling/scheduled-task-fire.workflow.ts`). `src/temporal/` holds the client, the worker, the flow layer, the event definitions and one bundle entry that re-exports every workflow, as `src/inngest/` holds infrastructure today.
- **The `Durable` port is replaced** by one typed activities interface per domain module, reached through `proxyActivities`. `sendEvent` becomes the `emit` activity, `sleep` the workflow's `sleep`. The compile-time check that a result survives JSON (`inngest/durable.ts:91`) moves to those interfaces.
- **Workflow files import only** `@temporalio/workflow`, `@temporalio/common`, types, and pure modules. `node:crypto`, pino and the stores can't enter the sandbox; a unit test that bundles the workflows fails on a violation. Workflow logging uses `@temporalio/workflow`'s `log`.

All 179 non-test step call sites, classified:

| Class | Sites | What it needs |
|-|-|-|
| **A. Mechanical** | 91 | Worker deps plus serializable inputs: the turn's admit, record, load, compact and persist bodies; most coding plan, execute and verify transitions and teardowns (29 sites, which need the worker's filesystem); observer loads and persists; pipeline run transitions; crons, tickers, reapers, sweepers |
| **B. Per-run state rebuilt in the activity** | 50 | The body closes over something the bare body built, which the activity rebuilds from ids and reads: a logger (6); the `LlmProvider`, through `resolveProvider(model)`; the scoped `Service`; the `DeliveryHandle`; the live tool catalog (`agent/handle-message/freeze-turn-inputs.ts:118`); the voice bundle; tool handlers bound to the live registry; coding container closures; class instances with private state (the askpass lease, the pre-submit hand-back); output through closure mutation (`agent/coding/allocate-task-worktree.ts:72-78`) |
| **C. Engine semantics** | 38 | 31 event emits relying on bus dedup or triggers, covered by the dispatcher; 6 cancellable sleeps and waits, covered by `cancelOn` and workflow timers; and `llm-iter<N>`, covered below |

Rules every activity follows:

- **Idempotent on durable state.** An activity runs at least once: a crash after its commit and before Temporal records the result re-runs it. The keyed-insert shape and its three constraints in [inngest.md](../.agents/rules/inngest.md) carry over unchanged.
- **Ids in, verdicts out.** Arguments and results live in history, in the clear, under a 2 MB payload limit. Content stays in Postgres and object storage.
- **No secrets in arguments or results.** A credential the bare body loads today, such as the GitHub PAT, is loaded inside the activity that uses it ([scheduling.md](scheduling.md) → Don't return secrets through `step.run`).
- **Timeouts are explicit, and don't stop work.** Every activity sets `startToCloseTimeout`. One that streams or runs for minutes sets `heartbeatTimeout` and heartbeats on a timer, and aborts its work when the heartbeat reports cancellation.
- **I/O in `catch` and `finally` is an activity.** A workflow unwinds, where an Inngest function is abandoned at a boundary. The coding orchestrators clean up outside steps (`agent/coding/orchestrator.ts:285-296`, `:575-584`); that cleanup becomes activities inside `CancellationScope.nonCancellable`, so a cancelled workflow still runs it.

### Errors

Use cases keep returning `Result`. It converts once, in the wrapper that registers a use case as an activity (`resultActivity`, `src/temporal/activity.ts`):

| Use-case outcome | Channel |
|-|-|
| A value, or an expected outcome the workflow branches on (`skipped`, `superseded`, `stale`) | The activity's return value: a serializable tagged union the workflow matches exhaustively. A neverthrow `Result` doesn't serialize, so the wrapper returns `{ ok: true, value } \| { ok: false, error }`. |
| A transient failure: network, 5xx, 429 | A retryable `ApplicationFailure` typed with the error's `kind`. The activity's retry policy owns it, and `cause.type` still names the kind once attempts run out. |
| A failure that retrying the activity can't fix: a provider's 4xx, missing config | `ApplicationFailure.create({ type, nonRetryable: true, details })`, the type being the error union's `kind`. A provider refusal rides in `details` as a `ProviderRefusal`, not as JSON in a cause's message. |
| A bug | A plain throw, with no kind. It retries to `maximumAttempts`; the workflow reads the untyped failure as `internal`. |

**A failure an activity throws carries no text of its own.** History records a failure's message, stack and cause chain, and a thrown error can carry content: a failed statement's message lists its bound parameters. An activity interceptor on the worker (`scrubActivityFailures`, `src/temporal/scrub-failures.ts`) logs the class, codes and stack frames of each throw out of an activity's execution (`loggableError`, `src/util/loggable-error.ts`), with the workflow, run and activity ids and none of the error's text, and rethrows a failure that holds only an `ApplicationFailure`'s type (also its message), retry flags and details, or, for an untyped throw, its class name as the type and a generic message, retryable. The type and details pass unchanged, so they must be content-free: kinds, ids, counts and statuses. Once the activity's cancellation has fired, a `CancelledFailure` it throws (the signal's reason among them) is rethrown as a `CancelledFailure`, and an abort error (the SDK's `isAbortError`) as an `AbortError`, each with a generic message, so the worker reports the cancellation, pause or reset it would have; any other throw fails as itself. The Observer's heartbeating steps report an untyped throw after their cancellation as a `CancelledFailure` themselves (`heartbeatingStep`, `agent/evolution/observer-function.ts`), since a model call or a statement cut off by the abort throws as itself. Every throw but an asynchronous completion is logged this way at warn or above. A failure the SDK raises outside the interceptor, an argument that fails to decode before it runs or a result that fails to encode after the activity returns, is outside it, and quotes only the malformed value. A typed error's details reach history as `resultActivity` sets them, so its error unions hold kinds, ids and counts: a refresh's text is logged where the activity returns it, and a contract error's schema issues, which can quote the data they reject, reach neither history nor the log. A workflow's own failures carry only its state and arguments, which hold ids and verdicts. A failure converter with `encodeCommonAttributes` moves the message into a payload a codec could encrypt, but it stays in history, and the converter runs where the activity's ids aren't known.

A workflow that handles an activity failure reads `ActivityFailure.cause.type` and parses `details` with Zod; it catches only where the conversion target is the designed failure channel, as [inngest.md](../.agents/rules/inngest.md) requires of `step.run`. A cancellation is never swallowed.

Attempts belong to each workflow's `proxyActivities`: a ported function's `retries: n` becomes `maximumAttempts: n + 1`, and one that declares none has Inngest's default of 4 retries (`DefaultRetryCount`, server v1.53.0) and takes 5. Every activity sets its attempts: Temporal's default is unlimited, which only `emit`, `startRun` and the turn's exit writes `failTurnAndArm` and `interruptTurn` keep, on purpose ([turn-workflow.md → Activities](turn-workflow.md#activities)). A tool handler's failure is non-retryable.

## handle-message on Temporal `[confirmed]`

The loop holds, across iterations, the provider, budgets, counters, an opened transcript with a head-hash chain hashed with `node:crypto`, and `DeliveryHandle`s in process-local adapter maps; it reads the profile, the live tool catalog and the voice bundle outside any step. Workflow code can do none of that, and the messages can't ride in history. So the turn's state moves to Postgres, one row per turn, frozen inputs, iteration and tool call, and every activity rebuilds what it needs from them by id. The design, with its tables, state machines, activities, pauses, delivery, interrupt and failure modes, is [turn-workflow.md](turn-workflow.md).

## Inngest-specific contracts `[proposed]`

What the Inngest functions relied on and no section above replaces:

| Contract | On Temporal |
|-|-|
| The durability map's bare-body rows, which run on every invocation | Each read moves into the activity that uses it. |
| `step-not-found` when a deploy adds a step to a run that planned a parallel group | Gone: nothing looks a step up by name. |
| State serialization: binary fields in `ContentBlock` must be strings before a step returns them | Content reaches Postgres, not history, so the JSONB rules apply instead. |

## Testing `[proposed]`

| Tier | Today | On Temporal |
|-|-|-|
| Unit, use cases | Fake `Durable` | An activity's use case is a plain function over fake deps. No orchestration fake. |
| Workflows and flow control | `@inngest/test` with memoized `steps:`; for flow control, path selection, config shape and the handler (`agent/debounce.test.ts`), with nothing running the engine's debounce or concurrency | Integration tier: the workflows, with mocked or real activities, and the flow layer's lanes, windows, cancels and Schedules run against the server in real time, with short periods (a 300 ms debounce). Slice 1 amends [testing.md](../.agents/rules/testing.md) to say so. |
| Replay safety | One test per memoized step | `Worker.runReplayHistories` runs recorded histories against the current workflow code and fails on a non-determinism error. One history per workflow and per flow-layer mechanism is committed and re-recorded when a change is deliberate. Replay tests run in the unit tier on Node 26, in a file of their own: the replayer installs a promise hook on the host process and never removes it ([sdk-typescript#2521](https://github.com/temporalio/sdk-typescript/issues/2521)). |
| Integration | An Inngest dev server per worker slot | One `temporalio/temporal` dev-server container from `dev/containers.ts` (`server start-dev --headless`, one `--namespace` per worker slot), reached through the app's own `connectTemporal`, and a task queue per file; `@temporalio/testing` isn't a dependency. The dev server's visibility store rejects `ORDER BY`, so tests don't list workflows in order. |

The time-skipping test server isn't used: it is a separate Java binary, unsupported on ARM, and will never support Schedules ([sdk-java#1954](https://github.com/temporalio/sdk-java/issues/1954)).

**Buffered-signal test.** One test holds a lane's workflow task in flight (a worker interceptor delays its completion), sends an `enqueue`, and asserts the job runs, once for the completion command and once for continue-as-new. It pins the server's `UNHANDLED_COMMAND` refusal, which both lanes and windows rest on.

## Deployment `[confirmed]`

| Piece | Setup |
|-|-|
| Versions | `@temporalio/*` 1.27.0; `temporalio/server` and `temporalio/admin-tools` 1.32.2; `temporalio/temporal` 1.10.1, the CLI and dev server, which embeds server 1.32.2; `temporalio/ui` 2.56.4. |
| Server | `temporalio/server`, one container running every service role, configured from the environment (`DB=postgres12`, `POSTGRES_SEEDS`, …). It refuses to start without a dynamic config file, read from `DYNAMIC_CONFIG_FILE_PATH` (default `/etc/temporal/config/dynamicconfig/docker.yaml`). |
| Postgres | Two databases, `temporal` and `temporal_visibility`, on the instance cogmo already uses. Upstream documents v12 and later, its CI runs 13 and its sample 16; 18 rests on the spike alone ([Measurements](#measurements)) `[research]`. `temporalio/admin-tools` creates and migrates them: `temporal-sql-tool create-database`, `setup-schema -v 0.0`, `update-schema -d …/postgresql/v12/{temporal,visibility}/versioned`. A server upgrade re-runs `update-schema` first. `temporalio/auto-setup` is deprecated and not used. |
| Namespace | One per deployment, created with `temporal operator namespace create`: Schedule, lane, window and run ids are namespace-wide, and the Schedule reconcile deletes every `cron:` Schedule the registry doesn't declare. Retention 720 h ([Event fan-out](#event-fan-out)). |
| Redis | Not needed |
| Network | The frontend's gRPC port is reachable by cogmo only, as Inngest and Hindsight are today (deploy.md → Securing internal services). |
| Authentication | Mutual TLS, recommended: the frontend requires a client certificate from a CA kept to cogmo's certificate and the server's own (`TEMPORAL_TLS_REQUIRE_CLIENT_AUTH`, `TEMPORAL_TLS_CLIENT1_CA_CERT`), and cogmo presents one (`TEMPORAL_TLS_CERT_FILE`, `TEMPORAL_TLS_KEY_FILE`, `src/temporal/tls.ts`). Plain network isolation stays allowed. No authorizer: any holder of an admitted certificate has the whole server. |
| UI | Optional and off by default. `temporalio/ui` supports OAuth SSO (`TEMPORAL_AUTH_ENABLED`); without it, it stays on a private network. It stays on 2.56.x while the server is 1.32: 2.57 and later need an API version 1.32 doesn't support. |
| Worker | In the cogmo process, started by `serve` after bootstrap and before the web UI and the Inngest endpoint; `serve` owns the shutdown signals, and a worker failure ends it non-zero after the teardown ([infrastructure.md](infrastructure.md#shutdown-confirmed) → Shutdown). Still one process and one image. |

## Migration plan `[proposed]`

### On the train

- **A slice moves its functions wholesale.** The PR that adds a function's Temporal version deletes its Inngest version. Functions sharing a concurrency key move together: the two engines' limits don't see each other.
- **Train commits are for tests only.** A build between two of them hands nothing over: work Inngest admitted for a consumer a later commit moves is stranded. Only `main` before the train merges and the finished major are deployed.
- **The engines run side by side only between train commits.** One publisher sends every event to Inngest, as today, and the events a Temporal function concerns to the dispatcher as well, and each engine runs what it hosts; a workflow's `emit` activity sends through it too. A batch with no event a Temporal function concerns goes to Inngest alone; any other batch needs a non-empty id on every event, and its routed events pass the dispatcher's schema check, before either engine is sent anything. A one-shot CLI command connects to Temporal only for such a batch. Inside an Inngest function the publisher call sits in a step. An event that triggers or cancels a Temporal function carries a stable id, from durable state where a row exists, else minted once per intent ([Event fan-out](#event-fan-out)), added to its emitters in the slice that moves its first consumer.
- **`Durable.sendEvent` is that step**: `fromStepTools` takes the publisher, and `sendEvent` runs `publisher.send` in a step under its id. Every emit from an Inngest function reaches Inngest, and the dispatcher too when a Temporal function concerns the event, so a slice that moves a consumer re-routes none of its emitters; it still gives them ids. A bare `step.sendEvent` reaches Inngest only, and no function calls it.
- **A slice adds the boot re-arm of what it moves** ([Cutover](#cutover-proposed)).
- **The Daytona backend and its `git-remote` transport leave before slice 5**, in the same major ([sandbox.md](sandbox.md#operator-upgrade-confirmed) → Daytona Removal). Slice 5 ports the coding orchestrators without the transport's steps; verify's `provision-askpass` stays. Run-branch cleanup (`coding-cleanup-run-branch`) and the two run-branch sweeps go with the transport; no release shipped them as workflows, so none stays registered.

| Slice | Content |
|-|-|
| 1 | `src/temporal/`: client, the worker `serve` starts, the flow layer with its tests, the publisher, the container factory, deployment docs, and the image-size cost in [Measurements](#measurements). A Temporal rule file in `.agents/rules/` with its AGENTS.md section and `CLAUDE.md` import, an amendment to state-machines.md for workflow-internal units ([Where state lives](#where-state-lives-proposed)), the testing.md amendment, and a Temporal section in the reviewer's checklist. No function moves. |
| 2 | Class-A leaves, each in its own PR with the functions that share its trigger: the crons, tickers, reapers and sweepers; `idle-timer`; the boundary waiter and janitor with `boundary-prompt-edit`, Telegram's boundary function rebuilt over the transport's channel action port (`design/transport/adapters.md` → Channel actions, which lands with the boundary slice); the coding leaf functions; the model-catalog refresh; then `scheduled-task-fire`, after the tickers. Telegram's other per-channel functions each move as an action of that port: the pipeline gate and coding progress with the slice that moves their trigger; the coding failure notice as `coding-failure-notice`, one function for every channel, on `coding/task/failure-notice`; the deploy outcome as `skill-deploy-outcome`, on `skills/deploy/outcome`, which carries the conversation and the deploy's id, while the auto-register's activity posts a rejection itself. Last, before slice 3 and in a PR of its own: the cutover runner (`orchestration_cutovers` and the re-arm) with the idle re-arm, and the operator's cutover steps (backup, stop order, restore) in [deploy.md](../deploy.md). `direct-inbound` is not ported: slice 7 replaces it with an HTTP edge, since Direct clients are external and only cogmo reaches Temporal's frontend. |
| 3 | The debounce router, with the inbound re-arm. The sub-second debounce state machine and its events are deleted. Tests that post `inbound/arrived` straight to Inngest's event API (`smoke.e2e`, and the `learning-loop`, `pipeline`, `pipeline.mcp`, `prompt-caching` and `skill-authoring` integration files) move to the publisher. |
| 4 | The Observer; the keyed cooldown write, so a write retried after its commit doesn't advance the cooldown twice; the skills cron fire; the pipeline gate resolver and gate waiter, which share `pipeline/gate.pending`, with Telegram's gate prompt as a channel action and the gate re-arm. `learning-loop.integration.test.ts`'s direct `conversation/idle` post and `pipeline-run.integration.test.ts`'s `pipeline/gate.resolved` sends move to the publisher. |
| 5 | The coding orchestrators, with Telegram's coding progress on their `coding/task/start` trigger as a channel action: class-B rebuilds, cleanup as activities. Their reconciler on `inngest/function.failed` gives way to the lane's report, which gains `childRunId` and reaches its consumer through `where`; their events are owed ([owed-events.md → Rollout](owed-events.md#rollout) slice 6), and the re-arm covers their tasks. Design and PR order: [coding-delegation.md → Orchestration on Temporal](coding-delegation.md#orchestration-on-temporal-confirmed). |
| 6 | `handle-message` as `turnWorkflow`, in the PRs of [turn-workflow.md → Build order](turn-workflow.md#build-order). A failed turn runs its own Fail, the lane's report or the turn reconciler; `route-wake` takes `inbound/ready`, and `handle-message` takes `turn/wake`. It moves without `pipeline-stage-runner`, whose move follows in 6b and puts the stage on the same lane. |
| 6b | `pipeline-stage-runner` as `pipelineStageWorkflow` on the conversation's turn lane, its stage turn a `turns` row driven by the turn's body, in the PRs of [stage-workflow.md → Build order](stage-workflow.md#build-order), with the stage re-arm. Stage events and gate keys carry the stage's index, not its slug; `ToolSpec.durable` is deleted. `pipeline-run.integration.test.ts`'s `response/ready` resend becomes the origin-turn state the stage's poll reads. |
| 7 | First the Direct ingress ([transport/direct-ingress.md](transport/direct-ingress.md)): an authenticated cogmo HTTP route that accepts a message in the request under the client's idempotency key, and a reply feed that replaces `adapter/direct/outbound`; `scripts/console.ts` and the integration and e2e tiers move to them, then `direct-inbound` and `adapter/direct/inbound` are deleted. Then Inngest leaves the code: `src/inngest/`, `@inngest/test` and its test containers, with what it leaves set in the environment handled as [Leftover `INNGEST_*` settings](#leftover-inngest_-settings-confirmed) says. `.agents/rules/inngest.md` is deleted with its `CLAUDE.md` import, and every reference to it rewritten: state-machines.md (its re-entry-guard and idempotency-key bullets), store-pattern.md (the keyed-insert shape), testing.md, the Inngest and `Durable` sections of AGENTS.md, section 4 of the reviewer's checklist; and crash-recovery.md, scheduling.md and architecture.md → Orchestration Coupling. [deploy.md](../deploy.md), [infrastructure.md](infrastructure.md), the Orchestration row of [decisions.md](decisions.md), AGENTS.md → Stack and `.agents/rules/temporal.md` → On the train are rewritten for Temporal alone. The server and Redis leave the deployment once the cutover is `confirmed`. |

### Cutover `[proposed]`

**Unit:** the deployment's one move from the last Inngest release to the major, recorded in one `orchestration_cutovers` row in `agent/store/`, added with the re-arm runner before slice 3 ([Migration plan](#migration-plan-proposed)): `id`, `created_at`, `kind` (pgEnum `cutover_kind`: `inngest_to_temporal`, at most one row, or `temporal_rebuild`), `status` (pgEnum `cutover_status`: `rearming`, `done`, `superseded`) and `namespace_id` (the id the server gave the Temporal namespace the work was handed to, unique), all NOT NULL. At most one row is `rearming` or `done`. `old`, `stopped` and `confirmed` are operator states nothing records.

The same table, runner and steps rebuild from an empty Temporal, after its databases are lost or cogmo's is restored from a backup: [temporal-rebuild.md](temporal-rebuild.md), which also has the transitions to `superseded`. A boot connected to another namespace than the current row's refuses to start ([What the boot does](temporal-rebuild.md#states)).

**No check certifies Inngest quiescent.** The run lists (`/v2/runs`, and `/v0/gql`, which `--no-ui` removes) don't show a pending debounce, which is no run until its timer fires. `inngest_queue_depth` counts every cron's next tick, so it never reaches zero while crons are synced. The Redis key layout is internal and undocumented. So the cutover abandons what Inngest holds and re-arms it from Postgres, once. What the re-arm can't rebuild is lost if it is in flight ([residuals](#cutover-residuals)), so the operator cuts over at a quiet moment.

```mermaid
stateDiagram-v2
  [*] --> old
  old --> stopped: cogmo, Inngest and Redis stopped; database and skills repo backed up
  stopped --> rearming: the major's first boot
  rearming --> rearming: a crash; the next boot re-arms again
  rearming --> done: re-arm complete
  done --> confirmed: the operator
  stopped --> old: restore, or a refused boot (no restore)
  rearming --> old: restore
```

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| `old` | `stopped` | The operator stops cogmo, then Inngest and Redis, and backs up the database and the skills repo (`COGMO_SKILLS_PATH`) | — | The backups; Inngest's and Redis's data kept |
| `stopped` | `rearming` | The major's boot: the guards, migrations, then the row | The guards, under the bootstrap lock ahead of migrations, else the boot refuses to start: the Daytona guard, no non-terminal `coding_tasks` row with a `git-remote` assignment ([sandbox.md](sandbox.md#operator-upgrade-confirmed) → Operator upgrade); the pipeline guard, no non-terminal `pipeline_runs` row whose pinned definition or outputs don't parse, or whose `current_stage` is absent from that definition, which the `stage_index` backfill could not place, and no `waiting_gate` row the re-arm can't start a waiter for ([stage-workflow.md → Cutover](stage-workflow.md#cutover)). The row: `INSERT … ON CONFLICT DO NOTHING`, which any of the table's unique indexes stops, then a read of the current row | The row, with the connected namespace's id |
| `rearming` | `rearming` | A boot after one that died mid-re-arm | The row read in `rearming` | The re-arm again, on the same ids; a parked gate moves to one more waiter |
| `rearming` | `done` | The boot, once the re-arm returns | `WHERE id = $1 AND status = 'rearming'` | `status = 'done'` |
| `done` | `confirmed` | The operator: turns answered, crons ticking, no stalled workflow task | — | Inngest and Redis leave the deployment |
| `stopped` | `old` | The operator starts Inngest and Redis with their kept data, then the previous release, after a guard refused the boot | Nothing was written | — |
| `stopped`, `rearming` | `old` | Restore: both backups, the previous release, Inngest and Redis with their data | The major has admitted nothing. From `done` on, the way out is forward. | Temporal's two databases dropped and set up again per [Deployment](#deployment-confirmed), namespace included, so a later attempt starts empty |

The skills repo is restored with the database because the major's boot commits its toolchain to the repo's `main`, and records that in Postgres, before the cutover row is read (`boot/locked-bootstrap.ts`).

**Boot.** Under the bootstrap lock (`db/bootstrap-lock.ts`, a session advisory lock that serializes its holders and is released if the holder's connection dies), migrations (`boot/locked-bootstrap.ts`); later, under it again in `bootstrapRuntime`, the row read, the re-arm through the dispatcher on the Temporal client alone, and the move to `done`. A concurrent boot waits on the lock, then reads `done` and re-arms nothing. A fresh install inserts the row, finds no stop and re-arms nothing. The second runs before the owed-event relay starts and before `startTransport` starts the adapters (`agent/cutover/run-cutover.ts`, called from `boot/runtime.ts`); `serve` starts the web UI and connector servers (`startWebUi`, `startConnectors`) after `bootstrap()` returns, and the Schedules' reconcile and the worker after `done`. Nothing is admitted before `done`, so the re-arm races no new work unless the lock's connection is lost mid-run ([failure modes](#cutover-residuals)). **The fence:** each transaction a step opens first reads the row `FOR SHARE`, and each dispatch and each step of a sandbox teardown reads it just before; once it isn't `rearming`, the step writes nothing further and the boot fails: `completed_elsewhere`, or the error of unlocking the lost connection. Each re-armed item carries a fixed id, its normal path's except where the table says otherwise, so a re-arm run twice lands once; a gate alone moves again, and its earlier waiter stops at its next successful check. An owed event the relay had marked `refused` is logged by id at error and not counted. The steps, their order and the bounds of a rebuild are in [temporal-rebuild.md → The steps](temporal-rebuild.md#the-steps); its held turns, settlements, cooldown lapses and scheduled fires find no rows at the move from Inngest. Bounds count from the stop, whose proxy is the newest `inbound_messages` or `messages` `created_at` before the cutover row: nothing writes either while cogmo is down. A re-armed inbound or reply must also fall within 24 hours before the cutover row's `created_at`, so a quiet spell before the stop re-arms nothing stale, and a stop-to-boot gap over 24 hours re-arms no inbound or idle timer. The bounds are exclusive: a row exactly at one, such as a reply exactly an idle timeout before the stop or exactly 24 hours before the cutover row, is not re-armed. A re-armed window's timer starts when the worker first runs it, so a re-armed idle timer fires a full idle timeout after the worker starts. A re-arm reads rows from before the cutover row's `created_at` only. Each bound is a millisecond-precision value compared with the stored timestamp. The cutover is the released major's: a train build run on a real database moves the row to `done` with only the re-arm steps it has, and a later build re-arms nothing.

| Pending in Inngest | Truth in Postgres, and the bound | Re-arm, and its id |
|-|-|-|
| A debounce window; a queued or running turn | Waiting inbound rows ([turn-batching.md → Admission](turn-batching.md#admission)), cooldown or not (the router admits arrivals during a cooldown and admission applies it, `agent/turn/admit-wake.ts`), each conversation's newest received within an hour of the stop. The hour and the 24-hour cap are a loss policy, not a bound on what Inngest held: `DEBOUNCE_MAXWAIT_SECONDS` is configurable and `0` sets no ceiling. | `inbound/arrived` for the newest, `inbound-arrived-<inboundMessageId>`. A scheduled fire's inbound is announced under the same id ([scheduling.md → Admission](scheduling.md#admission)). Query `TurnStore.listNewestWaitingInbound` (`agent/cutover/rearm-inbound.ts`), after the idle re-arm, so a re-armed inbound above a re-armed reply cancels its timer. |
| An idle timer | Conversations whose newest reply is younger than the idle timeout (60 minutes by default) at the stop. The bound is a cutoff, not proof a timer fired: an older reply's timer has normally fired, and the cutoff keeps [observation.md](observation.md) → Dormant conversations' no-sweep policy. | `response/ready` for that reply, `response-ready-<messageId>`, the id slice 2 gives the turn's `response/ready` (`announceReply`). Query `AgentStore.listConversationsAnsweredSince`, with the cutover runner. |
| A gate waiter | Every run in `waiting_gate` created before the cutover row, the gate in its pinned definition | The transition `gate(w)` → `gate(w + 1)`, w being 0 at this cutover's first pass, with its `pipeline/gate.pending` recorded owed in the same transaction: the waiter `pipeline-gate-waiter:<gateKey>:w<w + 1>` runs the gate's full timeout and reminder count from the cutover, and the gate prompt posts no second keyboard ([stage-workflow.md → Ids and events](stage-workflow.md#ids-and-events)). A run whose stage is no gate with its configuration was refused by the boot guard. Query `PipelineRunStore.listRunsParkedAtGate` (`agent/cutover/rearm-gate-waiters.ts`). |
| A plan approval's hand-off | Tasks in `awaiting_approval` with `plan_approved_at` set: the stamp committed (`approvePlanIfPending`, `agent/coding/store/index.ts:1013`), the emit lost or pending. And unstamped `awaiting_approval` tasks whose `trigger_source` is `evolution` or `signal_pipeline`: no interactive gate (`resolveGate`, `agent/coding/plan-gate-stage.ts:102-116`), so their run, abandoned between `set-status-plan-ready` and the clear, owed the clear. | For the second, `approvePlanIfPending` first, as the run would. Then `coding/task/plan-approved`, `plan-approved-<taskId>` (`agent/coding/plan-gate-stage.ts:158`), as `planGateEmission` owes it (`agent/coding/plan-gate.ts:29`). Query `CodingStore.listTasksForCutover` (`agent/cutover/rearm-coding-tasks.ts`), with slice 5's execute PR. |
| A coding orchestrator's trigger | Tasks in `queued`, `pending_verify` or `pending_fix`: no run holds them, the trigger lost or pending, and for the last two the predecessor's post-hand-off cleanup maybe not run. | The predecessor's cleanup (the task's containers by label, and the askpass dir for `pending_fix`), then the trigger at the row's `presubmit_fix_passes`: `task-start-<taskId>`, `cli-done-<taskId>[-f<n>]`, `presubmit-refused-<taskId>-f<n>`; the claim drops one already taken ([coding-delegation.md → Cutover re-arm](coding-delegation.md#cutover-re-arm)). Each row lands with the slice 5 PR that moves its consumer. |
| A plan keyboard | Unstamped `awaiting_approval` tasks with source `user`: the keyboard may never have rendered, and the run may have died before a profile auto-approval | `dispatcher.startRun` of `coding-progress` as `coding-progress:task-start-<taskId>`: the worker runs it once the channels are up, and its renderer posts the keyboard from the row; no approval is inferred ([coding-delegation.md → Cutover re-arm](coding-delegation.md#cutover-re-arm)), with slice 5's plan PR |
| A running coding orchestrator | Tasks in `planning`, `executing`, `verifying` or `pushed` | For `pushed`, the PR attached first if one opened (`attachTaskPr`, whose guard allows `pushed`), so a re-run retries it; then `failTaskIfNonTerminal` with `cutover_abandoned`, a failure reason slice 5 adds, recording `coding/task/failed`, `task-failed-<taskId>`, owed in the same transaction for the relay to send after `done`. Each status lands with the slice 5 PR that moves its function. |
| A stage run or its `pipeline/stage.due` | Runs in `running` | `pipeline/stage.due`, recorded owed as `pipeline-stage-due-<runId>-<stageIndex>-<iteration>:handover-<id>`, the cutover row's id: every such run is in phase `none`, so its stage runs again under its prompt row and tool keys ([stage-workflow.md → Cutover](stage-workflow.md#cutover)). Query `PipelineRunStore.listRunningRuns` (`agent/cutover/rearm-stages.ts`). |
| A boundary waiter; a skill run | `boundary_pending.expires_at`; `skill_runs`' recovery point | Nothing: `boundary-janitor` (`transport/boundary/janitor.ts:48`) and `skill-runs-sweeper` (`skills/runs-sweeper.ts:42`) |
| Retries, `onFailure`, `conversation/errored` | The rows above | Covered above. A lost `conversation/errored` sets no cooldown. |

**Cost.** One pass: a query per row above, over conversations active in the hour before the stop, parked gates and unfinished tasks and runs, and one dispatcher call per item. No model call.

#### Leftover `INNGEST_*` settings `[confirmed]`

Once slice 7 has taken Inngest out of the code, nothing reads any `INNGEST_*` variable: cogmo's own (`INNGEST_BASE_URL`, `INNGEST_MODE`, `INNGEST_SERVE_PORT`, `INNGEST_DEV`, and `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` with their `_FILE` forms) or one the SDK read. **`serve` ignores the ones still set and starts.** Once the cutover row reads `done`, it logs one warning that names them, never their values, and says to remove them when Inngest is retired. A boot that stops before `done` logs nothing: going back needs them.

| Alternative | Why not |
|-|-|
| Refuse to start, as for `SANDBOX_BACKEND=daytona` and `DEBOUNCE_RESUME_POLICY` | Going back needs these settings until the cutover is `done`, so every first boot of the major finds them set, and a refusal would block the upgrade itself. |
| Refuse once the cutover is `done` | The next restart after a successful upgrade would fail over settings that change nothing. |
| Ignore them silently | Dead credentials would stay in the environment unnoticed. |

So slice 7 also takes `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` off the list of variables read through `_FILE` (`src/env.ts`): an operator who deletes the key files but leaves the variables must not be stopped at boot by a missing file.

#### Cutover residuals

| In flight at the stop | Lost |
|-|-|
| A reply the last Inngest release persisted and had not yet delivered | Its delivery; the transcript holds it |
| A pipeline stage in flight, at any point before it advances: its tool steps and streamed reply precede its persist | Nothing: the run is `running` at that cursor, its transcript written or not, and the stage re-arm runs it again: what it streamed or persisted appears twice, re-billed, its tool effects repeated where no key dedups them. The operator reads Inngest's run listing for `pipeline-stage-runner` (`/v2/runs`) just before stopping cogmo and stops when it shows none in flight, or accepts one repeated stage; the listing is a reading, not a certificate (no check certifies Inngest quiescent, above) |
| A gate's `pipeline/gate.pending` before its keyboard was posted | The keyboard; the re-armed waiter's reminders and timeout apply |
| A tap's `pipeline/gate.resolved` | The tap: the user taps again, or the timeout applies |
| A resolved boundary's keyboard edit (`conversation/boundary/resolved`) | The edit: the prompt keeps its keyboard |
| A parked gate's elapsed wait | Its deadline restarts at the cutover and its reminders repeat, which is accepted |
| A scheduled-task or skill cron fire its ticker had advanced | The fire: the last Inngest release's tickers send it in a step after the advance commits; the major's owe it with the advance ([owed-events.md](owed-events.md)) |
| Cron ticks during the stop | Late, not lost: the first Schedule tick finds the due rows |
| A skill deploy outcome, coding failure notice, skill auto-registration or other coding leaf event | Not repeated; `/skills` lists the deploy, and a failed task's row keeps its reason and detail. Nothing sweeps run branches in the major: the operator deletes them after the cutover ([sandbox.md](sandbox.md#operator-upgrade-confirmed) → Operator upgrade). |
| An Observer run | Its turns wait for the conversation's next fire |
| A coding task failed `cutover_abandoned` | Its run's work: the worktree and branch stay on the host, and for a `pushed` task whose PR lookup failed, any PR it opened stays untracked |
| Inbounds whose newest is older than the hour before the stop, or than 24 hours before the cutover | Answered at the conversation's next arrival |
| An idle timer neither armed nor re-armed: its reply outside the age cutoff, or its announcement delayed or unconfirmed | One Observer fire, until the conversation's next reply |
| An idle timer that had fired before the stop, its reply inside the bounds | Nothing; the re-armed timer fires again and costs one Observer run that finds nothing new |
| An unstamped `user` task whose keyboard rendered | Nothing; the re-arm posts a second keyboard, and either tap approves once |
| An unstamped `user` task whose channel isn't running when the re-armed `coding-progress` runs | Its keyboard: the task waits in `awaiting_approval` until the user asks again or the operator cancels it |

| Failure | State left | Why it is safe, or the residual |
|-|-|-|
| The major dies mid-re-arm | `rearming` | The next boot re-arms again onto the same ids: an idle window drops an `arrive` no newer than its newest and the router's open window restarts on it, a fired router window runs once more for one extra wake ([transport/debounce.md](transport/debounce.md) → Failure modes), a run starts with `REJECT_DUPLICATE`, an owed event is recorded once, a parked gate moves to one more waiter and the one before it stops at its next successful check, a task fails conditionally. |
| The bootstrap lock's connection dies mid-re-arm | `rearming`, then `done` | Postgres releases the session lock, so another boot takes it, re-arms the same ids and moves the row to `done`, waiting for a step's transaction in flight. This boot's next step, or its own move to `done`, finds the row moved (`completed_elsewhere`), writes nothing and fails the boot, as does its unlock on the dead connection. Residual: the one effect already past its check when the row moves sends one item twice, under its fixed id, or takes one sandbox object, or the askpass dir, of a task the other boot is running, which can fail its run. Nothing is admitted twice: an open idle window drops an arrival whose order equals its newest, and the router's restarts on it; an arrival after a window fired starts a new window, which fires once more: the router's extra wake admits only rows still pending, and the idle timer's fire-time check decides, its `conversation/idle` carrying the first fire's id. |
| An Inngest turn streamed but hadn't persisted its reply | Rows `pending` (the backfill releases a batch whose reply never committed) | The re-armed turn answers again; the user sees the partial stream, then a full reply. |
| An edge committed a row and died before its emit | Row, no event | The inbound re-arm finds it within the hour; the janitor finds boundary rows. |
| The major starts while the old process still runs | Two processes | Not detectable by the major. The residual of two `cogmo serve` processes today: each boot reaps the other's sandbox containers ([sandbox.md](sandbox.md#data-model-confirmed) → Data Model), and both poll Telegram, drawing 409s. |
| Inngest stops before the old process | The old process admitting with its emits failing | Inbounds committed meanwhile have no event; the inbound re-arm finds them within the hour. |
| An external client posts to Inngest's event API once `stopped` | Lost | The operator stops such clients before the upgrade, and once the major runs registers each with slice 7's ingress ([deploy.md → Upgrading to the Temporal major](../deploy.md#upgrading-to-the-temporal-major)). |
| The boot refuses a non-terminal `git-remote` task | `stopped` | Nothing was written, so the previous release starts again on the same data with no restore; the operator finishes or cancels the task there. |
| The boot refuses a non-terminal pipeline run it can't carry over | `stopped` | Nothing was written, so the previous release starts again with no restore. There a `waiting_gate` run is cancelled by its keyboard's Cancel tap, or by a timeout whose action is abort; a timeout that proceeds marks it `completed`, its stage never run. A `waiting_gate` run whose stage is no gate with its configuration is cancelled by its keyboard's Cancel tap where one was posted. A `running` run is failed `unknown_stage` by the old stage runner at its next `pipeline/stage.due`. A run none of these reaches (no keyboard, no waiter, no event coming, or a row the previous release can't read either) is failed by the operator's statement, which does what the runner does: `status = 'failed'`, `failure_reason = 'unknown_stage'`, where the id and status are the ones the refusal named and `current_stage` is read from the row |
| The major's boot fails before `done` | `stopped` or `rearming` | Fix forward, or restore. |
| A boot fails after `done` | `done` | Fix forward only: the major may have admitted work a restore would lose. |
| A one-shot command publishes before the major's first `serve` (through `withPublisher`, the CLI's publisher) | A workflow started ahead of the cutover row | Harmless: with no handover recorded the command publishes, and no worker polls the task queue until `serve` starts it after `done`, so the workflow waits; its id is the one the command minted for the intent, and the re-arm starts nothing of its kind. A restore drops it with Temporal's databases. |

## Measurements

From the spike at `d61c9ccb`, on Node 26.13.1 with `@temporalio/*` 1.25.0. Temporal 1.32.2 with Postgres 18; Inngest 1.52.0 `inngest start` with Postgres 18 and Redis, over connect. A worker on the same host, zero-length work.

Per step, sequential steps inside one run:

| | p50 / p95, ms |
|-|-|
| Inngest `step.run` | 2.6 / 10.5 |
| Temporal activity | 15 / 32 |
| Temporal local activity | 0.8 / 1.0 |

Inngest's figure matches the "~2ms per step" in [decisions.md](decisions.md) → Orchestration.

Across workflows, p50:

| Path | Temporal | Inngest |
|-|-|-|
| Emit → the turn's first step | 64–99 ms | 300 ms |
| Next queued turn on the same key | 125–200 ms | 145 ms |
| Debounce overhead beyond its period | 800 ms (300 ms period) | 1,550 ms (1 s period) |

Temporal's cross-workflow hops, a child start, a child's completion reaching its parent and a signal-driven workflow task, each wait about 50 ms, on the dev server and the real server alike, whatever the worker's poller settings. That is the hand-off and debounce rows.

Memory, `docker stats` after the bench (idle in parentheses):

| | Server | Its Postgres | Redis |
|-|-|-|-|
| Temporal 1.32.2 | 119 MiB (66) | 174 MiB (150) | — |
| Inngest 1.52.0 | 122 MiB (34) | 61 MiB (36) | 11 MiB |

Image: the worker's native bridge and SDK grow cogmo's image from 991 to 1,074 MB (amd64), with the bundler pruned.

## Open questions and residuals

- **Durable edge emits.** [owed-events.md](owed-events.md) `[proposed]`: the edge records the event in its row's transaction, and a relay publishes it. Its decision rule says when an emit uses that, the `emit` activity, a reconcile from Postgres, or catch-and-log.
- **Pausing the provider.** `auth` and `billing` are account-wide, so pausing the provider across conversations fits them better than pausing each turn that meets them.
- **One trace per turn.** The worker opens a span per activity attempt (`src/temporal/trace-activities.ts`), so a turn's traces are joined by `temporalWorkflowId`. One trace across the turn needs the workflow half of `@temporalio/interceptors-opentelemetry-v2`, which is not used: it puts every turn of a lane in the lane's trace, since the lane starts them as children; it samples every workflow's trace whatever `OTEL_TRACES_SAMPLER` says; its exporter copies the workflow's whole info onto each span; and it adds a header to every activity in history.
- **A second worker.** Stream handles and the coding worktrees pin activities to one process. More than one worker needs a task queue per process.
- **The scheduling ticker** could become one Temporal Schedule per task. Not planned.

Residuals are stated in the failure-mode table of the unit they belong to.
