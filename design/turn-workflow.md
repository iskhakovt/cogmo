# The Turn on Temporal `[confirmed]`

How a turn runs as a Temporal workflow, and what it stores. Paths are under `apps/server/src/`. Neighbouring subjects have their own docs:

| Subject | Doc |
|-|-|
| Batching, admission, the cooldown, the busy policy | [turn-batching.md](turn-batching.md) |
| The loop's repairs, degrades and stuck-loop detection | [agent-resilience.md](agent-resilience.md) |
| The byte-stable prefix and the head check | [prompt-caching.md](prompt-caching.md) |
| Recording an event with the transaction that owes it | [owed-events.md](owed-events.md) |
| A pipeline stage's turn: a `turns` row with `batch_source = 'pipeline'`, driven by this workflow's body on the turn's lane | [stage-workflow.md](stage-workflow.md) |

**History holds ids, kinds, counts and statuses only.** No message text, model output, tool name, argument or result, memory content, path from user content, pipeline name, stage slug or error text reaches a workflow id, an argument, a result, a signal, an update, a query result, an emitted event or a failure detail. Content lives in Postgres and object storage and is loaded by id. Failures pass through `scrubActivityFailures` ([orchestration-temporal.md → Errors](orchestration-temporal.md#errors)), and every error union an activity returns or throws is a closed schema of kinds.

## Temporal behaviour relied on

| Claim | Source |
|-|-|
| An activity learns of cancellation only by heartbeating; the SDK sends a heartbeat every 80% of `heartbeatTimeout`; `cancellationSignal` aborts on a workflow's cancel and on a server timeout | [activity.Context](https://typescript.temporal.io/api/classes/activity.Context), [Detecting activity failures](https://docs.temporal.io/encyclopedia/detecting-activity-failures) |
| A timed-out attempt keeps running on its worker until it sees cancellation, and its retry can run beside it | [Detecting activity failures](https://docs.temporal.io/encyclopedia/detecting-activity-failures) |
| Without a heartbeat timeout a dead worker shows only at `startToCloseTimeout`; set the heartbeat timeout 2–3× the interval | [Long-running activity](https://docs.temporal.io/design-patterns/long-running-activity) |
| `TRY_CANCEL` is the default cancellation type; `WAIT_CANCELLATION_COMPLETED` holds the call until the activity acknowledges; `CancellationScope.nonCancellable` shields its activities | [Cancellation](https://docs.temporal.io/develop/typescript/cancellation) |
| A local activity is at-least-once and reruns if the workflow task fails before its marker; it can't heartbeat; signals wait for it | [Local activities](https://docs.temporal.io/local-activity) |
| Payloads: 2 MB error, 512 KB warning; 4 MB per gRPC message and per history transaction. History: warning at 10,240 events or 10 MB, termination at 51,200 or 50 MB | [Self-hosted defaults](https://docs.temporal.io/self-hosted-guide/defaults) |
| Wait for handlers before continue-as-new; never continue as new in a handler | [Continue-as-new](https://docs.temporal.io/develop/typescript/continue-as-new) |
| A child that continues as new is one execution to its parent | [Child workflows](https://docs.temporal.io/child-workflows) |
| A workflow signals another through `getExternalWorkflowHandle`; it can't send an update; update validators are synchronous and reject by throwing | [Message passing](https://docs.temporal.io/develop/typescript/message-passing) |
| An accepted update's request is recorded in history, a rejected one's never is, and a replay runs no validator | `@temporalio/proto` (`acceptedRequest`), `@temporalio/workflow` (`doUpdate`) |
| `executeUpdate` resends and polls until the outcome, with no deadline of its own; `withDeadline` on a worker's `NativeConnection` is a relative timeout per RPC, reapplied per retry, and ignores an abort signal; the SDK puts an update's id on its handler's log lines | `@temporalio/client`, `@temporalio/worker` (`NativeConnection.sendRequest`), `@temporalio/core-bridge` |

## Units

| Unit | Durable id | Storage |
|-|-|-|
| A wake's routing | The `inbound/ready` event id | Its writes: a Defer, an interrupt request, or an owed `turn/wake` |
| A turn | `turns.execution_key`, the turn workflow's id: the lane job id `handle-message:<turn/wake event id>`, hashed as the dispatcher hashes it ([Surface](orchestration-temporal.md#surface)); a stage turn's is its stage job's | `turns` |
| A turn's frozen inputs | `turn_id` | `turn_inputs` |
| An iteration | `(turn_id, iteration)`: the workflow's loop counter, carried across continue-as-new | `turn_iterations` |
| A tool call | `(turn_id, iteration, position)`: the call's index among the iteration's `tool_use` blocks | `turn_tool_results` |
| A lease on a row | `10 × generation + info.attempt` | `lease` on `turn_iterations` and `turn_tool_results` |
| A pause | Its **generation**: `turns.pauses` after the pause's own increment; 0 before any | `turns.pauses` |
| An interrupt request | The requesting wake's `inbound/ready` event id | `turns.interrupt_wake_id` |
| A reply's delivery to a session | `(reply_message_id, session_id, part)` | `reply_deliveries` |

**Leases.** The workflow passes the generation to every activity that leases a row. No leased activity has more than 9 attempts (each has at most 5), so a later invocation always holds the larger number, whatever order they reach Postgres. `interruptTurn`, which retries without limit, writes its rows with `10 × generation + 9`, `generation` read under the conversation lock; its turn is terminal once it commits, so nothing claims them. A row inserted without a claim (the cap row, a `synthetic` row) carries its inserting activity's lease and is never claimed.

A turn of rows a failed turn released is a new turn, with its own rows and user row ([turn-batching.md → What reads the turn](turn-batching.md#what-reads-the-turn)).

## Storage

Every table has `id` (UUIDv7) and `created_at`. The turn tables are in `agent/store/schema/turns.ts`, `reply_deliveries` in `transport/store/schema.ts`; those files hold the CHECKs that tie each status to its data.

<a id="turns-what-slice-6-adds"></a>

### `turns`

[turn-batching.md → Schema](turn-batching.md#schema) has the batch columns. The workflow adds:

| Column | |
|-|-|
| `pause_reason` | `auth`, `billing`, `provider_unavailable`, `timed_out`; set exactly in `paused` |
| `pauses` | The generation; Admit writes 0 |
| `resumed_at` | Null until the first resume; liveness ages an open turn from it |
| `interrupt_wake_id` | Unique; set once, never cleared; only on a `user` batch |

`uq_turns_open` allows one `open` or `paused` turn per conversation. `execution_key` holds the workflow id. `created_at` is the claim's time and the pause clock's origin. `turns_settlement_owed_idx` serves the reconciler's scan.

**Every exit settles the rows deferred to it.** Each terminal transition records the settlement wake when `deferred_ids` is not empty, whatever the kind; `abandoned` and `released` add the turn's own rows to its authority ([turn-batching.md → Admission](turn-batching.md#admission)). After an arming kind the wake meets the cooldown and is spent, and the rows wait for the lapse wake or the next arrival. `chk_turns_settlement_wake` enforces this. Its `failure_kind` term sits under the `failed` guard, because the column is null elsewhere and a bare term would make the CHECK read NULL and pass.

| Failure kind | Arms the cooldown | Own rows | Notice | Written by |
|-|-|-|-|-|
| `internal` | Yes | `pending`, wait for the lapse wake | Failure | The workflow's Fail; the lane report |
| `bad_request`, `auth`, `billing` | Yes | As `internal` | Failure | The workflow (`auth`, `billing` at the pause ceiling or at `MAX_PAUSES`) |
| `provider_unavailable`, `timed_out` | Yes | As `internal` | Failure | The workflow at the pause ceiling or at `MAX_PAUSES`; `timed_out` also for a timeout outside `pausable` |
| `abandoned` | No | In the settlement wake | None | The [reconciler](#stranded-work-and-the-reconciler); a handover's re-arm ([temporal-rebuild.md](temporal-rebuild.md#the-steps)) |
| `released` | No | In the settlement wake | None | `interruptTurn` before the user row |
| `operator` | No | `pending` until the next arrival, which the notice invites | Failure | The workflow, on an operator's [abandon](#controls) |
| `cancelled`, `terminated` | No | As `operator` | Failure: the cancel exit's for `cancelled`, the lane report's for `terminated` | A native cancel; the lane report |
| `rows_deleted` | No | None left | None | Admission replay; `prepareTurn` before the user row |

### `turn_inputs`

One row per turn (`turn_id` UNIQUE), inserted once: `inputs` (`FrozenTurnInputsSchema`) holds the profile and model snapshot, the frozen tool table as text, voice mode, core-memory scope, model limits, the previous reply's token counts, and the view's **pins**: the compaction cutoff, the attachment cutoff, the system prompt (the epoch's `system_prompt_snapshots` row, or a stage turn's own rendered text, since a stage opens no epoch) and `viewRewrite`.

`viewRewrite` is null when the rows under the pins render the view. Otherwise it records how compaction rewrote it, `{ summary, keptFromMessageId }`: for a Strategy 3 cut, for a summary the turn didn't store (capped at `max_tokens`, or its write failed), and for one whose cutoff a concurrent `/compact` stored first with other text. A cut leads with the truncation marker when the first kept row is not a user row, and never splits a `tool_use` from its result.

`rebuildTurnView` (`agent/handle-message/rebuild-turn-view.ts`) rebuilds the view from the pins and committed rows, byte for byte what `prepareTurn` built.

### `turn_iterations`

UNIQUE `(turn_id, iteration)`. Only the `lease` that last claimed the row writes its outcome.

| Column | |
|-|-|
| `status` | `open`, `awaiting_tools`, `completed`, `degraded`, `interrupted`, `failed` |
| `outcome` | `TurnIterationOutcomeSchema`. `drained`: content blocks (tool inputs canonical), stop reason, model, usage, `repaired`, the `emitted` ledger, the request head, reported transformations, the post-stream verdict and a repair's synthetic messages. `partial`: the `emitted` ledger an attempt checkpointed, and the head if a request was sent |
| `degrade_reason` | `empty_end_turn`, `stream_truncation`, `refusal`, `context_overflow`, `max_tokens`, `stuck_loop`, `stuck_loop_cumulative`, `iteration_cap`; set exactly in `degraded` |
| `apology` | Written once, by `degradedReply` |

`open` has no outcome; `awaiting_tools` and `completed` hold `drained`; `interrupted` holds `partial`; `degraded` holds `drained` for a stuck loop and `partial` otherwise; `failed` keeps what it held.

### `turn_tool_results`

UNIQUE `(turn_id, iteration, position)`, with a `lease` as above and the call's `tool_use_id` and `tool_name`.

| Column | |
|-|-|
| `status` | `started`, `settled`, `synthetic` |
| `outcome` | `TurnToolOutcomeSchema`: `ok { content }`, `rejected { message, reason? }`, `error { message }`, `unknown`, `synthetic { content }`. `unknown`: no attempt settled, so the effect may or may not have happened, and the model is told so. `reason` is `needs_user_turn` where the turn's authority refused the call ([agents.md → Turn Authority](agents.md#turn-authority-confirmed)) |
| `synthetic_reason` | `volume_nudge`, `cut_off`, `unknown_tool`, `not_started`, `call_cap`; set exactly in `synthetic` |

The `started` row is the durable tool-start marker: written before the handler runs, so a call whose effect may have committed is never recorded as not started. Positions past `MAX_CALLS_PER_ITERATION` (64) are `synthetic` `call_cap`.

### `reply_deliveries`

One row per reply, session and part: the obligation to deliver, recorded in the transaction that persists the reply. UNIQUE `(reply_message_id, session_id, part)`; `session_id` cascades with its session.

| Column | |
|-|-|
| `owner_workflow_id` | The turn's `execution_key` |
| `part` | `text`, `voice` |
| `status` | `owed`, `streamed`, `delivered`, `skipped`, `failed` |
| `reason` | `refused` or `no_text` when `skipped`; `out_of_attempts` when `failed`; else null |

| From | To | By |
|-|-|-|
| — | `owed`, `streamed`, `skipped` (`no_text`) | The reply's persist, in its transaction |
| `owed` | `delivered`, `skipped` | `deliverToSession` |
| `owed` | `failed` | `failDelivery`, after `deliverToSession` runs out |
| any but `owed` | deleted | `sweepTurnRows`, with its turn's child rows |
| any | deleted | `sweepTurnRows`, older than the namespace's retention with its owner closed or unknown; an `owed` row so deleted is a lost reply |

Each transition out of `owed` is guarded on `status = 'owed'`.

### Retention

A Schedule, `turn-retention`, runs `sweepTurnRows` hourly (5 min, 1 min heartbeat, 3 attempts). `turns` rows are kept: once a batch's rows are released, the row is the only record of its membership. The activity takes two paths, each at most 10 pages of 100 rows; the rest wait for the next run.

- **Terminal path.** Deletes the tool results, iterations, inputs and settled `reply_deliveries` of a terminal turn that is older than the namespace's retention or failed `abandoned`, after its [stray generated objects](#generated-objects). It re-reads each turn `FOR SHARE` under the same conditions in the deleting transaction. A turn whose reply is still `owed` keeps its rows, since delivery rebuilds the reply from them. Which statuses are terminal is one map over the enum (`TERMINAL`, `agent/store/turns.ts`), shared with the reconciler's scan, so a new value must take a side.
- **Age path.** Deletes delivery rows older than retention whose owner workflow the server reports closed or doesn't know, asking each owner once per run, outside any transaction. A row whose owner is open is kept. A page that deleted an `owed` row logs a warning. It stops reading owners 3 minutes into the attempt and waits at most 1 minute for one read, so a slow server still lets each run delete what it resolved.

Residual: each run's age path starts from the oldest row, so more than 1,000 aged rows whose owners still run hide the rows behind them until those owners close.

#### Generated objects

`generate_image` and `send_document` write `generated/<turn_id>/<iteration>/<position>/<lease>` plus the store's extension, so each attempt has its own key, and return that path in their result. A call with no turn writes `generated/<uuid>`, which the sweep never lists.

The sweep keeps an object whose lease holds a `settled` row, whatever the outcome; one whose path a settled result of the turn contains; and one whose key is not of that form. Every other object under the turn's prefix is a superseded or unsettled attempt's, and is deleted.

- **No referenced object is deleted.** A call settles only while its turn is `open`, and no transition leaves a terminal status, so nothing settles after the turn's read. A turn's tool rows are only ever deleted together, so that read finds every settled call or none; with none, another run swept the turn and its objects are left alone.
- **Objects first, rows last.** The rows say which objects to keep, so they go only once every stray is gone. A read, listing or delete that fails leaves the rows, and the next run lists again. A failed turn holds up no other.
- **Bounds.** One turn's objects get 15 seconds, and none are started past the attempt's first minute, so a slow bucket leaves the age path its time. A page's turns go to the bucket in random order, so the same slow turns don't starve the rest. Residual: 1,000 turns whose objects keep failing hide the turns behind them.
- **The hour's wait.** A turn that called either tool waits until its newest tool row is an hour old, counted from the call's first claim, by which time an attempt that outlived its turn has normally ended. This holds because `toolCall` runs outside `pausable`, so a pause starts no later attempt of a call.

**Residuals**, each a stray object that stays, never a lost one: an attempt that uploads after the sweep; and the object of a last attempt that uploaded but never settled, which its `unknown` row keeps.

## States

**Lock order:** the `conversations` row, the `turns` row, the `turn_iterations` row, the `turn_tool_results` row. **No external call runs inside a transaction:** the transactor re-runs a transaction on `40001`, so a provider call, an upload or a send happens before or after it.

### Turn

```mermaid
stateDiagram-v2
  [*] --> open: admit
  open --> paused: a pausing kind out of attempts
  paused --> open: resume (timer or operator)
  open --> completed: reply persisted
  open --> interrupted: interrupt after the user row
  paused --> interrupted: interrupt after the user row
  open --> failed: terminal kind, ceiling, released, reported, abandoned, operator
  paused --> failed: ceiling, released, reported, abandoned, operator
```

"Held" is `open` or `paused`. Every write is in one transaction behind the conversation write.

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `open` | `admitTurn` | [Admission](turn-batching.md#admission); a replay of a terminal key is `settled`, of a held one `admitted`, unless its rows were all deleted before its user row was written, which fails it `rows_deleted` | As Admit; `pauses = 0` |
| — | `open` | `openStageTurn`, for a `pipeline` turn | [stage-workflow.md → States](stage-workflow.md#states) | Claims no inbound row and probes no cooldown |
| held | same | Defer, by `routeWake` or `admitTurn` | Held | As Defer |
| held | same | `requestInterrupt`, by `routeWake` under `interrupt` | Held, `batch_source = 'user'`, no request yet | `interrupt_wake_id`, beside the Defer |
| `open` | `paused` | `pauseTurn(generation)` | `pauses = generation - 1` | `pause_reason`; `pauses = generation` |
| `paused` | `open` | `resumeTurn(generation)` | `pauses = generation` and no request; with one it returns `interrupt_requested` | `pause_reason = NULL`; `resumed_at` |
| `open` | `completed` | `persistTurn` | Complete | As Complete; the `reply_deliveries` rows; a `pipeline` turn's stage phase `ended` with the run still `running`, or the run `failed`, or neither when the run has moved on; the turn's own row stays `exempt` |
| held | `interrupted` | `interruptTurn` | A request, and a user row | The kept transcript; `reply_message_id`; rows `answered`; iterations closed; the settlement wake |
| held | `failed` (`released`) | `interruptTurn` | A request, and no user row | Rows `pending`; the settlement wake |
| held | `failed` | `failTurn` (`agent/turn/fail-turn.ts`) | Held, by `execution_key` | `failure_kind`; a chat turn's rows `pending`; its unfinished iterations `failed` and `started` tool rows `settled` `unknown`; for an arming kind on a chat turn, the keyed cooldown write, and the owed `conversation/cooldown/lapse-armed` only when it opens a streak (`consecutiveFailures = 1`), so a failing conversation gets one automatic retry, not a loop; a `pipeline` turn's run `failed`, unless the run has moved on; the settlement wake |
| held | `failed` (`rows_deleted`) | `failEmptiedTurn` (`agent/turn/admit-wake.ts`), from admission's replay and `prepareTurn` | No user row and no inbound row left | `failure_kind`; the settlement wake |
| held | `failed` (`abandoned`) | `restartStage`, for a `pipeline` turn a handover finds held | The handover's row still `rearming`; its run in `turn` naming it | Fail's, but the run stays `running` and its stage goes back to `none` ([stage-workflow.md → States](stage-workflow.md#states)) |

A retry of `pauseTurn` or `resumeTurn` that finds its own transition already applied returns it as done. Illegal: every other transition, and any write to a terminal turn but Consume and the reconciler's re-drive ([turn-batching.md → States](turn-batching.md#states)).

### Iteration

```mermaid
stateDiagram-v2
  [*] --> open: llmIteration claims
  [*] --> degraded: iteration cap
  open --> open: a larger lease claims
  open --> awaiting_tools: outcome, calls owed
  open --> completed: outcome, none owed
  open --> degraded: degrade verdict
  open --> interrupted: an interrupt
  awaiting_tools --> completed: every position has a row
  awaiting_tools --> degraded: Class D
  open --> failed: the turn failed
  awaiting_tools --> failed: the turn failed
  interrupted --> failed: the turn failed
```

Every guard below, but `interruptTurn`'s and Fail's, also reads the turn `FOR SHARE` as `open`, and refuses a lease from an older generation. `degradedReply`'s apology write carries no lease, so only the status guards it.

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `open` | `llmIteration(n)` | No request; keyed insert on `(turn_id, n)`; `n = 1` or iteration `n-1` `completed` | `lease` |
| `open` | `open` | `llmIteration(n)` | No request; `lease < mine` | `lease = mine` |
| `open` | `awaiting_tools` / `completed` / `degraded` | `llmIteration(n)` | No request; `lease = mine` | `outcome`; `degrade_reason`; for `awaiting_tools`, the `synthetic` rows of intercepted positions |
| — | `degraded` | `degradedReply` at the cap | Keyed insert on `(turn_id, n+1)`, `n` the cap | `degrade_reason = 'iteration_cap'`, an empty `partial` outcome |
| `open` | `interrupted` | `llmIteration(n)` acknowledging a cancel, or at a fence that reads the request | A request; `lease = mine` | `partial`: what it streamed, and the head once a fence passed |
| `open` | `interrupted` | `interruptTurn` | In its transaction | `partial`, empty |
| `awaiting_tools` | `completed` | `completeIteration(n)`, `interruptTurn` | `status = 'awaiting_tools'` | `started` positions `settled` `unknown`; positions with no row `synthetic` `not_started` |
| `awaiting_tools` | `degraded` | `completeIteration(n)` | Class D trips | `degrade_reason`; the positions as above; the `drained` outcome kept |
| `degraded` | `degraded` | `degradedReply` | `apology IS NULL` | `apology` |
| `open`, `awaiting_tools`, `interrupted` | `failed` | Fail | In Fail's transaction | — |

`interruptTurn` leaves a `completed` or `degraded` last iteration as it is. A `failed` iteration on a held turn is a bug, and `interruptTurn` throws on it.

**A paused turn is not runnable.** Every guard reads `paused` as it reads a terminal status and writes nothing. After a resume, a leased write whose generation (`⌊lease / 10⌋`) is below `turns.pauses` returns `turn_stale`. `llmIteration` turns that into `turn_failed` when its claim meets it, and into `stale` when a fence after the claim does, in both cases before the next provider call. `prepareTurn` writes nothing once the turn's generation has moved.

### Tool call

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `started` | `toolCall` | Keyed insert; the turn `open`, the iteration `awaiting_tools`, both `FOR SHARE` | `lease` |
| `started` | `started` | `toolCall` | The same reads; `lease < mine` | `lease = mine` |
| — | `synthetic` | `llmIteration`, `completeIteration`, `interruptTurn` | Inside the iteration's guarded transition | `outcome`, `synthetic_reason` |
| `started` | `settled` | `toolCall` after the handler | The turn `open`; `lease = mine` | `outcome`; for an `in_settle` tool with an `ok` outcome, the handler's rows |
| `started` | `settled` (`unknown`) | `completeIteration`, `interruptTurn`, Fail | Inside the transition that closes the iteration | `outcome` |

**What the guards enforce.** The tables above are every write to an iteration or tool row. A write that commits after Fail or Interrupt reads the terminal turn and writes nothing: directly, or through the `40001` its `FOR SHARE` read raises when its snapshot predates their commit. One that commits first is outside Fail's snapshot, so Fail can leave its row `started` or `open`; the handler or provider call it admitted may still have its effect or bill, but its outcome write then reads the turn terminal. Such a row stays until retention, and readers ignore it, since they go by the turn's status.

Each transition is a store method in `agent/store/turn-iterations.ts` that returns what happened or why it didn't (`stale`, `turn_stale`, `not_found`, `out_of_order`, `interrupt_requested`, `iteration_stale`), with one use-case file per activity.

## Routing a wake

`route-wake` is the one function on `inbound/ready`, unlaned. Its activity `routeWake` (30 s; 10 attempts, intervals to 1 min) runs one transaction behind the conversation write; the first row that matches decides:

| Wake | Held turn | Policy | Writes | Result, then |
|-|-|-|-|-|
| `window` | One whose `interrupt_wake_id` is this wake | — | — | The recorded answer, `interrupt { turnId, executionKey }`, whatever the turn's status now |
| `window`, no authorised row | any | — | — | `none` |
| `window`, trigger row `user` and `pending` | `user`, no request | `interrupt` | Defer; `interrupt_wake_id` | `interrupt`: the workflow signals `turnInterrupt`. Not-found is success; any other failure is logged and the run completes, since the request is in Postgres for the next safe point |
| `window`, trigger row `user` and `pending` | `user`, a request recorded | `interrupt` | Defer | `deferred`: the request ends a pause at once, so no pause notice |
| `window` | `paused` | otherwise | Defer | For a `user` trigger, `notify_paused { turnId, generation }`: `notifyPaused`, best-effort; otherwise `deferred` |
| `window` | `open` | otherwise | Defer | `deferred` |
| `window` | none | — | Owed `turn/wake` | `forwarded` |
| `settlement`, `cooldown_lapse` | any | — | Owed `turn/wake` | `forwarded`: authority and Consume are admission's |

A conversation deleted meanwhile is an outcome, `conversation_not_found`. A window event without an `origin` reads as `window`. `turn/wake` carries `{ conversationId, wakeEventId, origin, triggerInboundId, turnId? }`, id `turn-wake-<inbound/ready id>`, with admission as its consumer guard ([owed-events.md](owed-events.md#consumer-guards)). A retried `routeWake` appends the same ids again, which changes nothing; a redelivery past retention re-routes against the current rows.

**Window traffic stays off the lane while a turn is held.** A window wake that finds a held turn writes Postgres, not the lane. A hold long enough for the lane's other jobs (settlement and lapse wakes, stages) to pile up shows as the lane's `backlog` alarm (`laneAlarm`), and the operator abandons the held turn.

## The workflow

`turnWorkflow` (`agent/handle-message.workflow.ts`) is the function `handle-message` on `turn/wake`, on the lane `{ scope: "conversation-turn", key: conversationId, limit: 1 }`. Its body is `runTurnBody` (`agent/handle-message/turn-body.ts`), workflow code shared with the stage workflow, which passes its own parts (`TurnParts`): opening, preparing, announcing the reply, the failure notice and continuing as new.

After a continue-as-new the input also carries `{ turnId, generation, deadline, next }`, where `next` is the activity the continued run starts with. Phases are the `TurnPhase` union, read through `turnStateQuery`: `admitting`, `preparing`, `model`, `tools`, `closing`, `paused`, `interrupting`, `finishing`, `failing`, `done`.

### Controls

- **Signal `turnInterrupt`** has no payload. It only wakes the run, and `loadTurnFlags` decides, so a stray or duplicate signal costs one read and cancels nothing. A watcher on a running `llmIteration` reads the flags at each new signal and cancels the step only when `interruptRequested`.
- **Update `turnControl`**: `{ action: "resume_now"; generation }` or `{ action: "abandon" }`. History records an accepted update's request and id, so the validator first refuses anything but the exact shape and the two id forms cogmo's senders mint (a UUID, and `turn-resume-<turnId>-<generation>`), with a fixed failure type that echoes nothing.
- **Rejections** carry a reason: `phase` when the run can't take the action where it is, `not_paused`, `stale_generation`, or `pending` while one of its kind is pending. An accepted request is answered by `decide`: `resumed`, `abandoned`, or `superseded { by: "deadline" | "interrupt" | "abandon" | "completed" | "failed" }`.
- **Senders** (`cogmo turn resume|abandon`, `resumePausedTurn`) mint one update id per request, reused by every resend, and resend a `phase` rejection three times at 1 s. One deadline covers the request, 20 s in the activity and 60 s in the CLI, because an update otherwise waits for ever; an abandon during a model call waits for the step's cancellation. Past it, or on a server it can't reach, the request is `unreachable`: the activity's attempt fails retryable, and the CLI exits 1. An answer that comes after the deadline won is dropped, so the turn may have taken a control its sender reports as `unreachable`.
- **Before a continue-as-new and before the return**, the run answers every pending request, stops accepting controls, then awaits `allHandlersFinished`. An update accepted during that await would wait for a `decide` that never runs, so the validator rejects it with `phase`.
- **Abandon cancels the current step.** `prepareTurn`, `toolCall`, `completeIteration` and `degradedReply` are cancelled with `TRY_CANCEL`, `llmIteration` with `WAIT_CANCELLATION_COMPLETED`. An attempt that doesn't watch its signal runs on, fenced by the turn's status. An abandon pending when the step ends fails the turn whatever the step returned. Admission, a pause's own activities, the exit's writes and `finishing` are not cancelled. Then Fail with `operator`.
- **A native cancel** (cogmo issues none) answers pending requests `superseded { by: "failed" }`, then runs Fail with `cancelled`.

`cogmo turn resume <conversation-id>` and `cogmo turn abandon <conversation-id>` read the held turn from Postgres, send the update to its `execution_key`, and print one line of ids and kinds. `resume` on a held turn that isn't paused sends nothing. They exit 0 for `resumed`, `abandoned` and `superseded`, else 1. Abandon asks no confirmation.

### Decide

`decide` runs at every safe point: after admission, at the start of each iteration, before each tool group (the first included), before `completeIteration`, and first after a continue-as-new. While paused, `decidePaused` runs at each wake. The first row that holds wins; outside a pause only rows 1, 3 and 4 apply.

| Precedence | Condition | Does |
|-|-|-|
| 1 | The turn is terminal | Ends the run with no write: another writer settled it |
| 2 | Paused and `deadline` reached | Fail with the pause reason |
| 3 | An `abandon` pending | Fail with `operator` |
| 4 | An interrupt recorded | [`interruptTurn`](#busy-policy-and-interrupt) |
| 5 | Paused, `resume_now` for this generation pending | `resumeTurn`, then the paused activity again |
| 6 | Paused, the timer due | The same |
| 7 | Otherwise | Paused: sleep to the next timer or `deadline`, racing the controls; else go on |

The requests a decision didn't take are answered `superseded` by it. A `resumeTurn` that returns `interrupt_requested` leaves the turn paused, and the paused decision is taken again.

### Shape

```
if carried: decide; run carried.next
else:
  admitted = nonCancellable(admitTurn(wake))
    none | deferred | settled → done (skipped)
    cooldown { notify, lastErroredAt } → notifyInCooldown(lastErroredAt); done (skipped)
  decide
  prepared = pausable(prepareTurn)  → turn_failed → done (superseded)
for n in nextIteration..MAX_ITERATIONS:            // 20
  decide; maybeContinueAsNew(n)
  verdict = pausable(cancellable(llmIteration(n, generation)))
    turn_failed            → done (superseded)
    stale                  → decide: takes a terminal turn, an abandon or the interrupt; else Fail internal
    interrupted            → decide              // takes the abandon or the interrupt
    cancelled              → llmIteration(n, generation), not interruptible: its stored verdict, or interrupted
    tools(calls)           → runCalls(calls), decide before each group; decide; c = completeIteration(n, generation)
                             c.continue → next n; c.degrade → degradedReply; break; c.turn_failed → done (superseded)
    continue               → next n
    final | truncated      → break
    degrade                → degradedReply; break
cap reached                → degradedReply(iteration_cap)
finishStream(complete) → resolveReplyTargets → persistTurn(targets, streamed)
  turn_failed → done (superseded)
→ deliverToSession × owedDeliveryIds → announceReply → done (completed)
```

- **`pausable`** wraps the two activities whose provider failures can pause the turn, `prepareTurn` and `llmIteration`. A failure out of attempts of a pausing kind (`auth`, `billing`, `provider_unavailable`, `timed_out`) [pauses](#pauses); any other kind runs [Fail](#failure-exit-and-cooldown-ordering). A failure out of attempts of any other activity is terminal, `timed_out` for a timeout, else `internal`, except where the workflow carries on: a `toolCall`'s, which `runCalls` leaves to `completeIteration`; the interrupt watcher's `loadTurnFlags`, logged and read again at the next signal; a delivery's, which `failDelivery` then tries to settle; and best-effort work (`failDelivery` itself, notices, `announceReply`, an exit's `finishStream`).
- **`turn_failed`**, from any activity, means the turn is paused or settled (by another writer, or by `prepareTurn` itself when its rows were deleted), or that a late attempt's generation has passed: the run writes no exit and returns `superseded`.
- **`admitTurn`** runs non-cancellable, so a cancel during admission acts on the turn it admitted or none.
- **`runCalls`** runs consecutive `parallelSafe` calls as one group, at most 50 at a time. A position whose activity runs out of attempts is left to `completeIteration`, which reads it from the rows.

**Continue-as-new** happens at an iteration boundary or a resume, with no activity running and every control answered, when `continueAsNewSuggested` or `historyLength` passes 8,000; never while paused, and never before the run has made progress, which stops a continue-as-new loop. The workflow id survives it, and the lane sees one execution.

**History bound.** A call that isn't `parallelSafe` is a group of its own and costs about 7 events, so 64 of them cost about 450 and twenty such iterations about 9,000, which the continue-as-new above cuts. A pause and its resume cost about 25 to 30 events, so 50 add up to about 1,500. A 64-call plan is a few KB.

**No workflow timeout** ([Detecting workflow failures](https://docs.temporal.io/encyclopedia/detecting-workflow-failures)); the pause ceiling and activity timeouts bound the run.

## Activities

Each is a use-case file under `agent/handle-message/`, registered through `createTurnActivities(deps)`; `routeWake`, `resumePausedTurn` and the reconciler's are in `agent/turn/`. Names, arguments and results are in `turn-activities.ts`, timeouts and retries in `activity-options.ts`. `failTurnAndArm` is Fail (`agent/turn/fail-turn.ts`) under the name of what it does. Every activity rebuilds what it needs from rows. Keyed transactions take 5 attempts, since a retry after the commit replays and writes nothing; provider and handler work takes 3.

| Activity | Results | Kind, timeouts | Attempts | Idempotent on |
|-|-|-|-|-|
| `routeWake` | `interrupt` \| `notify_paused` \| `deferred` \| `forwarded` \| `none` | 30 s | 10 | Defer's appends; the request's unique index; the owed event's id |
| `admitTurn` | `admitted { turnId, admittedAt }` \| `none` \| `deferred` \| `settled` \| `cooldown { notify, lastErroredAt }` | 30 s | 5 | Replay by `execution_key` and status |
| `notifyInCooldown`, `notifyPaused`, `notifyTurnFailure` | — | 30 s | 3 | Best-effort |
| `prepareTurn` | `prepared { voice }` \| `turn_failed` | Heartbeat, 10 min | 3 | The user row, summary, snapshot and turn-context rows, `turn_inputs` |
| `llmIteration` | `tools { calls }` \| `continue` \| `final` \| `truncated` \| `degrade { reason }` \| `interrupted` \| `stale` \| `turn_failed` | Heartbeat, 15 min, `WAIT_CANCELLATION_COMPLETED` | 3 | `(turn_id, n)` and the lease |
| `toolCall` | `ok` \| `rejected` \| `error` \| `stale` | Heartbeat, 15 min | 3 for `retry: "safe"` and `"in_settle"`, 1 for `"once"` | The row and lease; the tool's own key |
| `completeIteration` | `continue` \| `degrade { reason }` \| `turn_failed` | 1 min | 5 | The guarded transition |
| `degradedReply` | — | Heartbeat, 5 min | 3 | `apology` set once |
| `finishStream` | `{ sessions }`: per session, `textCovered` and the media it sent | 2 min | 3 | Read-and-close of the process's handles |
| `resolveReplyTargets` | Session ids, parts and `batch` | **Local**, 5 s | 3 | Read |
| `persistTurn` | `persisted { replyMessageId, owedDeliveryIds, stage }` \| `turn_failed` | 30 s | 5 | Complete's replay |
| `deliverToSession`, `failDelivery` | `delivered` \| `skipped { reason }` / `failed`; both `settled { status }` for a row already past `owed`, `gone` for a row deleted with its session | 2 min / 30 s | 5 | `WHERE status = 'owed'` |
| `announceReply` | `announced` \| `unannounced` | 30 s | 5 | Event id `response-ready-<replyMessageId>` |
| `loadTurnFlags` | `{ status, interruptRequested, generation }` | **Local**, 5 s | 3 | Read |
| `pauseTurn` | `paused { generation }` \| `stale` | 30 s | 5 | Guarded transition |
| `resumeTurn` | `resumed` \| `interrupt_requested` \| `stale` | 30 s | 5 | Guarded transition |
| `failTurnAndArm` | `armed` \| `failed` \| `no_turn` \| `settled` \| `superseded` \| `conversation_not_found`; for a `pipeline` turn also what became of the run ([stage-workflow.md → Run ownership](stage-workflow.md#run-ownership)) | 30 s, non-cancellable | Unlimited | The keyed cooldown write ([turn-batching.md → After a failure](turn-batching.md#after-a-failure)) |
| `interruptTurn` | `interrupted` \| `released` \| `terminal { status }` \| `conversation_not_found` | 2 min, non-cancellable | Unlimited | Guarded transitions; keyed closing rows |
| `resumePausedTurn` (`resume-paused-turn`) | `resumed` \| `superseded { by }` \| `rejected { reason }` \| `not_running`; `unreachable` thrown retryable | 30 s | 5 | The update id; the generation check |

**The exit's writes never run out of attempts.** `failTurnAndArm` and `interruptTurn` retry without limit (1 s doubling to 30 s) inside `CancellationScope.nonCancellable`. Each writes in one Postgres transaction and depends on nothing else, and every outcome, a turn already terminal included, is a value, so only a database error or a bug retries. A timed-out attempt running beside its retry is safe: the conversation row lock serialises them. Each transaction opens with `SET LOCAL lock_timeout = '2s'` and `statement_timeout = '5s'`, which free a connection stuck on a lock; they bound neither pool acquisition nor the whole transaction. A database outage holds the turn and its lane until Postgres returns. A bug in the write, or a lock never released, holds them until an operator acts ([Operability](#operability)): `turnControl` refuses an abandon meanwhile, and the lane report and the reconciler run the same Fail, so they hit the same bug. A `finishStream` before the exit that runs out of attempts is logged, and the exit goes on.

**Heartbeats.** A heartbeating activity runs inside `heartbeating` (`src/temporal/heartbeat.ts`) with a 5 s interval and `TURN_HEARTBEAT_TIMEOUT`, set by one rule, the **heartbeat rule**: `TURN_HEARTBEAT_TIMEOUT ≥ max(15 s, 2 × the longest gap between beats)` that the [heartbeat-gap test](#tests) measures on CI's runner. The 15 s floor is permanent. The activities share one Node event loop with attachment parsing and the wasm skill host, and a stall past the timeout is a false timeout: a second `llmIteration` under a larger lease, billed again.

**Local** activities are reads under a second that change nothing.

**Failure kinds.** `provider_unavailable` is retryable, then pauses; `auth` and `billing` are non-retryable and pause; `bad_request` is terminal. A provider's failure is recorded by kind, status and step and rethrown without its message (`provider-failure.ts`), so nothing the provider wrote reaches history or a log.

**Notices.** `notifyInCooldown` sends nothing once its cooldown has lapsed or been replaced, and `notifyPaused` nothing once the turn has left that pause. The pause and failure notices also reach a chat a system move took elsewhere after it asked; the cooldown notice, about no turn, goes to the conversation's active sessions alone. Each is sent once at most ([notices.md](transport/notices.md)).

**`prepareTurn`** runs `prepareTurnView` and writes `turn_inputs` last. It opens no stream, so a turn shows no summarization banner. An open or completed turn whose `turn_inputs` exist returns the stored voice decision; a turn failed, paused, interrupted or past the attempt's generation returns `turn_failed`. A turn whose inbound rows were all deleted before its user row was written fails `rows_deleted`.

- **Every write is keyed or guarded.** The user row is set on `turns.user_message_id` in the transaction that inserts it, and its presence skips transcription and arrival. The summary, the epoch's snapshot, the turn context, rejection marks and `turn_inputs` are written under the conversation's lock, only while the turn is `open` at the attempt's generation and has no `turn_inputs`. A re-run finds what an earlier attempt stored.
- **Every billed call is fenced:** the turn is read unsettled just before speech-to-text, a token count, recall and the summarization call. Two attempts already past the fence can both bill.
- **An attempt that finds its turn settled** stops without logging a failure and returns what the rows hold, or builds again, at most three times (`settle-turn-inputs.ts`). After that it throws for a turn still unsettled.
- **Failures.** Only a failed summarization call falls through to truncation. A summarization model with no usable route, or a voice batch with no speech-to-text configured, is `auth`. A 400 or 413 on the turn's first count marks its attachments rejected; any other `bad_request` doesn't.

**`llmIteration(n, generation)`** makes no provider call for a terminal turn, for an iteration whose outcome is stored, or for a turn asked to stop. Otherwise it claims its lease, rebuilds the view under the pins and iterations `1..n-1`, replays the loop's control state from them (`replayLoopControl`, `agent/loop/control.ts`: repair budgets, Class D's counters, the streamed ledger, the head chain; it takes a gapless prefix of closed iterations with every result settled, a stuck-loop one only last, and throws on anything else), checks the rebuilt prefix against the stored heads ([prompt-caching.md → Head check](prompt-caching.md#head-check-confirmed)), streams the request outside any transaction, stores the outcome under its lease and seals the iteration's stream.

- **A claim the request refused** reads the row again: an earlier attempt's outcome that committed before the request is returned as the verdict, with no provider call, so a final reply still completes. Else `interrupted`.
- **The fence** reads, in its own transaction, the turn `open` and the row `open` under this lease, immediately before each request, its `stream_replay`, and each fallback candidate (`ChatOptions.beforeRequest`). Residual: an SDK's own retries of one candidate's request are not fenced.
- **After a cancellation is seen** the attempt writes, pushes and seals nothing, with one exception: for a turn with an interrupt recorded it stores the fragment it streamed (`recordInterruptedFragment`), as it does when the request refuses its outcome write. `writeUnlessCancelled` checks the signal before and after each write, inside every execution of the transaction; a cancellation during the commit itself commits, and the retry returns the stored outcome.
- **A 400 or 413 on the turn's first iteration** marks its attachments rejected, in the transaction that finds the row under this lease.
- **The truncation notice, then the seal,** happen only after the attempt's own outcome commits. A notice or seal lost to a crash leaves the session to `finishStream`'s [coverage rule](#streaming-and-delivery).

**What re-bills.** An attempt that dies before its outcome commits leaves the row `open`, and its retry sends the request again. Per attempt that is at most two requests, the stream and its `stream_replay`, each possibly through the fallback candidates and the SDK's retries. One turn is bounded by 20 iterations × 3 attempts × 2 such requests, plus `prepareTurn` and `degradedReply` × 3, and by 50 resumes, each re-running the paused activity.

**The NUL rule.** Postgres text and `jsonb` hold no NUL, and replacing one is not one-to-one, so it is replaced only where nothing is keyed on the string (`response-nul.ts`, `util/without-nul.ts`). A NUL in visible text, in a string value of a tool's input, or in a handler's content, rejection or thrown message becomes U+FFFD. One in a tool call's id or name, an object key of its input, a thinking block or the response's metadata makes the response malformed: Class C takes it as `stream_truncation`. The rule runs where a frame enters the attempt, so the pushes, the stored outcome and every later head check read the same value.

**`completeIteration(n)`** settles a `started` call as `unknown`, writes a position with no row as `synthetic` `not_started`, runs Class D (`closeIteration`), and then pushes the iteration's `tool_result` cards from the committed rows. It decides from the rows its write's transaction reads, so a call that settles late is in the decision or raises the `40001` that retries it. A retry pushes the cards again.

**The ending.** `degradedReply`, `finishStream` and `persistTurn` read the turn's end from its rows through `replayTurnEnding`.

- **`degradedReply`** inserts the cap's row when the cap was reached, then synthesizes the apology over the rebuilt view, behind a fence, and stores it once. When the stream shows only what the turn keeps, it appends the apology to the stream; otherwise it takes back what the degraded iteration showed, and final delivery sends the apology. A retry finds the apology and calls no provider, but may append it twice.
- **`finishStream(turn, ending)`** writes nothing in Postgres. It closes the stream key: `complete` finishes each handle, `stopped` and `failed` abort with fixed copy, never an error's text. On `complete` it reports, per session, the media its handle sent and whether its [text is covered](#streaming-and-delivery). A retry gets the first close's report.
- **`persistTurn`** is Complete (`agent/turn/complete-turn.ts`). It writes the kept messages, each assistant row with its request head, a degraded turn's apology, the summed usage and the delivery rows that `planReplyDeliveries` plans: a session is `owed` its text when the stream didn't cover it, or when a medium it misses can still reach it. A head that doesn't extend the one before it heads the rows `diverged`. After the commit it calls `DeliveryRouter.historyChanged`, as the two exits do, so web tabs read history again. Residual: a post-stream degrade stores no response, so its usage is missing from the reply's counts. Last in its transaction it calls `onCompleted`, the one hook for whoever asked for the turn (`TurnCompletionHook`), with the turn and a reader of how its loop ended; an attempt after the commit calls it with `commit: earlier`, and it reads its verdict back and writes nothing. A throw from it completes nothing.

### Pauses

A pausing kind out of attempts pauses the turn. Pause `g` resumes at `min(now + min(60 s · 2^(g−1), 3600 s), deadline)`: one minute doubling to one hour. `deadline` is the turn's `created_at` plus `PAUSE_CEILING` (24 h), carried across continue-as-new. A pausing kind at or past `deadline`, or at `MAX_PAUSES` (50), fails the turn with its reason at once. The ceiling is checked only at pause entry and at each pause wake; a running turn is bounded by its activities' timeouts and the iteration cap.

A pause keeps the turn's rows, and the resumed activity runs at the next generation's leases, so a resumed `llmIteration(n)` claims the same row and replays the iterations before it. The first pause sends one notice ("I can't reach the model right now; I'll answer when it's back"), best-effort. The stream key stays open; `pauseTurn` calls `quietStream`, which takes progress hints such as Telegram's typing indicator off the chat until the resumed turn pushes.

**`/repair` resumes a paused turn.** `repair` (`transport/namespaces/conversations.ts`) clears the cooldown if one is open and, when the held turn is `paused`, records in the same transaction an owed `turn/resume.requested`, id `turn-resume-<turnId>-<generation>`. Its function, `resume-paused-turn`, sends `turnControl { resume_now, generation }`. One request per pause reaches the turn: a later `/repair` in the same pause starts nothing, though its reply says the retry runs now. Out of attempts the resume is dropped and the pause timer resumes the turn.

**What a paused turn blocks.** Its lane and its claim: same-conversation stages, scheduled fires, and settlement and lapse wakes wait, up to a day, and `cogmo turn abandon` is the way out. No later turn starts, so no failure's cooldown is outrun. New messages Defer to it, and its exit owes their settlement wake. A newer message supersedes it only under `interrupt`.

## Failure exit and cooldown ordering

On a terminal kind, the ceiling or an abandon, the workflow runs `finishStream(failed)`, `failTurnAndArm(writeKey: "turn-failed:<execution_key>")`, then `notifyTurnFailure` per the [kind table](#turns), and returns `{ status: "failed", kind }` without throwing, so the lane reports nothing. A `cancelled` exit, which a native cancel reaches unless another exit's write had already started, rethrows the cancellation after its notice; the lane report's Fail of that job then replays the write and sends nothing (`turn-report-kind.ts`).

- **The cooldown is armed before the lane releases**, since it all runs inside the job the lane holds.
- **A turn clears only the cooldown it probed**: Complete clears `WHERE lastErroredAt = probed_cooldown_epoch`; a pause arms nothing.
- **What a transition owes is recorded in its transaction** and drained by the relay or the reconciler: the lapse wake with the Fail that opens a cooldown streak, the settlement wake with every exit, the delivery rows with Complete.

## Streaming and delivery

**Stream key and fence.** `RoutingContext.streamKey` is the turn's `execution_key`. An activity that pushes model text first calls `deliveryRouter.prepareIteration(ctx, { iteration, lease })` (`transport/fenced-streams.ts`).

- A key's operations run one at a time, in arrival order.
- Only an iteration's largest lease opens handles and pushes. A larger lease takes over only once its prepare has opened its handles, so a prepare that throws leaves the smaller one streaming. Every handle is then first sent a `retract` of what it took from the superseded leases; one that fails stays owed and is retried before the handle's next push for the iteration and at its seal, and that iteration's leased pushes to the handle wait for it. Appends and other iterations' pushes don't.
- `seal()`, after the outcome is stored, accepts nothing more for the iteration. The truncation notice, tool cards and the apology are **appends**, which carry no lease, so a retry may append them twice.
- Each adapter call runs under `STREAM_CALL_DEADLINE_MS` (45 s: above Telegram's longest wait between two writes, below `completeIteration`'s 1 min). A handle whose call runs out is quarantined, and the key's queue moves on.
- `closeStream` takes effect when called: queued pushes drop, every handle is ended once, and a later prepare returns `stream_closed`. A repeat close returns the first report. The router keeps the 256 most recently closed keys.
- The fence is in-process. After a restart a late attempt is fenced only by its Postgres writes. Cogmo runs one worker, so every activity runs where the adapters live ([orchestration-temporal.md → Open questions](orchestration-temporal.md#open-questions-and-residuals)).

**Text is covered** for a session when all three hold; any other session gets final delivery:

1. **The handle showed the whole turn** (`isStreamCovered`): linked at iteration 1 to a handle of its own that replaced none, it took every push of each sealed iteration's sealing lease and every append, still shows some content and nothing of an unsealed iteration, was sent no take-back, and closed cleanly.
2. **It showed what produced the reply:** the last iteration is sealed and shown for a final reply, plus the notice for a truncated one, or the apology append for a degraded one. Appends are counted, not named, so another append can stand in for a notice or apology that never reached an open key: that text is then lost to the session. Recording each append's kind would close it; not built.
3. **The streamed ledger equals what the turn kept** (`streamShowsKept`): the same text, and no tool call id shown more often than the kept messages hold it. A `stream_replay` or a degraded iteration fails it when it leaves output the turn didn't keep.

**Final delivery.** `resolveReplyTargets` returns the turn's targets (its inbounds' sessions, [a moved chat's included](transport/sessions.md#replies-follow-a-move-confirmed), the receive-all overlay, broadcast for `scheduled` and `pipeline`) and their parts (`voice` where the voice mode asks and the adapter has `sendVoice`). `persistTurn` records a row per target and part, and `deliverToSession` sends each `owed` one: the text if it wasn't covered, the media the handle didn't send, or the synthesized voice. A part that would reach the chat empty settles `skipped` (`no_text`), or fails the attempt when every outstanding download failed.

**Residuals**

- **A repeated send is a duplicate**, except on Direct, whose feed is keyed on client, address, reply message id and kind. That holds only until the feed's own retention sweep deletes the entry; a later retry adds it again. No other adapter takes an idempotency key, so a `deliverToSession` that sent and died sends again. A crash between storing the final iteration and sealing it, or any take-back, makes the session uncovered, and final delivery repeats the reply. A `voice` row's retry synthesizes, and bills, again.
- **A take-back reaches only what the adapter can edit.** Telegram can't take back text already sent as a finished chunk, or a photo or file a tool sent. It cuts from the end of the buffer by call id, so a provider that repeats an id across iterations makes it cut a kept iteration's text too; the web drops the tab's latest card with that id. Final delivery still sends the full reply below.
- **In another process** a stale attempt's push stays as a stray message.
- **An abandoned call** may still land after its handle is quarantined, so part of the reply can show above the final delivery.
- **The deadline is per call.** An operation that makes several can outlast its activity's timeout.
- **Held memory.** A terminated workflow never closes its key, whose handles stay until the process ends. A Telegram upload that succeeds after its handle ended leaves its sent-media entry likewise.
- A Telegram preview emptied by a take-back is deleted at finish; a failed delete leaves the discarded fragment above the apology.

## Tools under activities

Every call is an activity, and `ToolSpec.retry` sets its attempts: `safe` where a second run returns or converges on the first's effect (a downstream key, an idempotent write, a read), `in_settle` where the handler's only effect is rows in cogmo's Postgres, `once` where neither holds.

`toolCall` (`agent/handle-message/tool-call.ts`) inserts or claims its `started` row, binds the live handler to the frozen table, builds the turn's `Service`, settles the call `rejected` if the [turn's authority](agents.md#turn-authority-confirmed) refuses it, else runs the handler outside any transaction with `ToolCallContext { idempotencyKey, signal, turnId, conversationId, attempt }`, and settles under its lease.

| Write or call | Guard or fence | What a stale or cancelled attempt can still do |
|-|-|-|
| The claim | Guarded: the [tool-call table](#tool-call)'s | Nothing; a `settled` row returns how it settled |
| The handler | Fenced: the turn read `open` and the row `started` under this lease, just before the call | Complete a handler already past its fence; its effect may land, under the call's key |
| The settle | Guarded: the turn `open`; the row `started` under this lease | Nothing. Residual: a cancellation during the commit commits |

- **`in_settle`.** The call's `Service` holds the handler's writes, and the settle transaction writes them, for an `ok` outcome only. They commit with the settled result or not at all. A class is `in_settle` only if every `Service` method its handler calls can be scoped this way.
- **Out of attempts** a `started` position settles `unknown`, one with no row becomes `synthetic` `not_started`, and a settled one keeps its result. A late attempt's effect may land after that; its result does not.
- **The idempotency key** is `<first inbound id>:i<n>:p<position>:<digest>` (`toolCallKey`, `agent/loop.ts`), so a turn re-admitting a failed turn's rows dedups a call that lands at the same coordinates with the same arguments ([turn-batching.md → Failure modes](turn-batching.md#failure-modes)).
- **`signal`** aborts on an operator's abandon or a server timeout. An interrupt does not cancel a running call.

| Tool | Effect | `retry` | Honours `signal` | Downstream key |
|-|-|-|-|-|
| `delegate_coding` | Task, sandbox, PR | `safe` | Before admission | `coding_tasks.idempotency_key` |
| `schedule_task` | Recurring fire | `safe` | Before the insert | `scheduled_tasks.idempotency_key` |
| `start_pipeline` | Run, conversation | `safe` | Before the insert | `pipeline_runs.idempotency_key`; a call with no context opens an unkeyed run |
| Skill tools | Arbitrary | `safe` | Passed to `runner.invoke` | `skill_runs` recovery point |
| `draft_skill` | Skill draft | `safe` | Before the draft | `skill_drafts.idempotency_key` |
| `register_skill` | Deploy | `safe` | Passed to `runner.register` | `no_op` on an unchanged tip |
| `generate_image`, `send_document` | Billed generation, upload | `safe` | Passed to the provider and the upload | A key per attempt ([Generated objects](#generated-objects)). Residual: overlapping attempts both bill |
| `write_file` | Object write | `safe` | Passed to S3 | Idempotent; a write whose current bytes equal its content succeeds without the freshness gate |
| `edit_file` | Object edit | `once` | Passed to S3 | None: a lost attempt reads `unknown`, and the model re-reads |
| `core_memory_update`, `remove_task` | Converging writes | `safe` | No | Idempotent |
| `activate_pipeline` | Posts the preview with its button | `safe` | No | A second run posts it again; both buttons do the same |
| `memory_retain` | `pending_memories` insert | `in_settle` | No | The tool row. A later turn re-admitting a failed turn's rows has new tool rows, so a retain it repeats stages a second row |
| `define_pipeline` | Billed compile, inert version | `safe` | Passed to the compile | None: a stray inert version |
| `web_search`, `web_answer`, `fetch_url`, `memory_recall`, `memory_reflect`, `subagent__*` | Billed reads | `safe` | Passed to `fetch` and `LlmProvider.chat` | None needed |
| MCP tools | Unknown | `once` | Passed to the SDK's request options | None: the contract has no key slot. Within its one attempt, a call that finds the server has ended its session is sent once more on a new one |
| `read_file`, `list_files`, `list_tasks`, `list_pipelines`, `core_memory_read`, `get_current_time` | Reads | `safe` | `read_file`, `list_files` | — |

### Per-process state a restart loses

| State | Where | A worker restart mid-turn |
|-|-|-|
| File-freshness map, keyed `conversationId:path` | `agent/files.ts` `createFileWorkspace` | Emptied: a later edit gets `not_read` and the model re-reads |
| Delivery handles and sent-media sets | `transport/adapters/telegram/adapter.ts`, `transport/adapters/web/index.ts` | The stream resumes in a new message; the session is not covered, so final delivery sends it the reply and the turn's media |
| MCP connection pool | `mcp/client/pool.ts` | Reconnects; every conversation's session, and what the server kept in it, is lost; an in-flight call settles `unknown` |
| Skill workers | `skills/worker-container/pool.ts`, `skills/worker-wasm/pyodide-worker.ts` | The run dies; the keyed retry resumes from its recovery point or reports it lost |
| Resolver, image-adapter, attachment-render and parse memos | `llm/resolver.ts`, `agent/image-tools-loader.ts`, `agent/attachments/attachment-reader.ts`, `agent/tools.ts` | Rebuilt |

## Busy policy and interrupt

`TURN_BUSY_POLICY` ([turn-batching.md → Busy policy](turn-batching.md#busy-policy)) is read by `routeWake`. Under `queue` a window wake Defers to the held turn; under `interrupt` it also records the request. **Authority is the wake's trigger row**: a `user` row still `pending`. Only a held `user` turn is asked to stop, never a scheduled or pipeline one. A scheduled trigger never interrupts; a `user` row in a window whose newest arrival is scheduled does not either, and waits as under `queue`.

The request is `interrupt_wake_id`; the turn's status says what became of it. A request the turn's Complete or Fail beat stays on the terminal row, ignored, and the deferred rows' settlement wake answers the new message.

**Safe points** are `decide`'s, plus a running `llmIteration`, which the workflow cancels with `WAIT_CANCELLATION_COMPLETED` once the request is confirmed. A running tool group is never cancelled. Once `finishStream(complete)` begins, the turn completes.

**A cancelled `llmIteration`** ends one of three ways, and `interruptTurn` reads the row, not the result: its outcome committed first; it stored its fragment (`interrupted`); or it never acknowledged (`open`, closed with an empty fragment). A step that returns `final`, `truncated` or `degrade` anyway ends the turn and the request is ignored; `tools` and `continue` reach a `decide`, which takes the interrupt. A thrown cancellation runs `llmIteration` once more, not interruptible, to read the committed verdict or `interrupted`. An outcome stored after the request is refused, and the attempt keeps what it streamed as the fragment.

**The `interrupting` phase** runs `finishStream(stopped)`, then `interruptTurn`, non-cancellable and retried without limit. It rebuilds the view, reading no attachment (every ref renders as a placeholder, which changes no kept row's head), then in one transaction takes the conversation write and the turn `FOR UPDATE`, closes the iterations, inserts the kept messages and transitions the turn. A user row or `turn_inputs` that appeared since its first read returns it to the rebuild, at most three times.

- **No user row:** Fail as `released`; the settlement wake admits the turn's own and deferred rows with the new message.
- **User row:** `interrupted`, with the kept transcript: the completed iterations as `persistTurn` writes them, the closed ones, and the closing copy ("Stopped to read your new message."), a text block tagged `interrupt_notice`. The copy is the last block of a last assistant row, else a row of its own, since no adapter merges two consecutive assistant rows. A reply that committed before the request is kept; a `degraded` last iteration's output is not, and no apology is written. The row with the copy is the turn's `reply_message_id`, and the turn's rows are `answered`. The tag is not a prompt tag, so the web history and the Observer show it. The next turn's request is the stored transcript ([prompt-caching.md → Append-only Transcript](prompt-caching.md#append-only-transcript-confirmed)). A turn with no `turn_inputs` yet, stopped in `prepareTurn` after its user row, has no view to rebuild: its closing row takes the user row's profile and model, no request head and 0 output tokens.

A stopped turn reads and writes no cooldown, and `released` owes no notice. The lane report can't write `released`, since `TURN_FAIL_KINDS` leaves it out. Residual: a turn interrupted at its first pause has already sent the pause notice.

## The lane report

`report-turn-failure` runs on `flow/function.failed` for `handle-message`, one at a time per conversation. Its activity `reportTurnFailure` (30 s, 5 attempts) runs behind the conversation write:

| Report `reason` | Turn by `execution_key` | Does |
|-|-|-|
| `failed`, `timed_out`, `lane_error` | Held | Fail with the failure's type if it is a Fail kind, else `internal`, write key `failed:<jobId>`; notice |
| `terminated` | Held | Fail `terminated`; notice |
| `cancelled` | Failed `cancelled` by the workflow's cancel exit | Fail replays it as `failed`; no notice: the exit sent it |
| `failed`, `timed_out`, `lane_error` | None | Notice; the rows stay `pending` for the next arrival |
| `cancelled`, `terminated` | None | Nothing: no turn was opened to notify about |
| any | Terminal | Logs |

The workflow's own Fail never runs out of attempts, so a report fails a held turn only for a bug in workflow code or a termination. Residual: a report that runs out of attempts, or never runs because its lane was cancelled, leaves the turn to the reconciler, which arms no cooldown and sends no notice.

## Stranded work and the reconciler

A job the lane or the dispatcher accepted is reported when it fails, so it strands work only when an operator terminates it, its lane, or an unlaned run, or when a report itself fails. The reconciler re-drives what a domain row proves owed; the rest is a residual with an operator action:

| Stranded | Proof | Recovery |
|-|-|-|
| A held turn whose workflow is closed or unknown | `turns.status` | The reconciler fails it `abandoned`; its settlement wake admits its own and deferred rows |
| A settlement wake never admitted | A terminal turn with `settlement_wake = 'owed'`, no held turn in its conversation | The reconciler records the wake again, id `turn-settled-<turnId>:redrive`, and moves `settlement_wake` to `redriven` in the same transaction, so once per turn. Consume takes `owed` or `redriven`, so whichever wake comes second is a no-op. Residual: a re-drive lost in turn waits for the next arrival or `cogmo turn wake` |
| An `owed` delivery row whose owner is closed, or was lost before the current [handover](temporal-rebuild.md#what-else-recovers) | `reply_deliveries.status`, `owner_workflow_id` | The reconciler runs `deliverToSession`, then `failDelivery` if it runs out |
| A window `turn/wake` accepted and never admitted; a `route-wake` run terminated or out of attempts | None that separates it from rows waiting by design | Residual: the next arrival, or `cogmo turn wake <conversation-id>` |
| A stage cursor or a parked gate with no job | [stage-workflow.md → Failure modes](stage-workflow.md#failure-modes) | Residual: `cogmo pipeline resume` |

**The reconciler** is a Schedule, `turn-reconcile`, every 5 minutes ([turn-batching.md → The reconciler](turn-batching.md#the-reconciler-confirmed)). Each scan returns at most 50 rows, oldest first, reading past those it leaves alone; settlements go before abandons. It acts on a row whose owner the server reports closed for more than 15 minutes. For an owner the server doesn't know: a held turn is abandoned; a settlement wake is re-driven once its row is 15 minutes old; a delivery is sent only when its row predates the current handover, and left otherwise. When an abandoned turn was a pipeline stage's, its run fails and the reconciler sends the run's notice, best-effort. A closed owner's `deliverToSession` can still be running, so its send and the reconciler's can both land.

**After a [handover](temporal-rebuild.md#the-steps)** the boot does the first two rows itself: every held chat turn is abandoned, and every wake still `owed` or `redriven` is recorded again.

**`cogmo turn wake <conversation-id>`** records an owed `inbound/ready` with a null trigger, id `operator-wake-<minted id>`. It is routed like any window wake: it Defers to a held turn without an interrupt request or a pause notice, or forwards to admission, which takes every pending chat row and, in a cooldown, sends no notice. With no pending row it records nothing and says so.



## Cutover and deploys

No `turns` row is open when a 2.x database is [cut over](orchestration-temporal.md#cutover-proposed), so no turn crosses engines.

A deploy replays open workflows on the new code. A change to the commands a workflow issues goes behind `patched()`. The row schemas (`FrozenTurnInputsSchema`, `TurnIterationOutcomeSchema`, `TurnToolOutcomeSchema`, `StageCheckpointSchema`) and every activity's arguments and results change additively ([temporal.md → Versioning](../.agents/rules/temporal.md#versioning)). A lost or restored database is [temporal-rebuild.md](temporal-rebuild.md)'s: a held chat turn is abandoned and its rows admitted again.

## Failure modes

The general cases follow from the rules above. **A committed result that is lost** is replayed: every activity returns its committed verdict. **A late attempt** reads the turn terminal, or a larger lease, and writes nothing; what it can still do is finish a provider call, an effect or a push already past its fence. **A crash before a commit** leaves the earlier state, and the retry repeats the work.

The rest, by where they happen:

**Routing and admission**

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| `route-wake` terminated, or out of attempts | Nothing, or a request | [Stranded work](#stranded-work-and-the-reconciler); a recorded request is read at the turn's next safe point |
| `routeWake` recorded a request, result lost; or retried after the turn exited | The request | The retry finds the wake on `uq_turns_interrupt_wake` first, so it never targets a newer turn |
| `admitTurn` commits, result lost on the last attempt | Turn `open` | The workflow runs Fail by `execution_key` |
| The workflow dies before admission | No turn | Notice; rows `pending` for the next arrival |
| A duplicate `turn/wake` after retention | A terminal turn | Replay returns `settled` |
| Two wakes at once | One turn | The second Defers, and the first turn's exit wakes its rows |
| An `admitTurn` attempt that timed out admits rows after its retry returned `none` | Turn `open`, no workflow running it | The reconciler abandons it and its settlement wake admits the rows again. Residual under a native cancel: the report's Fail sends no notice; the rows wait for the next arrival |

**Preparation**

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| `prepareTurn` dies after the user row | User row | The retry skips transcription and freezes afresh. Residual: its recall query lacks the voice transcripts |
| It dies after its summarization call | The rows committed so far | The retry loads under a stored summary. Residual: the call is re-billed when no summary was stored |
| It retries after the profile, model or tools changed | The earlier attempt's user row, epoch and turn context | The turn runs the retry's model and tools under them. Residual: the next turn opens a `configuration` epoch |
| Two attempts overlap | One summary per cutoff, one `turn_inputs` | Residual: both can bill the summary; when their texts differ, the next turn fails its head check once and opens a `prefix_violation` epoch |
| An attempt superseded at each of three builds | No `turn_inputs` | It throws, an internal failure. Reachable only by sustained overlap, a `/compact` at the same cutoff, or a rejection before each freeze |
| An attachment the turn sent is marked rejected after its view loaded | The mark | Before the freeze, the view is built again. After it, `rebuildTurnView` reads marks live, so later requests render a placeholder. Residual: the stored heads' check then fails for the turn, counted once |

**Iterations and tools**

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| Inside `llmIteration`, before the outcome commits | `open` | The retry claims a larger lease and re-bills, within [What re-bills](#activities) |
| Between `toolCall`'s `started` row and `settled`, a worker death included | `started` | Heartbeat timeout, then a `safe` tool runs again with the same key, an `in_settle` one runs again and commits its rows only with the settle, and a `once` tool settles `unknown` |
| An event-loop stall longer than `TURN_HEARTBEAT_TIMEOUT` | Two leases | A false timeout: the larger lease re-runs and re-bills. It shows as a large `maxBeatGapMs` ([Operability](#operability)) |
| `llmIteration` dies between its outcome and the truncation notice or the seal | Outcome stored, iteration unsealed | The retry returns the verdict and neither appends nor seals; the coverage rule decides final delivery |
| A stream broken after frames were pushed, then repaired by `stream_replay` | The replay's outcome; `emitted` holds both attempts' output | The first attempt's text and cards stay on screen, a card possibly for a call that never runs; the session gets final delivery |
| `completeIteration` dies before its cards are all pushed | Closed | The retry pushes them again |

**Pauses and controls**

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| `loadTurnFlags`, `pauseTurn` or `resumeTurn` out of attempts at a pause (a Postgres outage) | `failed` (`internal` or `timed_out`), before the ceiling | Residual: the pause wait runs outside `pausable`, so an outage longer than their attempts fails the turn |
| A `notifyPaused` attempt dies around its send | `paused` | The retry sends nothing. Residual: the notice can be lost ([notices.md](transport/notices.md)) |
| The workflow terminated while paused | `paused`, its owner closed | The lane report fails it `terminated`, with a notice, its rows waiting for the next arrival. If the report never ran, the reconciler abandons it after 15 minutes, and its rows are admitted again |
| The workflow fails while paused (a bug) | `paused` | The lane report's Fail takes `paused` |
| A paused turn in a web tab | The tab's turn still running | Residual: no pause notice, since `notifyTurn` skips the web adapter |
| A paused turn across a restart or deploy | `paused`, its timer on the server | `deadline` is carried; the resumed activity opens a new stream handle |
| `resumePausedTurn` out of attempts, or a second `/repair` within one pause | `paused` | The pause timer resumes the turn; the user's retry-now is lost, though the second reply says it runs now |
| A `resume_now` while `pauseTurn` runs, or any control during a continue-as-new or the return | Unchanged | Rejected `phase`, and resent |
| Two controls and the timer at once | One decision | `decide`'s precedence; the loser is answered `superseded` |
| An abandon racing another Fail | `failed`, the first writer's kind | Fail returns `settled`, and the abandon is answered `superseded { by: "failed" }` |

**Interrupts**

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| A lost signal, or one to a workflow that has closed | The request | The next safe point or the pause timer reads it; on a terminal turn the settlement wake answers the deferred rows |
| An outcome committing while `llmIteration` is cancelled | The outcome | The rows decide: `awaiting_tools` closes its calls `not_started`, a `final` completes |
| A claim or an outcome after the request | The request | Its `FOR SHARE` read of the turn conflicts with the request's update, so it writes nothing, or it committed first and the exit's snapshot holds it |
| A request commits after a pause wake chose a resume | The request | `resumeTurn` refuses it, and the paused decision is taken again |
| A confirmed interrupt whose cancel is never acknowledged | Paused, then the interrupt | The heartbeat timeout reads as `timed_out`. Residual: one pause notice before the stop |
| A dead `llmIteration` attempt after `interruptTurn` | `interrupted` | Residual: what it streamed is on screen and not in the transcript |
| `llmIteration` commits a reply, its worker dies before reporting, and a request arrives before or during the pause | `paused`, then `interrupted` | `interruptTurn` keeps the reply with the closing copy. Residual: no `reply_deliveries` row is planned for a stopped turn, so a channel without streaming shows nothing of it; the next turn answers |
| Object storage unreachable during `interruptTurn` | The exit commits | It reads Postgres only |
| A native cancel during `finishStream(stopped)` | `failed` (`cancelled`) | The exit's rule, though a request is recorded; once `interruptTurn` has started, `interrupted` stands |

**Exits and delivery**

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| `failTurnAndArm` or `interruptTurn` meets a database outage, a bug, a lock never released or a statement always past its timeout | Held turn, the workflow `failing` or `interrupting` | Retried without limit. Residual: the lane is held until the cause is fixed |
| The workflow fails before its Fail, or is terminated | Held turn | The lane report, or the reconciler |
| A termination around the cancel exit's Fail or its notice | `failed` (`cancelled`) | Residual: no notice |
| The workflow terminated after `persistTurn` | Deliveries `owed` | The reconciler, after 15 minutes |
| `deliverToSession` sent, then died | `owed` | Residual: the session gets the reply twice, except on Direct while its feed still holds the entry |
| A delivery out of attempts | `failed` (`out_of_attempts`) | The transcript holds the reply |
| An `owed` delivery past retention, its owner closed or unknown | Row deleted | Residual: the reply is lost to that session; the transcript holds it |
| A system move takes the chat elsewhere while its turn runs | Unchanged | Streams, deliveries and notices follow the chat ([sessions.md → Replies follow a move](transport/sessions.md#replies-follow-a-move-confirmed)) |
| The user leaves the chat while its turn runs | Unchanged | The iteration streaming to it runs to its end; later ones skip it, and its owed row settles `skipped` (`refused`) |

## Operability

**Every activity attempt logs one line when it starts and one when it ends**, for every activity the worker runs. The interceptor `logActivityAttempts` (`src/temporal/attempt-log.ts`) sits outside `scrubActivityFailures`, so the end line reads the scrubbed failure history records; the scrub interceptor's own `activity failed` line adds the error's class, codes and stack frames. Turn activities add their keys through `turnAttemptKeys` (`attempt-keys.ts`), since `src/temporal/` doesn't read domain arguments. Logging never changes how an attempt runs. An extractor is synchronous, total and doesn't mutate the arguments, which it gets uncopied. The interceptor takes only the keys in the table and checks each: a UUID for the two ids, a non-negative integer for the rest.

| Field | Line | Value |
|-|-|-|
| `msg` | Both | `activity attempt started`, `activity attempt ended` |
| `activityType`, `activityId`, `attempt`, `workflowType`, `runId` | Both | The workflow id is left off: it holds whatever its event's emitter keyed on. A visibility query on `RunId` finds the execution |
| `turnId`, `conversationId`, `generation`, `iteration`, `position`, `lease` | Both, turn activities | The ones `TURN_ACTIVITY_KEYS` names for the activity. `lease` is on the leased activities and `interruptTurn` |
| `keys: extractor_failed`, `context: read_failed` | Both | Ids are missing for that reason, not because they don't apply |
| `settled` | End | `returned` or `failed` |
| `cancellation` | End, once the signal has aborted | `timed_out`, `worker_shutdown`, `reset`, `paused`, `cancelled`, `not_found` or `unknown` |
| `outcome` | End, `returned` | The kind of the result, if it has one |
| `failureType`, `retryable` | End, `failed` | The scrubbed failure's type; `other` for any other throw |
| `durationMs` | End | Since the start line |
| `beats`, `maxBeatGapMs` | End, heartbeating activities | The count of beats and the longest gap, the last beat to settlement included |

A killed process writes no end line. **No content:** a line holds ids, kinds, counts and durations. `outcome` and `failureType` are recorded only when they match `^[a-z][a-z_]{0,63}$`, else `other`. That limits a value's shape, not its content, so an activity must not put user text in a kind.

| Seen | Means | Check next |
|-|-|-|
| A start line with no end line, then the next attempt's start | The worker died, or the attempt timed out and runs on beside its retry | The process's exit and restart; a later end line for the first attempt says it ran on |
| A start line with no end line and no retry | Still running, its event loop blocked, the worker dead with the attempts spent, or the workflow closed | The workflow's status and `turnStateQuery`; the server's pending activity and its `lastHeartbeatTime` |
| `cancellation: timed_out` | A heartbeat timeout, a start-to-close expiry, or a lost link to the server | `durationMs` against the activity's timeouts; `maxBeatGapMs` near half `heartbeatTimeout` points to event-loop stalls |
| Two `llmIteration` start lines for one `turnId` and `iteration` at different leases | Another attempt of the iteration; each may have been billed | The first attempt's end line; the provider's usage |
| An end line after the next attempt's start line | The attempt outlived its timeout or cancellation | Its `durationMs` and `cancellation` |
| `failTurnAndArm` or `interruptTurn` settling `failed` attempt after attempt | A bug in the write, or a persistent database condition | The `activity failed` line; the database's lock waits and running statements |
| `cancellation: cancelled` on `llmIteration`, then `interruptTurn` or `failTurnAndArm` | An interrupt, or an abandon | `interrupt_wake_id` and `failure_kind` on the turn |
| `worker_shutdown` | A deploy or restart stopped the attempt | Whether a retry started on the next process |
| `not_found` | The attempt's workflow closed or reset, or the attempt was superseded | The workflow's status and history |
| No line for a held turn for minutes | Paused, waiting on a timer or a control, queued in its lane, or no worker polling | `turnStateQuery` and `laneStateQuery`; the worker's pollers |

## Tests

Unit tests over PGlite cover every transition and CHECK of the tables above, each use case beside its file, `decide` and `decidePaused`, the NUL rule, and the replay of loop state from rows against the in-memory loop. What needs a server or the real driver:

| Test | Covers |
|-|-|
| `agent/handle-message.integration.test.ts` | The workflow over fake activities: pauses, controls, the interrupt at each phase, exits whose `finishStream` runs out of attempts |
| `test/turn-faults.integration.test.ts` | The full turn through worker shutdowns mid-stream and mid-tool, a silent attempt, an interrupt and a refusal, with no content in any history |
| `agent/turn/fail-turn.integration.test.ts`, `stop-turn.integration.test.ts`, `admit-wake.integration.test.ts` | The exit's writes through a database outage and a held lock; late writes racing Fail; and admission, Defer, Complete and Fail racing each other, through `40001` on the real driver |
| `agent/turn-reconcile.integration.test.ts`, `agent/turn-retention.integration.test.ts` | Each scan and sweep, by owner state and age |
| `agent/handle-message/heartbeat-gap.integration.test.ts` | The heartbeat rule, below |
| `temporal/flow/replay.test.ts` | One history per path: a plain turn, tools, a pause, an interrupt, a failure, routing |

**The heartbeat-gap test** overlaps the three heaviest workloads on one worker: a `prepareTurn` normalising an arrival of maximum-size attachments, an `llmIteration` at iteration 20 rendering attachments of that size to base64, and a `toolCall` running a wasm-tier skill that calls `ctx` repeatedly. It reads every attempt's `maxBeatGapMs`, prints the largest, and fails once twice that passes `TURN_HEARTBEAT_TIMEOUT`.

Not covered: a second lane job meeting the cooldown a failing turn armed, and a worker process killed mid-tool.

## Rejected

- **`memory_retain` as `once`:** a crash between the insert and the settle stages a duplicate memory. **A key on the `pending_memories` row** dedups only until the Observer's next drain deletes the row.
- **A 1-hour pause ceiling, then Fail:** the lapse wake's retry starts the turn from scratch, losing its progress through any longer outage.
- **An abandoned turn's own rows retried at once:** an operator abandons a turn because retrying it isn't working. `cancelled` and `terminated` follow `operator`.
- **Interrupt authority by the window's membership:** it needs a record of what each window saw.
- **At-most-once delivery** (the row `sending` before the send): it loses a reply silently where at-least-once repeats it visibly.
- **A stage turn with rows of its own:** see [stage-workflow.md](stage-workflow.md#decision-the-stage-turn-is-a-turn). **As one activity:** a retry re-bills every iteration and repeats every `once` effect from before the crash. **With tool rows keyed by the call's digest alone:** every iteration re-bills, and a `once` call displaced from its position leaves its effect unreported.
