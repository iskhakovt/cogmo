# Orchestration on Temporal

Every turn, event-driven function and cron runs on a self-hosted Temporal server, through a flow layer cogmo owns. This doc covers the engine choice, the flow layer, the step model, testing, deployment, and the [Cutover](#cutover-confirmed) an operator goes through when upgrading from the last 2.x release, which ran on Inngest. Paths are relative to `apps/server/`.

## Engine choice `[confirmed]`

<a id="decision"></a>
<a id="why-move-confirmed"></a>

Temporal, MIT with nothing gated: signals, queries, `signalWithStart`, Schedules, child workflows, continue-as-new, `patched()` and a history replayer. Workflow code replays deterministically, which the sandbox and the replayer enforce, and all I/O sits in activities that run once per attempt. Inngest, which it replaced, re-runs the whole function body at every step boundary, so most of cogmo's rules for it only guarded replays; self-hosting it is second-class, and its flow control can't be owned or tested ([decisions.md](decisions.md) → Eliminated Options).

| Engine | Why not |
|-|-|
| Hatchet | Its durable tasks may only sleep, wait for events or spawn children, so every LLM and tool call becomes a child task with a queue hop. No debounce, no event-based cancel |
| DBOS | No event-triggered functions. Conductor, its recovery and dashboard layer, needs a paid key in production |
| Restate | BSL licence, no built-in cron |
| Absurd | A SQL file and a thin SDK: no concurrency, debounce or throttle |

**What it costs:**

- no event bus, debounce or per-key limit, so cogmo maintains the flow layer;
- a runtime dependency with a native bridge, `@temporalio/worker`, which grows the image by about 80 MB;
- Node 26, which the SDK's CI runs but its supported list (20, 22, 24) doesn't yet name ([sdk-typescript#2750](https://github.com/temporalio/sdk-typescript/issues/2750)). 1.26 is the floor, since it gives native `Temporal` deterministic workflow time. Each SDK bump re-runs the flow tests on cogmo's Node before it merges;
- latency per step and per hop, below.

### Measurements

A spike on one host with zero-length work (Temporal 1.32.2, Node 26):

| Path | p50 |
|-|-|
| Activity | 15 ms (p95 32) |
| Local activity | 0.8 ms (p95 1.0) |
| Emit → the function's first step, through a lane | 64–99 ms |
| Next queued job on the same key | 125–200 ms |
| Debounce, beyond its period | 800 ms |

A child start, a child's completion reaching its parent and a signal-driven workflow task each wait about 50 ms, whatever the worker's poller settings; the last three rows are made of those hops.

## Where state lives `[confirmed]`

The flow layer's units (lane, debounce window, fan-out) hold their state in Temporal workflow history, not in a Postgres row. [state-machines.md](../.agents/rules/state-machines.md) maps to them as follows:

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

A function declares its flow control: one line gives a single writer per key, queued runs that hold no worker slot, and queues that span functions. The flow layer (`src/temporal/flow/`) builds that from Temporal primitives, so cogmo owns its semantics, can query its state and can test it.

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
  // entity:     { key(data) }
  // cron:       { schedule: "* * * * *", paused }
});
```

| Config | Compiles to |
|-|-|
| `trigger` | A dispatcher route: an emitted event starts or signals each function it triggers |
| `where` | A predicate over the trigger's data that the dispatcher evaluates before it starts or enqueues the run; a `false` starts nothing. A consumer of `flow/function.failed` names the functions it concerns, so no other function's trigger or failure details reach its history ([coding-delegation.md](coding-delegation.md#the-lanes-report)). |
| `concurrency` | A [lane](#lane) workflow per key, id `lane:<scope>:<value>`. The scope is the function id unless functions share a lane by naming one scope (`conversation-turn`); functions sharing a lane declare the same limit, checked at boot. A limit with no key is one lane for the function. |
| `debounce` | A [debounce window](#debounce-window) workflow per key |
| `idempotency` | The run's workflow id is `<functionId>:<key>`, started with `REJECT_DUPLICATE`. The key function receives the event, so it can include the event's name. |
| `cancelOn` with `idempotency`: a one-shot waiter | `cancelOn.key`, a function over the cancelling event's data, names the value the idempotency key does. The dispatcher cancels the run id when the event arrives; the run never restarts (`pipeline-gate-waiter`, `boundary-waiter`). |
| `cancelOn` with `debounce`: a restartable timer | The event sends the function's window a `cancel` signal. `idle-timer` is `debounce: { key: conversationId, order: messageId, periodMs: idleTimeoutMs }` on `response/ready`, cancelled by `inbound/arrived`. |
| none of these | The run's workflow id is `<functionId>:<event id>`, started with `REJECT_DUPLICATE` |
| `entity: { key(data) }` | One [entity workflow](#entity-workflow) per key, id `<functionId>:<key>`, which outlives its trigger and which every event wakes. Refused with `concurrency`, `debounce`, `idempotency`, `cancelOn` or `cron`. |
| `cron` alone | A Temporal Schedule `cron:<functionId>` that starts the function's workflow directly with overlap policy `SKIP`; the server suffixes the started run's workflow id with the scheduled time. The run's trigger id, which its emits derive from, is `cron:<functionId>:<scheduled time, ISO 8601 with milliseconds>`, read from the `TemporalScheduledStartTime` search attribute. `SKIP` is the single flight, so a cron function needs no lane. |
| `cron` with a `trigger` | Both paths enqueue into the function's one unkeyed lane; a tick due while the previous tick workflow is still handing its event over is skipped (`SKIP`). The Schedule starts `cronTickWorkflow`, which hands the lane a `flow/cron.tick` event whose id is the tick's trigger id. The tick's job id is `<functionId>:#cron:<scheduled time>`, a namespace no trigger key reaches, since a key starting with `#` is hashed; the declared trigger's job is named by the function's idempotency key, or else the event's id. The model-catalog refresh is the one user (`agent/model-catalog/refresh-function.ts`). |

`defineFunction` rejects, at boot, `cancelOn` in any other combination: alone, or with `concurrency`. A cancel can't reach a job queued in a lane, and a restart by workflow id lets a stale trigger destroy a newer run. `idle-timer`, which needs a cancel, is therefore a window.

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
| `running` | `failed` | Anything else: the child failed, timed out, was cancelled or terminated, or the lane's own code threw. The slot is released on every outcome. | `reportFailure` activity: emits `flow/function.failed`, id `failed:<jobId>`, carrying `{ functionId, jobId, event, reason, failure }`. The report also carries `childRunId`, the child's first execution's run id, an optional field in `flowSchemas` absent when the child never started, and its id becomes `failed:<jobId>@<childRunId>` when there is one, so a consumer matches the exact execution and a later execution of the job id reports under its own id ([coding-delegation.md → The lane's report](coding-delegation.md#the-lanes-report)). `reason` is `failed`, `timed_out`, `cancelled`, `terminated` or `lane_error`; `failure` is the child's `ApplicationFailure` type and details, or null. |
| `open` | `closing` | Nothing running, queue empty, every signal handler finished | Completion command |
| `closing` | `open` | A signal reached the server first: it refuses the completion, and the next workflow task sees the job | — |
| `closing` | completed | The server accepted the completion. The next enqueue starts a new run. | — |
| `open` | `open`, new run | 200 jobs started, 2,000 signals received (under the server's cap of 10,000 per run), or the server suggests it (at 4 MB or 4,096 events); nothing running; the continue-as-new input serializes to at most 1.5 MB, under the 2 MB payload limit | Continue-as-new, the queue and the caps in its arguments |

Illegal: two open runs for one key and a job running twice. The server's workflow-id uniqueness excludes both.

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| The process dies with a job running | `open`, the job `running` | The job's activity times out; once a worker is back it is retried, or fails to its workflow when no attempt is left. The lane holds its slot, and later jobs wait in order. |
| Inside `reportFailure`, before Temporal records it | `running` | The activity retries. The event id (`failed:<jobId>@<childRunId>`, or `failed:<jobId>` for a child that never started) makes consumers see one failure. |
| `reportFailure` out of its attempts (10) | `failed`, unreported | The lane logs at error and moves on. Residual: the failure event is lost; the domain's sweepers and reconcilers are the backstop. |
| Workflow-task failure: a bug or a non-determinism error | `open`, stalled | The server retries the task indefinitely, and every job on the key waits. The `workflows:stalled` liveness entry warns after about a minute ([liveness.md](liveness.md#stalled-workflows-confirmed)); a deploy fixes it. |
| A deploy with the lane open | `open` | [Versioning](#versioning) |
| Two producers enqueue at once | Both `queued` | The server orders the signals. Order is arrival at the server. |
| The same event delivered twice | One job | Dropped while queued or running, `duplicate` after it closed. |
| A backlog, or a storm of signals, while a long job runs | `open`, queue and history growing | The lane continues as new only while its input serializes to at most 1.5 MB, since an oversized input fails the workflow task (`PAYLOADS_TOO_LARGE`); otherwise it keeps draining in its current history and continues once the queue fits. `laneAlarm` (an error log and the `cogmo.flow.lane_alarms` counter) fires at the backlog threshold and when a continue-as-new is skipped; an alarm out of attempts is logged and the lane carries on. |
| 10,000 signals in one run | `open`, enqueues refused | Residual: the server refuses enqueues until the lane continues as new; `emit` retries through it, an edge's direct emit doesn't ([Event fan-out](#event-fan-out)). |
| The history limit (50 MB or 51,200 events) | Terminated | Residual: the queue is lost, as when an operator terminates the lane. |
| An enqueue races the lane's completion or its continue-as-new | `open`, or a new run | The server fails the workflow task with `UNHANDLED_COMMAND` while a signal is buffered and hands the signal to a new task. The buffered-signal test in [Testing](#testing-confirmed) pins it. |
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

### Entity workflow

**Unit:** the domain row the key names, whose states and failure modes its own design holds. The workflow, id `<functionId>:<key>`, drives the row for as long as it is open; others may move the row too, each by a guarded transition that owes a wake ([owed-events.md](owed-events.md)). `skill-draft` is one ([skill-drafts.md → The wake](skill-drafts.md#the-wake)).

The dispatcher delivers each event by `signalWithStart` with `ALLOW_DUPLICATE`: the server signals the key's open workflow or, whatever way the last one closed, starts one and signals it. The workflow's argument is the key, a row's id, whole even where the workflow id holds its hash. The `wake` signal carries nothing, and nothing else of the event reaches history. So the workflow:

- **reads its row to learn anything.** It sets the `wake` handler before its first `await` and clears the flag the handler sets before each read, so a wake during a read causes another;
- **ends only on a terminal row**, which no later wake can change. One that ended on any other row would drop a wake that landed after its last read;
- **continues as new with the key alone.** The next run starts with a read, so it needs no flag carried. It does so when the server suggests it, which keeps a run below the server's signal and history limits;
- **derives its emits' ids from the row**, since it never sees a trigger event's id.

No lane runs it, so nothing reports its failure or termination, and nothing starts it again but a wake. Its owner therefore needs a sweep that wakes every open row, and a step in the [rebuild](temporal-rebuild.md#the-steps).

| Crash point or race | State left | Why it is safe, or the residual |
|-|-|-|
| A duplicate or late wake | The row unchanged | One more read; on a terminal row, a run that returns at once |
| A wake lands as the workflow completes or continues as new | The same run, then closed; or a new run | The server refuses the closing command, as for [the lane](#lane), and the task that repeats it takes the wake: the row was terminal, or the next run reads it. While that task runs, the server can refuse a further wake as [busy](https://docs.temporal.io/references/workflow-task-errors#unhandled-command); the client retries it, then the relay or `emit` does |
| The workflow failed or was terminated | The row open, no workflow | The next wake starts one: the sweep's, if no other |
| The server is unreachable | The wake undelivered | `emit` retries, and an owed event stays `pending` for the relay's next pass ([owed-events.md → Relay](owed-events.md#relay-confirmed)). A wake that landed with its answer lost is delivered twice. Residual: one an edge sends directly, not owed, waits for the owner's sweep |
| Temporal's databases are lost | The row open, no workflow | The rebuild's step owes each open row a wake |
| 10,000 wakes in one run | The run open, wakes refused | The workflow continues as new before it; one stalled on a failing task can't, and `workflows:stalled` warns |

### Event fan-out

**Unit:** the fan-out of one event, keyed on the event's id. The dispatcher is the event bus Temporal lacks. It stores nothing: the unit's state is the set of workflows its ids name, and a fan-out resumes by running again from the top.

Every event has an id from durable state where a row exists; a request edge with no row is the exception:

| Emitter | Event id |
|-|-|
| An edge announcing a committed row | The row: `inbound-arrived-<inboundMessageId>` |
| A workflow | `<trigger event id>:<functionId>:<emit name>`, or a row id where one exists. A cron run's trigger id is `cron:<functionId>:<scheduled time>` (`cron` alone, in [Surface](#surface)). |
| A debounce hand-off | The window's newest event id |
| A run an orderless window named | `<run id>:<emit name>` |
| An entity workflow | Its row: the id, and the state or counter that names the write |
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
| Trigger, entity | `signalWithStart` on `<functionId>:<key>` | `wake` signal, empty |
| Trigger, other function | Start with `REJECT_DUPLICATE`; already-started is success | Workflow start |

**A cancellable function decides from domain state when it fires.** Cancels and starts are separate, retried operations, and a UUIDv7 is allocated before its row commits, so an inbound can order below a reply it follows. The fire-time check is therefore the source of truth and the ordered cancel only an optimization. `idle-timer` emits when the reply its window fired for is still the conversation's newest chat reply and no chat inbound is waiting; it reads no clock, since a newer reply arms its own window; the gate and boundary waiters act through transitions guarded on the row still being parked.

A workflow emits through the `emit` activity, since a workflow can't start arbitrary workflows; an activity or an edge calls the publisher directly. `emit` retries transient errors without limit. A contract error, a missing field or a Zod failure, is non-retryable.

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| Inside `emit`, part of the fan-out done | Some functions started | The activity retries the whole fan-out; each operation lands on the same ids. |
| An edge dies between its commit and the emit, or mid-fan-out | The row committed, the event partly or not delivered | The inbound edge and the boundary resolve owe their events in the committing transaction, and the relay republishes them; ids, then the consumer guards, absorb a partial fan-out ([owed-events.md](owed-events.md)). Its Inventory classifies every other post-commit emit. |
| `emit` fails on a contract error | Nothing delivered | The workflow fails, and its lane reports it; an unlaned one, a waiter, is not reported, so a gate whose timeout resolution fails this way stays `waiting_gate` until a tap. The turn's `response/ready` goes through `announceReply`, which a refusal doesn't fail ([turn-workflow.md → Activities](turn-workflow.md#activities)). |
| A retried or delayed trigger lands after the cancel meant for its run, or a mis-ordered cancel is dropped | A stale run or window fires | The fire-time check suppresses it. |
| A mis-ordered cancel discards a valid idle window | No window | Residual: one `conversation/idle` is missed until the next reply. |
| A deploy that changes the function registry mid-retry | The retry fans out under the new registry | A function in both registries is deduped by id; one added between attempts runs once. |
| Two emits of one event id | One run per function | Every id derives from the event. An entity is woken twice. |
| Redelivery after the namespace's retention period | A second run | Residual: a closed workflow blocks its id only while the server retains it, so retention is the idempotency window. Set it no shorter than the longest redelivery horizon; domain keys (`scheduled_tasks.idempotency_key`, `skill_runs.idempotency_key`) are unaffected. |

No workflow waits on an event. A stage waits for its origin turn's reply by a bounded poll, a loop of a read activity and a workflow sleep ([stage-workflow.md](stage-workflow.md)).

### Versioning

Cogmo is one process, so a deploy replays every open workflow on the new code; worker versioning isn't used.

- A change to a workflow's command order goes behind `patched()`. Lanes close when empty and continue-as-new every 200 jobs, so their histories are short-lived.
- The caps a lane or window branches on (jobs and signals per run, the backlog alarm, the carry limit) are workflow arguments the dispatcher sets from `FLOW_CAPS` and continue-as-new carries, so a changed value applies to lanes and windows started after it; a continued run keeps its caps.
- `patched()` covers replay only. These are contracts with work in flight, and change additively: job, signal and activity argument schemas, the events held in windows and pending emits, recorded activity results, and failure types and details.
- A removed or renamed workflow type or activity stays registered until no lane holds a job of it and no open workflow can call it.

### Consequences

<a id="semantic-differences-from-inngest"></a>

- **A lane's slot is held for the whole run**, sleeps and retries included, and the lane is FIFO by arrival at the server.
- **Fan-out isn't atomic.** A start whose id comes from the event is refused while its run is open or retained. A signal to an orderless window isn't: an arrival delivered again after its window fired opens another window and one more run. So a consumer absorbs a duplicate from its own rows, as the wake's admission does.
- **A dead worker fails no run.** The workflow waits; when a worker returns, an activity that timed out is retried if it has attempts left, and fails to its workflow otherwise.
- **A failed run is reported best effort**, by the lane's `flow/function.failed`, within `reportFailure`'s attempts. Every consumer narrows it with `where`: `report-turn-failure`, `report-stage-failure` and `coding-task-run-failed` ([coding-delegation.md → The lane's report](coding-delegation.md#the-lanes-report)). An unlaned run's failure is reported by nothing.

## The step model `[confirmed]`

Workflow code is sandboxed and deterministic, and I/O runs in **activities**, named functions registered on the worker that take serializable arguments.

- **An activity is a use case with its deps bound at boot:** `createScheduledTaskFireActivities(deps)` returns an `admitScheduledFire` that runs the use case over `deps` and wakes the relay for what it owed.
- **Work of several steps splits:** each step is a use-case file and an activity, and the planning is workflow code in the owning domain module (`src/agent/scheduling/scheduled-task-fire.workflow.ts`). `src/temporal/` holds the client, the worker, the flow layer, the event definitions and one bundle entry that re-exports every workflow.
- **Each activity group has a typed interface**, reached through `proxyActivities`. A workflow emits through the `emit` activity and waits with the workflow's `sleep`.
- **Workflow files import only** `@temporalio/workflow`, `@temporalio/common`, types, and pure modules. `node:crypto`, pino and the stores can't enter the sandbox; a unit test that bundles the workflows fails on a violation. Workflow logging uses `@temporalio/workflow`'s `log`.

Every activity is idempotent on durable state, takes ids and returns verdicts, carries no secret, and sets its timeouts and attempts. [temporal.md](../.agents/rules/temporal.md) has those rules, with the activities that keep unlimited attempts on purpose and how a tool call's attempts follow its `ToolSpec.retry`. Two reasons behind them:

- **A crash after an activity's commit and before Temporal records the result leaves its outcome unknown**, and Temporal may run it again. So a repeatable write is keyed ([store-pattern.md](../.agents/rules/store-pattern.md#keyed-inserts)). One that can't be deduplicated gets a single attempt, and its workflow settles the unknown outcome.
- **A timeout doesn't stop work.** An activity that streams or runs for minutes heartbeats on a timer, and aborts when the heartbeat reports cancellation.

### Errors

Use cases keep returning `Result`. It converts once, in the wrapper that registers a use case as an activity (`resultActivity`, `src/temporal/activity.ts`):

| Use-case outcome | Channel |
|-|-|
| A value, or an expected outcome the workflow branches on (`skipped`, `superseded`, `stale`) | The activity's return value: a serializable tagged union the workflow matches exhaustively. A neverthrow `Result` doesn't serialize, so the wrapper returns `{ ok: true, value } \| { ok: false, error }`. |
| A transient failure: network, 5xx, 429 | A retryable `ApplicationFailure` typed with the error's `kind`. The activity's retry policy owns it, and `cause.type` still names the kind once attempts run out. |
| A failure that retrying the activity can't fix: a provider's 4xx, missing config | `ApplicationFailure.create({ type, nonRetryable: true, details })`, the type being the error union's `kind`. `details` holds the error itself: kinds, ids, counts and statuses. |
| A bug | A plain throw, with no kind. It retries to `maximumAttempts`; the workflow reads the untyped failure as `internal`. |

**A failure an activity throws carries no text of its own.** History records a failure's message, stack and cause chain, and those can carry content: a failed statement's message lists its bound parameters. An activity interceptor on the worker (`scrubActivityFailures`, `src/temporal/scrub-failures.ts`) logs the class, codes and stack frames of each throw but an asynchronous completion (`CompleteAsyncError`), with the workflow, run and activity ids and none of the error's text (`loggableError`), at warn or above. What it rethrows holds:

| Thrown | Rethrown |
|-|-|
| An `ApplicationFailure` | Its type (also as the message), retry flags and details. These pass unchanged, so they must be content-free: kinds, ids, counts and statuses |
| Anything untyped | Its class name as the type and a generic message, retryable |
| After the activity's cancellation fired: a `CancelledFailure`, or an abort error (the SDK's `isAbortError`) | A `CancelledFailure` or an `AbortError` with a generic message, so the worker reports the cancellation, pause or reset it would have |
| After it fired, anything else | As the first two rows, not as a cancellation. A model call or a statement cut off by the abort throws untyped, so the Observer's heartbeating steps turn such a throw into a `CancelledFailure` themselves (`heartbeatingStep`) |

- **Outside the interceptor:** an argument that fails to decode before the activity runs, or a result that fails to encode after it returns. The SDK's failure quotes only the malformed value.
- **A contract error's schema issues** can quote the data they reject, so they reach neither history nor the log. A refresh's text is logged where the activity returns it.
- **A workflow's own failures** carry its state and arguments, which hold ids and verdicts.
- **Why not a failure converter** with `encodeCommonAttributes`: the message stays in history, and the converter runs where the activity's ids aren't known.

A workflow that handles an activity failure reads it with `readActivityFailure` (`src/temporal/activity-failure.ts`), which also takes a local activity's failure, one that arrives without an `ActivityFailure` around it; it catches only where the conversion target is the designed failure channel, as [temporal.md](../.agents/rules/temporal.md#errors) requires. A cancellation is never swallowed.

A tool handler that rejects or throws fails no activity: it settles as a tool result the model reads (`agent/handle-message/tool-call.ts`).

## Testing `[confirmed]`

| Tier | How |
|-|-|
| Use cases | Unit tests over fake deps. No orchestration fake |
| Workflows and flow control | Integration tier: the workflows, with mocked or real activities, and the flow layer's lanes, windows, cancels and Schedules run against the server in real time, with short periods (a 300 ms debounce). |
| Replay safety | `Worker.runReplayHistories` runs recorded histories against the current workflow code and fails on a non-determinism error. One history per workflow and per flow-layer mechanism is committed, plus one for each branch whose commands no other history holds. Only a workflow no release has shipped is re-recorded; a change to any other goes behind `patched()` ([Versioning](#versioning)). Replay tests run in the unit tier on Node 26, in a file of their own: the replayer installs a promise hook on the host process and never removes it ([sdk-typescript#2521](https://github.com/temporalio/sdk-typescript/issues/2521)). |
| Integration | One `temporalio/temporal` dev-server container from `dev/containers.ts` (`server start-dev --headless`, one `--namespace` per worker slot), reached through the app's own `connectTemporal`, and a task queue per file; `@temporalio/testing` isn't a dependency. The dev server's visibility store rejects `ORDER BY`, so tests don't list workflows in order. |

The time-skipping test server isn't used: it is a separate Java binary, unsupported on ARM, and will never support Schedules ([sdk-java#1954](https://github.com/temporalio/sdk-java/issues/1954)).

**Buffered-signal test.** One test holds a lane's workflow task in flight (a worker interceptor delays its completion), sends an `enqueue`, and asserts the job runs, once for the completion command and once for continue-as-new. It pins the server's `UNHANDLED_COMMAND` refusal, which lanes, windows and entity workflows rest on.

**Entity test** (`src/temporal/flow/entity.integration.test.ts`). A wake that starts the workflow, reaches it running, finds it completed or terminated, and, with the closing task held as above, lands as it completes and as it continues as new.

## Deployment `[confirmed]`

| Piece | Setup |
|-|-|
| Versions | `@temporalio/*` 1.28.0; `temporalio/server` and `temporalio/admin-tools` 1.33.0; `temporalio/temporal` 1.11.0, the CLI and dev server, which embeds server 1.33.0; `temporalio/ui` 2.61.0. |
| Server | `temporalio/server`, one container running every service role, configured from the environment (`DB=postgres12`, `POSTGRES_SEEDS`, …). It refuses to start without a dynamic config file, read from `DYNAMIC_CONFIG_FILE_PATH` (default `/etc/temporal/config/dynamicconfig/docker.yaml`). |
| Postgres | Two databases, `temporal` and `temporal_visibility`, on the instance cogmo already uses. Upstream documents v12 and later, its CI runs 13 and its sample 16, so 18 rests on cogmo's own use `[research]`. `temporalio/admin-tools` creates and migrates them: `temporal-sql-tool create-database`, `setup-schema -v 0.0`, `update-schema -d …/postgresql/v12/{temporal,visibility}/versioned`. A server upgrade re-runs `update-schema` first. `temporalio/auto-setup` is deprecated and not used. |
| Namespace | One per deployment, created with `temporal operator namespace create`: Schedule, lane, window and run ids are namespace-wide, and the Schedule reconcile deletes every `cron:` Schedule the registry doesn't declare. Retention 720 h ([Event fan-out](#event-fan-out)). |
| Network | The frontend's gRPC port is reachable by cogmo only, as Hindsight's API is (deploy.md → Securing internal services). |
| Authentication | Mutual TLS, recommended: the frontend requires a client certificate from a CA kept to cogmo's certificate and the server's own (`TEMPORAL_TLS_REQUIRE_CLIENT_AUTH`, `TEMPORAL_TLS_CLIENT1_CA_CERT`), and cogmo presents one (`TEMPORAL_TLS_CERT_FILE`, `TEMPORAL_TLS_KEY_FILE`, `src/temporal/tls.ts`). Plain network isolation stays allowed. No authorizer: any holder of an admitted certificate has the whole server. |
| UI | Optional and off by default. `temporalio/ui` supports OAuth SSO (`TEMPORAL_AUTH_ENABLED`); without it, it stays on a private network. 2.57 and later need server 1.33. |
| Worker | In the cogmo process, started by `serve` after bootstrap and before the web UI; `serve` owns the shutdown signals, and a worker failure ends it non-zero after the teardown ([infrastructure.md](infrastructure.md#shutdown-confirmed) → Shutdown). Still one process and one image. |

<a id="migration-record-confirmed"></a>

<a id="cutover-proposed"></a>

## Cutover `[confirmed]`

The move of a deployment's work from the last 2.x release, on Inngest, to Temporal. It happens once, at the first boot of a 3.x release; a fresh install goes through it with nothing to re-arm. The operator's steps, the way back included, are in [deploy.md → Upgrading to the Temporal major](../deploy.md#upgrading-to-the-temporal-major).

**No check certifies Inngest quiescent.** Its run lists don't show a pending debounce, `inngest_queue_depth` never reaches zero while crons are synced, and its Redis layout is undocumented. So the cutover abandons what Inngest holds and re-arms it from Postgres. What the re-arm can't rebuild is lost if it is in flight ([residuals](#cutover-residuals)), so the operator upgrades at a quiet moment.

**Unit:** the handover, one `orchestration_cutovers` row (`agent/store/cutovers.ts`) of kind `inngest_to_temporal`, at most one. The row's columns, its states and its steps are in [temporal-rebuild.md](temporal-rebuild.md), since rebuilding from an empty Temporal is the same mechanism under another kind. A boot connected to another namespace than the current row's refuses to start.

```mermaid
stateDiagram-v2
  [*] --> old
  old --> stopped: cogmo, Inngest and Redis stopped; database and skills repo backed up
  stopped --> rearming: the first 3.x boot
  rearming --> rearming: a crash; the next boot re-arms again
  rearming --> done: re-arm complete
  stopped --> old: a guard refused the boot, no restore; otherwise restore
  rearming --> old: restore
```

`old` and `stopped` are operator states nothing records. From `done` on, the way out is forward: a restore would lose work 3.x has admitted.

### Boot

| | Under the bootstrap lock | What it does |
|-|-|-|
| 1 | Yes (`boot/locked-bootstrap.ts`) | The guards, then the migrations, then the skills repo's layout and toolchain commits to its `main` |
| 2 | No | Object storage, Hindsight and Temporal are checked, then that the current row names this namespace |
| 3 | Yes (`bootstrapRuntime`, `agent/cutover/run-cutover.ts`) | The row is read, or inserted when the table is empty (`INSERT … ON CONFLICT DO NOTHING`, then a read); the [steps](temporal-rebuild.md#the-steps) run, dispatching through the Temporal client alone, with no worker; the row moves to `done` |
| 4 | No | The owed-event relay, the channels, the Schedules' reconcile, the worker, the web UI and the connector servers start |

- **Nothing is admitted before `done`**, so the re-arm races no new work. The lock (`db/bootstrap-lock.ts`) is a session advisory lock: a concurrent boot waits on it, then reads `done`. If the lock's connection dies mid-run, [the fence](temporal-rebuild.md#the-steps) stops this boot once another has finished; otherwise its steps run on and it fails at the unlock.
- **The guards refuse work only 2.x can finish**, before anything is written, so 2.x starts again on the same data with no restore. They pass on a database 3.x has already migrated.

  | Guard | Refuses while |
  |-|-|
  | `checkNoUnfinishedGitRemoteTasks` | A non-terminal `coding_tasks` row has a `git-remote` assignment, from the removed Daytona backend ([sandbox.md](sandbox.md#operator-upgrade-confirmed) → Operator upgrade) |
  | `checkPipelineRunStages` | A non-terminal `pipeline_runs` row has a definition or outputs that don't parse, or a `current_stage` its definition lacks, or is `waiting_gate` where the re-arm can start no waiter ([stage-workflow.md → Cutover](stage-workflow.md#cutover)) |

- **The remedy for a refused pipeline run is on 2.x** ([deploy.md → Pipeline runs the major can't carry over](../deploy.md#pipeline-runs-the-major-cant-carry-over)). Waiting is not one: a gate's timeout that proceeds marks such a run `completed` with its stage never run, and a `running` one fails `unknown_stage` at its next `pipeline/stage.due`.
- **What needs the restore.** The settings' schema, the sandbox daemon and the guards are checked before anything is written. Any later failure, a missing `COGMO_MASTER_KEY` or an unreachable Temporal among them, may leave a migrated database and a changed skills repo with no cutover row. That is why the database and the skills repo are backed up and restored together.

### Bounds

A re-arm reads only rows created before the cutover row. Inbounds and replies are bounded further, so a quiet spell before the stop re-arms nothing stale. This is a loss policy, not a bound on what Inngest held:

| Item | Re-armed when |
|-|-|
| A waiting inbound, each conversation's newest | Received within an hour before the stop, and within 24 hours before the cutover row |
| An idle timer | The conversation's newest chat reply is younger than the idle timeout at the stop, and within the same 24 hours |

The stop's proxy is the newest `inbound_messages` or `messages` `created_at` before the row, since nothing writes either while cogmo is down. The bounds are exclusive. A re-armed idle timer fires a full idle timeout after the worker starts. The idle bound is a cutoff, not proof that a timer fired: one that had fired fires again, and costs an Observer run that finds nothing new.

### What is re-armed

The steps are [temporal-rebuild.md's](temporal-rebuild.md#the-steps), each under ids that make a repeat land on the same work, but for a gate, which moves to one more waiter. This is what each covers at the move from Inngest:

| Pending in Inngest | Truth in Postgres | Re-arm |
|-|-|-|
| A debounce window; a queued or running turn | Waiting inbound rows, in a cooldown or not | `inbound/arrived` for each conversation's newest |
| An idle timer | The conversation's newest chat reply | `response/ready` for it |
| A gate waiter | Runs in `waiting_gate` | A new waiter with the gate's full timeout and reminders; no second keyboard |
| A coding task's trigger, a plan's approval or its keyboard | Tasks in `queued`, `awaiting_approval`, `pending_verify`, `pending_fix` | By status ([coding-delegation.md → Cutover re-arm](coding-delegation.md#cutover-re-arm)). With no coding sandbox configured they fail `cutover_abandoned`, but for a `user` plan still waiting for its approval |
| A running coding orchestrator | Tasks in `planning`, `executing`, `verifying`, `pushed` | Failed `cutover_abandoned`, a `pushed` task's open PR attached first |
| A stage run or its trigger | Runs in `running` | `pipeline/stage.due` under the handover's id: the stage runs again |
| A boundary waiter; a skill run | `boundary_pending`, `skill_runs` | Nothing: `boundary-janitor` and `skill-runs-sweeper` find them |

**Cost.** One listing per row above, and for each item its own short transactions and one dispatch or owed event. No model call.

### Cutover residuals

| In flight at the stop | Lost, or repeated |
|-|-|
| A reply persisted and not yet delivered | Its delivery; the transcript holds it |
| A turn that had streamed and not persisted its reply | Answered again: the user sees the partial stream, then a full reply |
| A pipeline stage | Runs again, its model calls billed again and its tool effects repeated where no key dedups them. Inngest's run listing (`/v2/runs`) for `pipeline-stage-runner`, read just before cogmo is stopped, shows one in flight, as a reading and not a certificate |
| A gate's prompt not yet posted | The keyboard; the new waiter's reminders and timeout apply |
| A tap on a gate | The tap: the user taps again, or the timeout applies |
| A parked gate's elapsed wait | Its deadline and reminders start again |
| A resolved boundary's keyboard edit | The edit |
| A scheduled-task or skill cron fire its ticker had advanced | The fire |
| Cron ticks during the stop | Late, not lost |
| A skill deploy outcome, coding failure notice, skill auto-registration or other coding leaf event | Not repeated; the row says what happened. Run branches are the operator's to delete |
| An Observer run | Its turns wait for the conversation's next fire |
| A failed run's `conversation/errored` | The cooldown it would have set |
| A coding task failed `cutover_abandoned` | Its run's work: the worktree and branch stay on the host, and a PR whose lookup failed stays untracked |
| An inbound outside the bounds | Answered at the conversation's next arrival |
| An idle timer outside the bounds | One Observer fire, until the conversation's next reply |
| An unstamped `user` plan | A second keyboard; either tap approves once. If its channel isn't running, none: the task waits until the user asks again or the operator cancels it |

| Failure | State left | Why it is safe, or the residual |
|-|-|-|
| The boot dies mid-re-arm, or the lock's connection does | `rearming`, or `done` by another boot | [temporal-rebuild.md → Failure modes](temporal-rebuild.md#failure-modes) |
| 3.x starts while the old process still runs | Two processes | Not detectable. As with any two `cogmo serve` processes: each boot reaps the other's sandbox containers ([sandbox.md](sandbox.md#data-model-confirmed) → Data Model), and both poll Telegram, drawing 409s |
| Inngest stops before the old process | Inbounds committed with their emits failing | The inbound re-arm finds them within the hour |
| A client posts to Inngest's event API after the stop | Lost | The operator stops such clients first, then registers each as a [Direct client](transport/direct-ingress.md) |
| A one-shot command publishes before the first `serve` | A workflow started ahead of the row | Harmless: no worker polls until after `done`, and the re-arm starts nothing of its kind |

### Leftover settings `[confirmed]`

Nothing reads an `INNGEST_*` variable, its `_FILE` form included. **`serve` ignores the ones still set and starts.** Once the cutover row reads `done`, it logs one warning that names them, never their values, and says to remove them when Inngest is retired. A boot that stops before `done` logs nothing: going back needs them.

Refusing to start, as for `SANDBOX_BACKEND=daytona` and `DEBOUNCE_RESUME_POLICY`, would block the upgrade itself, since every first boot finds them set. Refusing after `done` would fail the next restart over settings that change nothing.

**`TEMPORAL_TASK_QUEUE`** is treated the same. The task queue is always `cogmo` (`src/temporal/task-queue.ts`). A workflow stays on the queue it was started on, so a changed name would leave the work in progress waiting for a worker that never comes, with nothing failing. A namespace holds one deployment, so nothing needs a second name.

## Open questions and residuals

- **Pausing the provider.** `auth` and `billing` are account-wide, so pausing the provider across conversations fits them better than pausing each turn that meets them.
- **One trace per turn.** The worker opens a span per activity attempt (`src/temporal/trace-activities.ts`), so a turn's traces are joined by `temporalWorkflowId`. One trace across the turn needs the workflow half of `@temporalio/interceptors-opentelemetry-v2`, which is not used: it puts every turn of a lane in the lane's trace, since the lane starts them as children; it samples every workflow's trace whatever `OTEL_TRACES_SAMPLER` says; its exporter copies the workflow's whole info onto each span; and it adds a header to every activity in history.
- **A second worker.** Stream handles and the coding worktrees pin activities to one process. More than one worker needs a task queue per process.

Residuals are stated in the failure-mode table of the unit they belong to.
