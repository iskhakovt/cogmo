# Orchestration on Temporal `[proposed]`

The plan for moving cogmo's orchestration from Inngest to Temporal.

## Decision

Decided by the owner ([decisions.md](decisions.md) → Orchestration); the plan below stays `[proposed]`.

- **Cogmo moves to Temporal**, keeping function configuration declarative through a flow layer ([The flow layer](#the-flow-layer-confirmed)).
- **It ships in one major release** with the other breaking changes, built on the release-train branch `next-major`, which merges into `main` once complete. Operators upgrade once: stop the last Inngest release, start the major. The major takes over what Inngest held by the [Cutover](#cutover-proposed): a boot re-arm from Postgres instead of a drain, under its loss policy.
- **The official SDK, `@temporalio/*`, is approved as a runtime dependency.** It is the only TypeScript SDK, and it ships the native bridge its worker needs.
- **The data-model changes the plan needs are approved:** the four turn tables, the user row's unique index, slice 4's keyed cooldown write if it extends `CooldownStateSchema`, the `orchestration_cutovers` table, `cutover_abandoned` in the coding failure-reason enum, and `coding_tasks.verify_output` with its CHECK. The turn's design review settles the turn's exact shape ([Entry criteria](#entry-criteria-for-the-turns-design-review)).
- **The cost of moving is the turn pipeline.** About half of the 179 step call sites port mechanically. `handle-message` needs the redesign in [handle-message on Temporal](#handle-message-on-temporal-proposed) and its own design review before any code.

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

- the turn-pipeline redesign ([handle-message on Temporal](#handle-message-on-temporal-proposed));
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

**What stays in Postgres:** every domain lifecycle (`coding_tasks`, `pipeline_runs`, `skill_runs`, `turn_observations`, `scheduled_tasks`), unchanged, and the turn and its iterations ([Turn](#turn-proposed)), which follow state-machines.md to the letter.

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
  trigger: "inbound/ready",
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
| Workflow-task failure: a bug or a non-determinism error | `open`, stalled | The server retries the task indefinitely, and every job on the key waits. Residual: needs an alert on failing workflow tasks; a deploy fixes it. |
| A deploy with the lane open | `open` | [Versioning](#versioning) |
| Two producers enqueue at once | Both `queued` | The server orders the signals. Order is arrival at the server. |
| The same event delivered twice | One job | Dropped while queued or running, `duplicate` after it closed. |
| A backlog, or a storm of signals, while a long job runs | `open`, queue and history growing | The lane continues as new only while its input serializes to at most 1.5 MB, since an oversized input fails the workflow task (`PAYLOADS_TOO_LARGE`); otherwise it keeps draining in its current history and continues once the queue fits. `laneAlarm` (an error log and the `cogmo.flow.lane_alarms` counter) fires at the backlog threshold and when a continue-as-new is skipped; an alarm out of attempts is logged and the lane carries on. |
| 10,000 signals in one run | `open`, enqueues refused | Residual: the server refuses enqueues until the lane continues as new; `emit` retries through it, an edge's direct emit doesn't ([Event fan-out](#event-fan-out)). |
| The history limit (50 MB or 51,200 events) | Terminated | Residual: the queue is lost, as when an operator terminates the lane. |
| An enqueue races the lane's completion or its continue-as-new | `open`, or a new run | The server fails the workflow task with `UNHANDLED_COMMAND` while a signal is buffered and hands the signal to a new task. The buffered-signal test in [Testing](#testing-proposed) pins it. |
| The lane is terminated by an operator | The queue lost; the running child terminated with it; nothing reported | Operator action only. The lane's reporting path dies with it, so domain rows are the backstop: the turn's `turns` row stays `open` with its rows `claimed` until the reconciler fails it `abandoned` ([turn-batching.md → The reconciler](turn-batching.md#the-reconciler-proposed)), and the sweepers find the rest. |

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
| `emit` fails on a contract error | Nothing delivered | The workflow fails, and its lane reports it; an unlaned one, a waiter, is not reported, so a gate whose timeout resolution fails this way stays `waiting_gate` until a tap. The turn's `response/ready` goes through `announceReply`, which a refusal doesn't fail ([The DB is the turn's state](#the-db-is-the-turns-state)). |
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

Use cases keep returning `Result`. It converts once, in the wrapper that registers a use case as an activity, which replaces `asNonRetriable` (`agent/turn-step-runner.ts:59`):

| Use-case outcome | Channel |
|-|-|
| A value, or an expected outcome the workflow branches on (`skipped`, `superseded`, `stale`) | The activity's return value: a serializable tagged union the workflow matches exhaustively. A neverthrow `Result` doesn't serialize, so the wrapper returns `{ ok: true, value } \| { ok: false, error }`. |
| A transient failure: network, 5xx, 429 | A retryable `ApplicationFailure` typed with the error's `kind`. The activity's retry policy owns it, and `cause.type` still names the kind once attempts run out. |
| A failure that retrying the activity can't fix: a provider's 4xx, missing config | `ApplicationFailure.create({ type, nonRetryable: true, details })`, the type being the error union's `kind`. A provider refusal rides in `details` as a `ProviderRefusal` (`agent/turn-step-runner.ts:36`), not as JSON in a cause's message. |
| A bug | A plain throw, with no kind. It retries to `maximumAttempts`; the workflow reads the untyped failure as `internal`. |

**A failure an activity throws carries no text of its own.** History records a failure's message, stack and cause chain, and a thrown error can carry content: a failed statement's message lists its bound parameters. An activity interceptor on the worker (`scrubActivityFailures`, `src/temporal/scrub-failures.ts`) logs each throw out of an activity's execution, with the workflow, run and activity ids, and rethrows a failure that holds only an `ApplicationFailure`'s type (also its message), retry flags and details, or, for an untyped throw, its class name as the type and a generic message, retryable. The type and details pass unchanged, so they must be content-free: kinds, ids, counts and statuses. Once the activity's cancellation has fired, a `CancelledFailure` it throws (the signal's reason among them) is rethrown as a `CancelledFailure`, and an abort error (the SDK's `isAbortError`) as an `AbortError`, each with a generic message, so the worker reports the cancellation, pause or reset it would have; any other throw fails as itself. The Observer's heartbeating steps report an untyped throw after their cancellation as a `CancelledFailure` themselves (`heartbeatingStep`, `agent/evolution/observer-function.ts`), since a model call or a statement cut off by the abort throws as itself. Every original is logged at warn or above. A failure the SDK raises outside the interceptor, an argument that fails to decode before it runs or a result that fails to encode after the activity returns, is outside it, and quotes only the malformed value. A typed error's details reach history as `resultActivity` sets them, so its error unions hold kinds, ids and counts: a refresh's or a contract error's text is logged where the activity returns it. A workflow's own failures carry only its state and arguments, which hold ids and verdicts. A failure converter with `encodeCommonAttributes` moves the message into a payload a codec could encrypt, but it stays in history, and the converter runs where the activity's ids aren't known.

A workflow that handles an activity failure reads `ActivityFailure.cause.type` and parses `details` with Zod; it catches only where the conversion target is the designed failure channel, as [inngest.md](../.agents/rules/inngest.md) requires of `step.run` today. A cancellation is never swallowed.

Attempts belong to each workflow's `proxyActivities`: a ported function's `retries: n` becomes `maximumAttempts: n + 1`, and one that declares none has Inngest's default of 4 retries (`DefaultRetryCount`, server v1.53.0) and takes 5. Every activity sets its attempts: Temporal's default is unlimited, which only `emit` and `startRun` keep, on purpose. A tool handler's failure is non-retryable, as today (`agent/turn-step-runner.ts:100`).

## handle-message on Temporal `[proposed]`

### Why the loop can't port as it is

Across iterations the loop holds, in the function body:

- the provider, the budgets and counters, and OTel spans;
- an opened transcript with a private head-hash chain (`agent/transcript.ts:109-111`) over messages that carry base64 attachments, hashed with `node:crypto` (`util/canonical-json.ts:1`);
- the turn-status check before each iteration (`turnFailed`, `agent/handle-message.ts:338`);
- `onEvent` into a `DeliveryHandle`, whose stream handles live in process-local adapter maps (`transport/adapters/telegram/adapter.ts:50`, `transport/adapters/web/index.ts:84`).

The body also does I/O outside any step on every invocation: `getProfile` (`agent/handle-message/freeze-turn-inputs.ts:91`), `deliveryRouter.prepare` (`:105`), the live tool catalog (`:118`), `voiceResolver` (`agent/handle-message.ts:202`), `renderTurnView`. Workflow code can do none of it, and the messages can't ride in history under the payload limit.

### The DB is the turn's state

The turn workflow holds ids, verdicts and the iteration counter. Every activity rebuilds what it needs from Postgres, keyed on the [turn](#turn-proposed).

| Activity | Replaces | Returns |
|-|-|-|
| `admitTurn` | `load-conversation`, `last-assistant`, `load-turn-snapshot`, `load-inbound` | `skipped` with a reason, or the turn's id and its rows' ids |
| `transcribeVoice` (conditional) | `transcribe-voice` | The transcripts: bounded text, the one content that rides in history |
| `recordUserMessage` | `create-user-message` | The user row's id |
| `freezeTurn` | `freeze-core-memory-scope`, `freeze-turn-inputs`, `freeze-model-limits`, `load-last-tokens`, `load-system-prompt` | Voice mode, batch-delivery flag |
| `prepareTurnContext` | `auto-recall`, `count-tokens-<n>`, `summarize-prefix-outcome`, `persist-summary`, `open-system-prompt-epoch`, `render-turn-context` | The view's pins: the compaction cutoff, the attachment cutoff and the epoch |
| `llmIteration(n)` | `llm-iter<N>` | `turn_failed`, `final`, `degrade`, or `tools` with the call plan: positions and their `parallelSafe` flags |
| `toolCall(n, p)` | `tool-iter<N>-<P>` | `ok` or `rejected`, without the content |
| `completeIteration(n)` | `emit-tool-results-iter<N>` | — |
| `degradedReply` | `degraded-reply`, `truncation-notice-iter<N>` | — |
| `finishStream`, `persistTurn`, `deliverReply` | `finish-stream`, `persist-new-messages`, `batch-delivery`, `redeliver-unstreamed`, voice delivery | `persisted` with the message id, or `turn_failed` |
| `pauseTurn`, `resumeTurn`, `failTurn` | `onFailure` | — |
| `emit` | `emit-cooldown-cleared`, `emit-conversation-degraded` | — |
| `announceReply` | `send-response` | `announced` or `unannounced`: transport failures are retried within a budget and a refusal is logged and counted; the delivered turn completes either way |

**The user row is the turn's.** `recordUserMessage` inserts the user row and sets `turns.user_message_id` in one transaction, and a retry finds it set and returns it (`agent/turn/record-turn-user-message.ts`), so a retry after the commit writes no second row. Each turn writes its own: a turn of rows a failed turn released writes a new user row ([turn-batching.md → What reads the turn](turn-batching.md#what-reads-the-turn)).

**Frozen inputs and tool results are insert-once rows:**

| Table | Columns | Unique | Written |
|-|-|-|-|
| `turn_inputs` (`agent/store/`) | `id`, `created_at`; `turn_id` FK `turns.id`; `inputs JSONB -- FrozenTurnInputsSchema`: the tool table as text, voice mode, batch-delivery flag, core-memory scope, model limits, last-token count. All NOT NULL. | `turn_id` | `ON CONFLICT DO UPDATE` with a no-op SET, returning the stored row, so a retry freezes nothing new |
| `turn_tool_results` (`agent/store/`) | `id`, `created_at`; `turn_id` FK `turns.id`; `iteration`, `position` integers; `outcome JSONB -- TurnToolResultSchema`: `{ ok: true, content } \| { ok: false, message }`, the object variants of `agent/tool-step-result.ts:12-18`. All NOT NULL. | `(turn_id, iteration, position)` | The same shape; the first result stored for a position stands |

`turn_inputs` stays its own table, 1:1 with the turn: it is immutable, and on `turns` it would be a nullable column whose presence tracks progress beside the status.

The system prompt snapshot, the turn context and the summary are rows already.

**The request is re-rendered per iteration.** `load-turn-transcript` has no counterpart: `llmIteration(n)` loads the turn's transcript view under the pins the workflow passes it, the frozen inputs and iterations `1..n-1`, renders attachments through the process memo, and sends. Synthetic messages a repair adds are stored in the iteration's outcome, so the next rebuild sends them again. Repair budgets, stuck-loop fingerprints and the `streamed` ledger are derived from the iteration rows inside the activity.

**Head-hash chain.** Each iteration row stores the head of the request it sent. `llmIteration(n)` re-hashes the rebuilt prefix against the stored heads, then extends iteration `n-1`'s head over the messages added since. A mismatch is the in-turn violation the loop reports (`agent/loop.ts:1096-1103`): the request rebuilt from rows differs from the one sent. Tool inputs are canonicalized before the request that first carries them, so the JSONB round-trip keeps their bytes.

**Stream handle and delivery.** Each activity that pushes calls `deliveryRouter.prepare` with the turn workflow's id where it passes Inngest's run id today, and receives the same process-local handle. Cogmo is one process, so every activity runs in the worker that owns the adapters. A completed activity never runs again, so nothing re-emits; a retried `llmIteration` re-streams into the same handle as edits. Process death keeps its residual: the handle is lost, and the tail streams into a new message ([crash-recovery.md](crash-recovery.md) → Process death).

**Compaction is one activity.** Inside `prepareTurnContext`, `compactMessages` runs with an in-process runner. Its sub-results are already idempotent rows (`insertOrRecoverSummary`, the snapshot, the turn context), so a retry that finds the turn's summary skips the model call and returns the same pins. A summarization that fails its in-activity attempts degrades to truncation inside the activity, as today. The activity returns no messages, so image payloads never reach history.

**Tool steps and parallel groups.** The workflow walks the call plan in order and runs consecutive `parallelSafe` calls as a `Promise.allSettled` of `toolCall` activities, so `completeIteration` runs only after every sibling settles. Each activity reads its result row first and returns it if present; otherwise it binds the live handler to the frozen table, builds the turn's `Service`, runs the handler with the idempotency key the loop mints today (`agent/loop.ts:626`), and writes the row. `completeIteration` pushes the iteration's `tool_result` events and closes it. Every built-in tool is durable today, so `ToolSpec.durable` is retired: every call is an activity.

**Turn status and late replies.** Batch ownership is the turn's ([turn-batching.md](turn-batching.md)): a row belongs to at most one open turn, so no check compares ranges. The first statement of `llmIteration` reads the turn's status and stops on `failed`; `persistTurn` completes the turn in the transaction that inserts the reply, and reads a failed turn as `turn_failed`. A retried admission finds the turn its execution key recorded, so a trigger has one turn, a re-armed one included ([Cutover](#cutover-proposed)).

**The shared lane.** `handle-message` and `pipeline-stage-runner` declare one exported lane, `{ scope: "conversation-turn", key: conversationId, limit: 1 }`, as they share `conversationTurnConcurrency` today. A stage's bounded wait for its origin turn holds its own run's lane, not the origin conversation's.

**Latency.** An activity costs about 15 ms of orchestration and a local activity under 1 ms ([Measurements](#measurements)): a 15-step turn spends about 225 ms as activities, against about 40 ms on Inngest. The turn's short idempotent reads are local activities, and the activities before the first token are folded into few.

### Turn `[proposed]`

**Unit:** one run of a turn. Id: the turn workflow's id, which is its lane job id and derives from the trigger event's id. A turn of rows a failed turn released is a different turn with its own rows and its own user row ([turn-batching.md → What reads the turn](turn-batching.md#what-reads-the-turn)).

**Storage:** `turns` in `agent/store/`, as [turn-batching.md → Schema](turn-batching.md#schema) defines it; this slice adds the columns and states below.

| Column | Type | Notes |
|-|-|-|
| `id`, `created_at` | UUIDv7, timestamptz | |
| `workflow_id` | text, NOT NULL, unique | The key of every write below |
| `conversation_id` | FK, NOT NULL | |
| `status` | pgEnum `turn_status` | `open`, `paused`, `completed`, `failed` |
| `pause_reason` | pgEnum, nullable | `auth`, `billing`, `provider_unavailable`, `timed_out`. Set exactly in `paused` (CHECK). |
| `failure_kind` | pgEnum, nullable | `bad_request`, `internal`, the four pause reasons, `cancelled`, `terminated`. Set exactly in `failed` (CHECK). |

```mermaid
stateDiagram-v2
  [*] --> open: admitted
  open --> paused: an activity failed with a pausing kind
  paused --> open: the pause's sleep ended
  open --> completed: reply persisted
  open --> failed: terminal kind, or reported by the lane
  paused --> failed: 24 h after the turn started, or reported by the lane
  completed --> [*]
  failed --> [*]
```

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `open` | `admitTurn`. It first looks the row up by `workflow_id` and returns `admitted` if it exists, so a retry doesn't re-run admission. | `INSERT … ON CONFLICT (workflow_id) DO UPDATE` with a no-op SET, returning the row | Row. A skipped admission writes none. |
| `open` | `paused` | `pauseTurn` | `WHERE id = $1 AND status = 'open'` | `pause_reason`. On the turn's first pause, which the workflow's pause count tells it, the activity sends one notice through `notifyConversation`, the path `report-turn-failure` uses. |
| `paused` | `open` | `resumeTurn`, after the workflow's timer | `WHERE id = $1 AND status = 'paused'` | — |
| `open` | `completed` | `persistTurn`, in the transaction that inserts the reply | `WHERE id = $1 AND status = 'open'` | — |
| `open`, `paused` | `failed` | `failTurn`, run by the workflow on a terminal kind or at the pause ceiling; `report-turn-failure`, on the lane's `flow/function.failed`, whose job id is `workflow_id` | `WHERE workflow_id = $1 AND status IN ('open', 'paused')` | `failure_kind`; the turn's `claimed` rows back to `pending`, so the next turn admits them; every `open` or `awaiting_tools` iteration to `failed`. `failTurn` writes and nothing else. |

Illegal: any transition out of `completed` or `failed`.

`report-turn-failure` maps the lane's report: `failed` to the failure's type, or `internal` when it has none or one this build doesn't know; `timed_out`, `cancelled` and `terminated` to themselves; `lane_error` to `internal`. It owns the failure notice and `conversation/errored`, which it sends unconditionally today (`agent/handle-message/report-turn-failure.ts:65`, `:76`), and branches on its transition's result:

| Result | Does |
|-|-|
| `transitioned`, or `stale` with `failed` (`failTurn` got there first) | Marks the refused attachments (`agent/handle-message/report-turn-failure.ts:75`), emits `conversation/errored` and notifies the user |
| `not_found`: the workflow failed before `admitTurn` committed | Emits `conversation/errored` and notifies the user, as today |
| `stale` with `completed` | Logs only: the turn ended, and what failed came after it |

**Errors.** `llmIteration`'s use case returns `Result<IterationVerdict, IterationError>`, and the workflow branches on the kind once the activity is out of attempts:

| Kind | Activity retries it | Class | Effect on the turn |
|-|-|-|-|
| `bad_request`: a deterministic 4xx | No | Terminal | `failed`. `report-turn-failure` notifies the user, and `recover-conversation` sets the cooldown, as today. Fail releases the turn's rows to `pending`, and the next turn admits them, with today's placeholders for refused attachments. |
| `internal`: an untyped failure | Yes | Terminal | As `bad_request` |
| `auth`, `billing` | No | Pausing | `paused` |
| `provider_unavailable` (network, 5xx, 408, 425, 429); `timed_out` (the activity's own timeout) | Yes | Pausing | `paused` |

A paused turn keeps its conversation lane, sleeps on a workflow timer (1 minute, doubling to 1 hour), then resumes and runs the same activity again. The ceiling is 24 hours from the workflow's start: the last sleep is clamped to it and it is checked before each resume, so downtime can't carry a reply past it; then the turn fails with the pause's reason. A pausing kind out of `transcribeVoice`, `prepareTurnContext` or `degradedReply` pauses the turn the same way.

While a turn is paused, later inbounds and same-key pipeline stages queue behind it, so none starts before the pause is recorded, which a cooldown set by a separate function allows. The cost: they get no in-cooldown reply (`agent/handle-message/admit-turn.ts:174-194`), a newer inbound doesn't supersede the paused turn, and nothing lets an operator retry it at once or abandon it. These are [entry criteria](#entry-criteria-for-the-turns-design-review).

### Turn iteration `[proposed]`

**Unit:** one model request and the tool calls it asks for. Id `(turn_id, iteration)`: the turn and the workflow's loop counter, which replays from history. A re-plan can't shift either.

**Storage:** `turn_iterations` in `agent/store/`.

| Column | Type | Notes |
|-|-|-|
| `id`, `created_at` | UUIDv7, timestamptz | |
| `turn_id` | FK `turns.id`, NOT NULL | Unique with `iteration` |
| `iteration` | integer, NOT NULL | From 1 |
| `status` | pgEnum `turn_iteration_status` | `open`, `awaiting_tools`, `completed`, `degraded`, `failed`. The reason for `failed` is the turn's, written in the same transaction. |
| `outcome` | JSONB, nullable -- `TurnIterationOutcomeSchema` | Content blocks, stop reason, usage, the `emitted` ledger, the request head, reported transformations, the repair consumed and its synthetic messages. Set exactly in `awaiting_tools` and `completed`; `degraded` holds the `emitted` ledger alone (CHECK). |
| `degrade_reason` | pgEnum, nullable | The loop's `DegradeSubtype` values (`agent/repair.ts:85`). Set exactly in `degraded` (CHECK). |

```mermaid
stateDiagram-v2
  [*] --> open: llmIteration starts
  open --> awaiting_tools: outcome stored, tool calls owed
  open --> completed: outcome stored, none owed
  open --> degraded: a degrade outcome (stream error, refusal, stuck_loop, empty_end_turn)
  awaiting_tools --> completed: every call has a result
  open --> failed: the turn failed
  awaiting_tools --> failed: the turn failed
  completed --> [*]
  degraded --> [*]
  failed --> [*]
```

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `open` | `llmIteration` | `INSERT … ON CONFLICT (turn_id, iteration) DO UPDATE` with a no-op SET, returning the row; the turn is `open` and iteration `n-1` is `completed`, in the same transaction | Row |
| `open` | `awaiting_tools` / `completed` | `llmIteration` | `WHERE id = $1 AND status = 'open'`, after the stream drains. The target is `awaiting_tools` when the outcome carries tool calls. | `outcome` |
| `open` | `degraded` | `llmIteration` | `WHERE id = $1 AND status = 'open'`, when the iteration returns a degrade outcome | `degrade_reason`, the `emitted` ledger |
| `awaiting_tools` | `completed` | `completeIteration` | `WHERE id = $1 AND status = 'awaiting_tools'`. In the same transaction, each call the workflow reports as failed gets an `is_error` result row, and every position has one. | Missing result rows |
| `open`, `awaiting_tools` | `failed` | The turn's `failed` transition | `WHERE turn_id = $1 AND status IN ('open', 'awaiting_tools')` | — |

Illegal: any transition out of `completed`, `degraded` or `failed`, and opening iteration `n` before `n-1` is `completed`. An iteration stays `open` while its turn is paused. Each transition, the turn's included, is a store method returning `{ kind: "transitioned" } | { kind: "stale"; status } | { kind: "not_found" }`, and each activity is one use-case file.

`llmIteration` re-entered finds its row and branches on it:

| Row | Re-entry |
|-|-|
| `open` | Reads the turn's status again and re-sends |
| `awaiting_tools`, `completed` | Returns the stored outcome without a provider call |
| `degraded` | Returns the stored verdict |
| `failed` | Fails non-retryably with the turn's `failure_kind` |

### Turn failure modes

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| `admitTurn` retried after its commit | One `turns` row | Keyed on the workflow id. |
| `transcribeVoice` retried | No row involved | One more STT call per voice inbound. Its result is recorded apart from the user-row insert, so a retry of the insert doesn't re-bill it. |
| `recordUserMessage` retried after its commit | One user row | The turn's `user_message_id` is set; the retry returns it. |
| Inside `llmIteration`, before the outcome commits | Iteration `open` | The retry re-sends: one more billed request, re-streamed into the same handle while the process lives. |
| After the outcome commits, before Temporal records the activity | `awaiting_tools` / `completed` | The retry returns the stored outcome. No provider call, where Inngest re-bills. |
| Between a tool's side effect and its result row | `awaiting_tools`, no row for the position | A handler failure isn't retried: the workflow reports the position failed, and the model sees `is_error`. A timeout (the worker died) retries once with the same idempotency key, so keyed tools recover their row; the per-tool residuals in [crash-recovery.md](crash-recovery.md) → The crash window each durable tool still carries are unchanged. |
| An activity times out while its handler or stream is still running | As the retry leaves it | A timeout doesn't stop the work. Cancellation aborts the provider stream and the tool handler. Residual: a handler that ignores cancellation runs beside its retry, so an irreversible effect needs a downstream idempotency key. |
| Between the result rows and `completeIteration` | `awaiting_tools` | The transition is guarded. A retry after a partial push can show a `tool_result` card twice, as today. |
| `llmIteration` out of attempts, or failing non-retryably, with a pausing kind | Turn `paused`, iteration `open` | The lane is held, the user has one notice, and the same iteration runs again after the sleep. |
| The same with a terminal kind, or past the pause ceiling | Turn `failed` with its kind, its open iterations `failed` | `failTurn` writes both in one transaction, then the workflow fails with the kind. |
| `pauseTurn` retried after its commit | `paused` | The transition is stale. Residual: the activity can't tell whether the notice went out and sends it again. |
| The process dies while the turn is `paused` | `paused` | The timer is the server's; the turn resumes when a worker is back. |
| The worker stays down mid-iteration | `open`, then `paused` | The activity's schedule-to-close timeout is `timed_out`, a pausing kind, and the ceiling is measured from the turn's start, so it bounds how late a reply can be. |
| The turn workflow is cancelled, terminated or times out | `failed` | `report-turn-failure` finds the turn by the report's job id and closes it and its iterations. If the lane was terminated too, nothing reports: the reconciler fails the turn `abandoned` once Temporal shows the workflow closed. |
| The workflow fails after its turn is `completed`: `deliverReply` out of attempts | `completed` | `report-turn-failure` logs and sends no error notice and no cooldown. Residual: a reply persisted but not delivered; the next turn's transcript holds it. An `unannounced` reply fails nothing: a refused one arms no idle timer, an unconfirmed one may have armed one. |
| A new turn of rows an earlier turn failed and released | A new `turns` row, its own user row, new iterations from 1 | The earlier turn's iterations aren't read. The tool-retry token (the batch's first inbound, the iteration and position, the request digest; `agent/loop.ts:626`) names a retry, not an effect, and nothing dedups across memberships. Residual, as in [turn-batching.md → Failure modes](turn-batching.md#failure-modes): a keyed tool effect of the failed turn repeats unless the call lands at the same coordinates with the same arguments. |
| Two turns of one conversation at once | One turn | The lane excludes it. If it happens anyway, admission's conversation write and `uq_turns_open` leave one turn open, and the other wake defers its rows to it ([turn-batching.md → Admission](turn-batching.md#admission)). |
| The process dies after the final outcome commits, before `finishStream` | Iteration `completed`, the reply's tail not streamed | Residual: the recovered outcome isn't re-streamed, and `deliverReply`'s fallback reaches only batch targets and sessions whose stream failed at finish (`agent/handle-message/run-turn-loop.ts:153`). An [entry criterion](#entry-criteria-for-the-turns-design-review). |
| Workflow-task failure or replay | Unchanged | The workflow does no I/O and holds no content: replay re-derives the loop position, the pause count and the workflow's start time from history. |
| A deploy mid-turn | Whatever the rows hold | The new build's activities read rows the old build wrote, so the row schemas are the contract: a field added to `outcome` or `inputs` is optional ([Versioning](#versioning)). |
| Two attempts of one iteration at once | One outcome | The first conditional UPDATE wins; the loser gets `stale` and returns the stored outcome. Residual: both streamed into one handle. |

**Cost bounds.**

| Scope | Provider calls, at most |
|-|-|
| `transcribeVoice`, per attempt | One STT call per voice inbound |
| One `llmIteration` run | 3 attempts × 2: the stream and its one in-attempt `stream_replay` repair (`agent/loop.ts:933`) |
| `prepareTurnContext`, per attempt | One recall, the token counts, and one summarization unless the summary row exists |
| `degradedReply`, per attempt | One synthesis |
| One turn, unpaused | The iteration cap × 6, plus the other three rows × 3 |
| One paused turn | One more run of the paused activity per resume: at most 30 in 24 hours under the doubling sleep |

A failed turn isn't retried. A sweeper deletes the `turn_iterations`, `turn_tool_results` and `turn_inputs` rows of every turn whose status is terminal, or whose workflow Temporal reports closed or no longer knows, once the row is older than the namespace's retention. The `turns` row is kept: it is the only record of a batch's membership once its rows are released.

**Existing data.** The tables slice 6 adds start empty, and a turn runs on one engine from start to end. Retiring `durable` from the frozen tool table changes the configuration digest and opens one `configuration` epoch per conversation at its next turn ([crash-recovery.md](crash-recovery.md) → Tool durability policy).

### Entry criteria for the turn's design review

This section is where that review starts. It must settle:

- **Effects outside the fence:** which handlers honour cancellation, and a downstream idempotency key for each irreversible effect that doesn't have one.
- **Final-reply delivery** recoverable by session and reply id, so a reply whose stream died is delivered once.
- **Which activities are local.** A local activity can rerun before its completion marker is durable, so only short idempotent reads qualify.
- **What a paused turn blocks.** Whether the in-cooldown reply moves ahead of the lane, whether a newer inbound supersedes a paused turn, and an operator's retry-now and abandon.
- **Cooldown ordering on exit.** If `report-turn-failure` plus `recover-conversation` survives, the next queued turn can be admitted before the cooldown commits, the pause ceiling included, and persistence clears the cooldown by conversation id alone (`agent/handle-message/persist-turn.ts:150`), so a probe can erase a newer one. The cooldown is armed before the lane releases, and a turn clears only the cooldown it probed.
- **The pause clock:** wall-clock age, as here, or cumulative paused time.
- **The exact shape of the three turn tables** (`turn_iterations`, `turn_tool_results`, `turn_inputs`) and of the columns slice 6 adds to `turns`. The owner has approved the changes themselves.
- **Per-process state in tool handlers** beyond the file-freshness map ([crash-recovery.md](crash-recovery.md) → Durable LLM iterations), which hasn't been audited.

## Inngest-specific contracts `[proposed]`

What [crash-recovery.md](crash-recovery.md) specifies for Inngest and no section above replaces:

| Contract | On Temporal |
|-|-|
| The durability map's bare-body rows, which run on every invocation | Each read moves into the activity that uses it. |
| `step-not-found` when a deploy adds a step to a run that planned a parallel group | Gone: nothing looks a step up by name. |
| State serialization: binary fields in `ContentBlock` must be strings before a step returns them | Content reaches Postgres, not history, so the JSONB rules apply instead. |

## Testing `[proposed]`

| Tier | Today | On Temporal |
|-|-|-|
| Unit, use cases | Fake `Durable` (`src/test/fake-durable.ts`) | An activity's use case is a plain function over fake deps. No orchestration fake. |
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
| 2 | Class-A leaves, each in its own PR with the functions that share its trigger: the crons, tickers, reapers and sweepers; `idle-timer`; the boundary waiter and janitor with `boundary-prompt-edit`, Telegram's boundary function rebuilt over the transport's channel action port (`design/transport/adapters.md` → Channel actions, which lands with the boundary slice); the coding leaf functions; the model-catalog refresh; then `scheduled-task-fire`, after the tickers. Telegram's other per-channel functions (deploy outcome, coding failure notice, pipeline gate, coding progress) each move as an action of that port, with the slice that moves their trigger. Last, before slice 3 and in a PR of its own: the cutover runner (`orchestration_cutovers` and the re-arm) with the idle re-arm, and the operator's cutover steps (backup, stop order, restore) in [deploy.md](../deploy.md). `direct-inbound` (`transport/adapters/direct.ts:113`) waits for slice 7: external clients post `adapter/direct/inbound` to Inngest's event API (`scripts/console.ts:32`, [deploy.md](../deploy.md) → Securing internal services), and only cogmo reaches Temporal's frontend. |
| 3 | The debounce router, with the inbound re-arm. The sub-second debounce state machine and its events are deleted. Tests that post `inbound/arrived` straight to Inngest's event API (`smoke.e2e`, and the `learning-loop`, `pipeline`, `pipeline.mcp`, `prompt-caching` and `skill-authoring` integration files) move to the publisher. |
| 4 | The Observer; `recover-conversation`, its cooldown write keyed on the event's id so an activity retried after its commit doesn't advance it twice; the skills cron fire; the pipeline gate resolver and gate waiter, which share `pipeline/gate.pending`, with Telegram's gate prompt as a channel action and the gate re-arm. `learning-loop.integration.test.ts`'s direct `conversation/idle` post and `pipeline-run.integration.test.ts`'s `pipeline/gate.resolved` sends move to the publisher. |
| 5 | The coding orchestrators, with Telegram's coding progress on their `coding/task/start` trigger as a channel action: class-B rebuilds, cleanup as activities. Their reconciler on `inngest/function.failed` gives way to the lane's report, which gains `childRunId` and reaches its consumer through `where`; their events are owed ([owed-events.md → Rollout](owed-events.md#rollout) slice 6), and the re-arm covers their tasks. Design and PR order: [coding-delegation.md → Orchestration on Temporal](coding-delegation.md#orchestration-on-temporal-confirmed). |
| 6 | `handle-message` and `pipeline-stage-runner` together, after the turn's design review, with the stage re-arm. `handle-message`'s reconciler gives way to the lane's report. `pipeline-run.integration.test.ts`'s `response/ready` resend becomes the origin-turn state the stage's poll reads. |
| 7 | First the Direct ingress ([transport/direct-ingress.md](transport/direct-ingress.md)): an authenticated cogmo HTTP route that accepts a message in the request under the client's idempotency key, and a reply feed that replaces `adapter/direct/outbound` (`transport/adapters/direct.ts:127-150`); `scripts/console.ts` and the integration and e2e tiers move to them, then `direct-inbound` and `adapter/direct/inbound` are deleted. Then Inngest leaves the code: `src/inngest/`, `@inngest/test` and its test containers. `.agents/rules/inngest.md` is deleted with its `CLAUDE.md` import, and every reference to it rewritten: state-machines.md (its re-entry-guard and idempotency-key bullets), store-pattern.md (the keyed-insert shape), testing.md, the Inngest and `Durable` sections of AGENTS.md, section 4 of the reviewer's checklist; and crash-recovery.md, scheduling.md and architecture.md → Orchestration Coupling. [deploy.md](../deploy.md), [infrastructure.md](infrastructure.md), the Orchestration row of [decisions.md](decisions.md), AGENTS.md → Stack and `.agents/rules/temporal.md` → On the train are rewritten for Temporal alone. The server and Redis leave the deployment once the cutover is `confirmed`. |

### Cutover `[proposed]`

**Unit:** the deployment's one move from the last Inngest release to the major, recorded in one `orchestration_cutovers` row in `agent/store/`, added with the re-arm runner before slice 3 ([Migration plan](#migration-plan-proposed)): `id`, `created_at`, `kind` (pgEnum `cutover_kind`: `inngest_to_temporal`, unique) and `status` (pgEnum `cutover_status`: `rearming`, `done`), all NOT NULL. `old`, `stopped` and `confirmed` are operator states nothing records.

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
| `stopped` | `rearming` | The major's boot: the Daytona guard, migrations, then the row | The guard, under the bootstrap lock ahead of migrations: no non-terminal `coding_tasks` row with a `git-remote` assignment, else the boot refuses to start ([sandbox.md](sandbox.md#operator-upgrade-confirmed) → Operator upgrade). The row: `INSERT … ON CONFLICT (kind) DO UPDATE` with a no-op SET, returning it | The row |
| `rearming` | `rearming` | A boot after one that died mid-re-arm | The row read in `rearming` | The re-arm again, idempotent on its fixed ids |
| `rearming` | `done` | The boot, once the re-arm returns | `WHERE id = $1 AND status = 'rearming'` | `status = 'done'` |
| `done` | `confirmed` | The operator: turns answered, crons ticking, no stalled workflow task | — | Inngest and Redis leave the deployment |
| `stopped` | `old` | The operator starts Inngest and Redis with their kept data, then the previous release, after the Daytona guard refused the boot | Nothing was written | — |
| `stopped`, `rearming` | `old` | Restore: both backups, the previous release, Inngest and Redis with their data | The major has admitted nothing. From `done` on, the way out is forward. | Temporal's two databases dropped and set up again per [Deployment](#deployment-confirmed), namespace included, so a later attempt starts empty |

The skills repo is restored with the database because the major's boot commits its toolchain to the repo's `main`, and records that in Postgres, before the cutover row is read (`boot/locked-bootstrap.ts`).

**Boot.** Under the bootstrap lock (`db/bootstrap-lock.ts`, a session advisory lock that serializes its holders and is released if the holder's connection dies), migrations (`boot/locked-bootstrap.ts`); later, under it again in `bootstrapRuntime`, the row read, the re-arm through the dispatcher on the Temporal client alone, and the move to `done`. A concurrent boot waits on the lock, then reads `done` and re-arms nothing. A fresh install inserts the row, finds no stop and re-arms nothing. The second runs before the owed-event relay starts and before `startTransport` starts the adapters (`agent/cutover/run-cutover.ts`, called from `boot/runtime.ts`); `serve` starts the web UI and connector servers (`startWebUi`, `startConnectors`) after `bootstrap()` returns, and the Schedules' reconcile and the worker after `done`. Nothing is admitted before `done`, so the re-arm races no new work unless the lock's connection is lost mid-run ([failure modes](#cutover-residuals)). Each re-armed item carries a fixed id, its normal path's except where the table says otherwise, so a re-arm run twice lands once. Bounds count from the stop, whose proxy is the newest `inbound_messages` or `messages` `created_at` before the cutover row: nothing writes either while cogmo is down. A re-armed inbound or reply must also fall within 24 hours before the cutover row's `created_at`, so a quiet spell before the stop re-arms nothing stale, and a stop-to-boot gap over 24 hours re-arms no inbound or idle timer. The bounds are exclusive: a row exactly at one, such as a reply exactly an idle timeout before the stop or exactly 24 hours before the cutover row, is not re-armed. A re-armed window's timer starts when the worker first runs it, so a re-armed idle timer fires a full idle timeout after the worker starts. A re-arm reads rows from before the cutover row's `created_at` only. Each bound is a millisecond-precision value compared with the stored timestamp. The cutover is the released major's: a train build run on a real database moves the row to `done` with only the re-arm steps it has, and a later build re-arms nothing.

| Pending in Inngest | Truth in Postgres, and the bound | Re-arm, and its id |
|-|-|-|
| A debounce window; a queued or running turn | Waiting inbound rows ([turn-batching.md → Admission](turn-batching.md#admission)), cooldown or not (the router admits arrivals during a cooldown and admission applies it, `agent/turn/admit-wake.ts`), each conversation's newest received within an hour of the stop. The hour and the 24-hour cap are a loss policy, not a bound on what Inngest held: `DEBOUNCE_MAXWAIT_SECONDS` is configurable and `0` sets no ceiling. | `inbound/arrived` for the newest, `inbound-arrived-<inboundMessageId>`. A scheduled fire's inbound is announced under the same id ([scheduling.md → Admission](scheduling.md#admission)). Query `TurnStore.listNewestWaitingInbound` (`agent/cutover/rearm-inbound.ts`), after the idle re-arm, so a re-armed inbound above a re-armed reply cancels its timer. |
| An idle timer | Conversations whose newest reply is younger than the idle timeout (60 minutes by default) at the stop. The bound is a cutoff, not proof a timer fired: an older reply's timer has normally fired, and the cutoff keeps [observation.md](observation.md) → Dormant conversations' no-sweep policy. | `response/ready` for that reply, `response-ready-<messageId>`, the id slice 2 gives the turn's `response/ready` (`announceReply`). Query `AgentStore.listConversationsAnsweredSince`, with the cutover runner. |
| A gate waiter | Every run in `waiting_gate` created before the cutover row, the gate in its pinned definition | The waiter, with the gate's full timeout and reminder count from the cutover, started through `dispatcher.startRun` as `pipeline-gate-waiter:<gateKey>` with the stage runner's event, `pipeline-gate-pending-<gateKey>`: emitting it would post the gate's keyboard again. A run whose stage is no gate of its definition is logged and skipped. Query `PipelineRunStore.listRunsParkedAtGate` (`agent/cutover/rearm-gate-waiters.ts`). |
| A plan approval's hand-off | Tasks in `awaiting_approval` with `plan_approved_at` set: the stamp committed (`approvePlanIfPending`, `agent/coding/store/index.ts:1013`), the emit lost or pending. And unstamped `awaiting_approval` tasks whose `trigger_source` is `evolution` or `signal_pipeline`: no interactive gate (`resolveGate`, `agent/coding/plan-gate-stage.ts:102-116`), so their run, abandoned between `set-status-plan-ready` and the clear, owed the clear. | For the second, `approvePlanIfPending` first, as the run would. Then `coding/task/plan-approved`, `plan-approved-<taskId>` (`agent/coding/plan-gate-stage.ts:158`), as `planGateEmission` owes it (`agent/coding/plan-gate.ts:29`). Query `CodingStore.listTasksForCutover` (`agent/cutover/rearm-coding-tasks.ts`), with slice 5's execute PR. |
| A coding orchestrator's trigger | Tasks in `queued`, `pending_verify` or `pending_fix`: no run holds them, the trigger lost or pending, and for the last two the predecessor's post-hand-off cleanup maybe not run. | The predecessor's cleanup (the task's containers by label, and the askpass dir for `pending_fix`), then the trigger at the row's `presubmit_fix_passes`: `task-start-<taskId>`, `cli-done-<taskId>[-f<n>]`, `presubmit-refused-<taskId>-f<n>`; the claim drops one already taken ([coding-delegation.md → Cutover re-arm](coding-delegation.md#cutover-re-arm)). Each row lands with the slice 5 PR that moves its consumer. |
| A plan keyboard | Unstamped `awaiting_approval` tasks with source `user`: the keyboard may never have rendered, and the run may have died before a profile auto-approval | `dispatcher.startRun` of `coding-progress` as `coding-progress:task-start-<taskId>`: the worker runs it once the channels are up, and its renderer posts the keyboard from the row; no approval is inferred ([coding-delegation.md → Cutover re-arm](coding-delegation.md#cutover-re-arm)), with slice 5's plan PR |
| A running coding orchestrator | Tasks in `planning`, `executing`, `verifying` or `pushed` | For `pushed`, the PR attached first if one opened (`attachTaskPr`, whose guard allows `pushed`), so a re-run retries it; then `failTaskIfNonTerminal` with `cutover_abandoned`, a failure reason slice 5 adds, recording `coding/task/failed`, `task-failed-<taskId>`, owed in the same transaction for the relay to send after `done`. Each status lands with the slice 5 PR that moves its function. |
| A stage run or its `pipeline/stage.due` | Runs in `running` | `pipeline/stage.due`, `pipeline-stage-due-<runId>-<stageId>-<iteration>` (`inngest/events.ts:909`), or the run failed `stage_error`: slice 6's review picks by whether a stage can run twice safely. |
| A boundary waiter; a skill run | `boundary_pending.expires_at`; `skill_runs`' recovery point | Nothing: `boundary-janitor` (`transport/boundary/janitor.ts:48`) and `skill-runs-sweeper` (`skills/runs-sweeper.ts:42`) |
| Retries, `onFailure`, `conversation/errored` | The rows above | Covered above. A lost `conversation/errored` sets no cooldown. |

**Cost.** One pass: a query per row above, over conversations active in the hour before the stop, parked gates and unfinished tasks and runs, and one dispatcher call per item. No model call.

#### Cutover residuals

| In flight at the stop | Lost |
|-|-|
| A reply persisted and not yet delivered (`agent/handle-message/persist-turn.ts`, then `deliver-reply.ts`) | Its delivery; the transcript holds it |
| A gate's `pipeline/gate.pending` before its keyboard was posted | The keyboard; the re-armed waiter's reminders and timeout apply |
| A tap's `pipeline/gate.resolved` | The tap: the user taps again, or the timeout applies |
| A resolved boundary's keyboard edit (`conversation/boundary/resolved`) | The edit: the prompt keeps its keyboard |
| A parked gate's elapsed wait | Its deadline restarts at the cutover and its reminders repeat, which is accepted |
| A scheduled-task or skill cron fire its ticker had advanced | The fire: the last Inngest release's tickers send it in a step after the advance commits; the major's owe it with the advance ([owed-events.md](owed-events.md)) |
| Cron ticks during the stop | Late, not lost: the first Schedule tick finds the due rows |
| A coding failure notice, skill auto-registration or other coding leaf event | Not repeated. Nothing sweeps run branches in the major: the operator deletes them after the cutover ([sandbox.md](sandbox.md#operator-upgrade-confirmed) → Operator upgrade). |
| An Observer run | Its turns wait for the conversation's next fire |
| A coding task failed `cutover_abandoned` | Its run's work: the worktree and branch stay on the host, and for a `pushed` task whose PR lookup failed, any PR it opened stays untracked |
| Inbounds whose newest is older than the hour before the stop, or than 24 hours before the cutover | Answered at the conversation's next arrival |
| An idle timer neither armed nor re-armed: its reply outside the age cutoff, or its announcement delayed or unconfirmed | One Observer fire, until the conversation's next reply |
| An idle timer that had fired before the stop, its reply inside the bounds | Nothing; the re-armed timer fires again and costs one Observer run that finds nothing new |
| An unstamped `user` task whose keyboard rendered | Nothing; the re-arm posts a second keyboard, and either tap approves once |
| An unstamped `user` task whose channel isn't running when the re-armed `coding-progress` runs | Its keyboard: the task waits in `awaiting_approval` until the user asks again or the operator cancels it |

| Failure | State left | Why it is safe, or the residual |
|-|-|-|
| The major dies mid-re-arm | `rearming` | The next boot re-arms again onto the same ids: an idle window drops an `arrive` no newer than its newest and the router's open window restarts on it, a fired router window runs once more for one extra wake ([transport/debounce.md](transport/debounce.md) → Failure modes), a waiter or run starts with `REJECT_DUPLICATE`, a task fails conditionally. |
| The bootstrap lock's connection dies mid-re-arm | `rearming`, then `done` | Postgres releases the session lock, so another boot takes it, re-arms the same ids and moves the row to `done`. This boot's move to `done` finds the row moved (`completed_elsewhere`) and fails the boot, as does its unlock on the dead connection. Nothing is admitted twice: an open idle window drops an arrival whose order equals its newest, and the router's restarts on it; an arrival after a window fired starts a new window, which fires once more: the router's extra wake admits only rows still pending, and the idle timer's fire-time check decides, its `conversation/idle` carrying the first fire's id. |
| An Inngest turn streamed but hadn't persisted its reply | Rows `pending` (the backfill releases a batch whose reply never committed) | The re-armed turn answers again; the user sees the partial stream, then a full reply. |
| An edge committed a row and died before its emit | Row, no event | The inbound re-arm finds it within the hour; the janitor finds boundary rows. |
| The major starts while the old process still runs | Two processes | Not detectable by the major. The residual of two `cogmo serve` processes today: each boot reaps the other's sandbox containers ([sandbox.md](sandbox.md#data-model-confirmed) → Data Model), and both poll Telegram, drawing 409s. |
| Inngest stops before the old process | The old process admitting with its emits failing | Inbounds committed meanwhile have no event; the inbound re-arm finds them within the hour. |
| An external client posts to Inngest's event API once `stopped` | Lost | Clients move to slice 7's ingress before the cutover. |
| The boot refuses a non-terminal `git-remote` task | `stopped` | Nothing was written, so the previous release starts again on the same data with no restore; the operator finishes or cancels the task there. |
| The major's boot fails before `done` | `stopped` or `rearming` | Fix forward, or restore. |
| A boot fails after `done` | `done` | Fix forward only: the major may have admitted work a restore would lose. |
| A one-shot command publishes before the major's first `serve` (through `withPublisher`, the CLI's publisher, which connects to Temporal only for events a Temporal function concerns) | A workflow started ahead of the cutover row | Harmless: no worker polls the task queue until `serve` starts it after `done`, so the workflow waits; its id is the one the command minted for the intent, and the re-arm starts nothing of its kind. A restore drops it with Temporal's databases. |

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
- **Tracing.** Whether `@temporalio/interceptors-opentelemetry-v2` gives one trace per turn across activities.
- **A second worker.** Stream handles and the coding worktrees pin activities to one process. More than one worker needs a task queue per process.
- **The scheduling ticker** could become one Temporal Schedule per task. Not planned.

Residuals are stated in the failure-mode table of the unit they belong to.
