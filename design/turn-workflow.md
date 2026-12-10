# The Turn on Temporal `[proposed]`

Slice 6 of [orchestration-temporal.md](orchestration-temporal.md#migration-plan-proposed): `handle-message` and `pipeline-stage-runner` as Temporal workflows. Batching, admission, the cooldown and the busy policy are [turn-batching.md](turn-batching.md)'s; the loop's repairs and degrades are [agent-resilience.md](agent-resilience.md)'s; the byte-stable prefix is [prompt-caching.md](prompt-caching.md)'s; recording an event with the transaction that owes it is [owed-events.md](owed-events.md)'s. This doc says how the turn runs on Temporal and what it stores. Paths are under `apps/server/src/`.

**History holds ids, kinds, counts and statuses only.** No message text, model output, tool argument or result, memory content, path from user content, pipeline name, stage slug or error text reaches a workflow id, a workflow argument, an activity argument or result, a signal, an update, a query result, an emitted event or a failure detail. Content lives in Postgres and object storage and is loaded by id. Failures pass through `scrubActivityFailures` ([orchestration-temporal.md → Errors](orchestration-temporal.md#errors)).

## Temporal behaviour relied on

| Claim | Source |
|-|-|
| An activity learns of cancellation only by heartbeating; the SDK throttles heartbeats to 80% of `heartbeatTimeout`; `cancellationSignal` is an `AbortSignal` | [activity.Context](https://typescript.temporal.io/api/classes/activity.Context), [Detecting activity failures](https://docs.temporal.io/encyclopedia/detecting-activity-failures) |
| A timed-out attempt keeps running on its worker until it sees cancellation, and its retry can run beside it | [Detecting activity failures](https://docs.temporal.io/encyclopedia/detecting-activity-failures) |
| Without a heartbeat timeout a dead worker shows only at `startToCloseTimeout`; set the heartbeat timeout 2–3× the interval | [Long-running activity](https://docs.temporal.io/design-patterns/long-running-activity) |
| `TRY_CANCEL` is the default activity cancellation type; `WAIT_CANCELLATION_COMPLETED` holds the call until the activity acknowledges; `CancellationScope.nonCancellable` shields its activities | [Cancellation](https://docs.temporal.io/develop/typescript/cancellation) |
| Retry defaults: 1 s initial, coefficient 2, max 100× initial, unlimited attempts | [Retry policies](https://docs.temporal.io/encyclopedia/retry-policies) |
| A local activity is at-least-once and reruns if the workflow task fails before its marker; it can't heartbeat; it should finish in seconds; signals wait for it | [Local activities](https://docs.temporal.io/local-activity) |
| Payloads: 2 MB error, 512 KB warning; 4 MB per gRPC message and per history transaction | [Self-hosted defaults](https://docs.temporal.io/self-hosted-guide/defaults), [Blob size limit](https://docs.temporal.io/troubleshooting/blob-size-limit-error) |
| History: warning at 10,240 events or 10 MB, termination at 51,200 or 50 MB; `continueAsNewSuggested`, `historyLength`, `historySize` | [Self-hosted defaults](https://docs.temporal.io/self-hosted-guide/defaults), [WorkflowInfo](https://typescript.temporal.io/api/interfaces/workflow.WorkflowInfo) |
| Wait for handlers before continue-as-new; never continue as new in a handler | [Continue-as-new](https://docs.temporal.io/develop/typescript/continue-as-new) |
| A child that continues as new is one execution to its parent | [Child workflows](https://docs.temporal.io/child-workflows) |
| A workflow signals another through `getExternalWorkflowHandle`; it can't send an update; query handlers don't mutate; update validators are synchronous and reject by throwing | [Message passing](https://docs.temporal.io/develop/typescript/message-passing) |
| 2,000 pending activities per run, 500 recommended | [Self-hosted defaults](https://docs.temporal.io/self-hosted-guide/defaults) |
| `patched()` and `deprecatePatch()`; `runReplayHistory` and `runReplayHistories` | [Versioning](https://docs.temporal.io/develop/typescript/versioning), [Testing](https://docs.temporal.io/develop/typescript/testing-suite) |
| Activities may run more than once and should be idempotent | [Activity definition](https://docs.temporal.io/activity-definition) |

## Units

| Unit | Durable id | Storage |
|-|-|-|
| A wake's routing | The `inbound/ready` event id | Its writes: a Defer, an interrupt request, or an owed `turn/wake` |
| A turn | `turns.execution_key`, the turn workflow's id: the lane job id, `handle-message:<turn/wake event id>`, hashed as the dispatcher hashes it ([Surface](orchestration-temporal.md#surface)) | `turns`, one row |
| A turn's frozen inputs | `turn_id` | `turn_inputs` |
| An iteration | `(turn_id, iteration)`: the workflow's loop counter, replayed from history and carried across continue-as-new | `turn_iterations` |
| An iteration's attempt | `turn_iterations.attempt`, claimed by each `llmIteration` attempt | The same row |
| A tool call | `(turn_id, iteration, position)`: the call's index among the iteration's `tool_use` blocks; its attempt in `attempt` | `turn_tool_results` |
| An interrupt request | The requesting wake's `inbound/ready` event id | `turns.interrupt_wake_id` |
| A pause | `(turn_id, pauses)`: the turn's pause count, the generation every control names | `turns.pauses` |
| A reply's delivery to a session | `(reply_message_id, session_id, part)` | `reply_deliveries` |
| A stage execution | The run cursor `(run_id, stage_index, iteration)` | `pipeline_runs` |

A turn of rows a failed turn released is a new turn, with its own rows and user row ([turn-batching.md → What reads the turn](turn-batching.md#what-reads-the-turn)).

## Storage

Every table has `id` (UUIDv7) and `created_at`. The turn tables are in `agent/store/` (`schema/turns.ts`), `reply_deliveries` in `transport/store/`.

### `turns`: what slice 6 adds

```sql
turn_status            += 'paused', 'interrupted'
turn_failure_kind      += 'bad_request', 'auth', 'billing', 'provider_unavailable', 'timed_out',
                          'cancelled', 'terminated', 'released', 'operator'
turn_pause_reason AS ENUM ('auth', 'billing', 'provider_unavailable', 'timed_out');

turns.pause_reason      turn_pause_reason      -- set exactly in paused
turns.pauses            integer NOT NULL       -- pauses so far; Admit writes 0; the migration backfills 0
turns.interrupt_wake_id text                   -- the wake that asked the turn to stop; set once, never cleared
UNIQUE INDEX uq_turns_interrupt_wake (interrupt_wake_id) WHERE interrupt_wake_id IS NOT NULL
UNIQUE INDEX uq_turns_open (conversation_id) WHERE status IN ('open', 'paused')       -- widened
CHECK chk_turns_pauses:        pauses >= 0
CHECK chk_turns_pause_reason:  (status IN ('paused')) = (pause_reason IS NOT NULL)
CHECK chk_turns_interrupt:     interrupt_wake_id IS NULL OR batch_source = 'user'
CHECK chk_turns_interrupted:   status NOT IN ('interrupted') OR interrupt_wake_id IS NOT NULL
CHECK chk_turns_released:      failure_kind IS DISTINCT FROM 'released'
                                 OR (interrupt_wake_id IS NOT NULL AND user_message_id IS NULL)
CHECK chk_turns_reply:         (status IN ('completed', 'interrupted')) = (reply_message_id IS NOT NULL)       -- widened
CHECK chk_turns_user_message:  status NOT IN ('completed', 'interrupted') OR user_message_id IS NOT NULL     -- widened
CHECK chk_turns_settlement_wake: (settlement_wake <> 'none') =
        ((status IN ('completed', 'interrupted') AND cardinality(deferred_ids) > 0)
         OR (status IN ('failed') AND failure_kind IN ('abandoned', 'released')))                          -- widened
```

`execution_key` keeps its name and holds the workflow id. `created_at` is the claim's time and the pause clock's origin. The enum values are added in one migration and the columns and widened CHECKs in the next ([architecture-rules.md](../.agents/rules/architecture-rules.md): an `ADD VALUE` used in the same transaction fails), generated in two `pnpm db:generate` passes.

| Failure kind | Arms the cooldown | `causeClass` | Settlement wake | Notice | Written by |
|-|-|-|-|-|-|
| `internal` | Yes | `bug` | None | Failure | The workflow's Fail; the lane report |
| `bad_request` | Yes | `B` | None | Failure | The workflow's Fail |
| `auth`, `billing` | Yes | `B` | None | Failure | The workflow, at the pause ceiling |
| `provider_unavailable`, `timed_out` | Yes | `A` | None | Failure | The workflow, at the pause ceiling |
| `abandoned` | No | — | Own and deferred rows | None | The [reconciler](#the-lane-report-and-the-reconciler) |
| `cancelled`, `terminated` | No | — | None | Failure | The workflow on a native cancel; the lane report |
| `released` | No | — | Own and deferred rows | None | `interruptTurn` before the user row |
| `operator` | No | — | None | Failure | An operator's [abandon](#operator-controls) |
| `rows_deleted` | No | — | None | None | Admission replay, unchanged |

`causeClass` is `conversation/cooldown/entered`'s ([agent-resilience.md](agent-resilience.md)), derived from the kind; `deriveCauseClass(errorClass)` goes with `conversation/errored`.

### `turn_inputs`

| Column | Type | |
|-|-|-|
| `turn_id` | UUID FK `turns.id`, NOT NULL, UNIQUE | |
| `inputs` | JSONB NOT NULL, `FrozenTurnInputsSchema` | The snapshot (profile, model, summarization model), the frozen tool table as text, voice mode, batch-delivery flag, core-memory scope, model limits, last-token count, and the view's pins: the compaction cutoff, the attachment cutoff, the system-prompt epoch and the turn-context row id |

Insert-once through `ON CONFLICT (turn_id) DO UPDATE` with a no-op SET, returning the stored row. Never updated.

### `turn_iterations`

| Column | Type | |
|-|-|-|
| `turn_id` | UUID FK `turns.id`, NOT NULL | |
| `iteration` | integer NOT NULL, `CHECK (iteration >= 1)` | UNIQUE `(turn_id, iteration)` |
| `attempt` | integer NOT NULL, `CHECK (attempt >= 1)` | The attempt that last claimed the row; only it may write the outcome |
| `status` | `turn_iteration_status` NOT NULL: `open`, `awaiting_tools`, `completed`, `degraded`, `interrupted`, `failed` | |
| `outcome` | JSONB, `TurnIterationOutcomeSchema`, discriminated on `kind` | `drained`: content blocks (tool inputs canonical), stop reason, model, usage, `repaired`, the `emitted` ledger, the request head, reported transformations, the post-stream verdict (`tools`, `final`, `truncated`, `continue`) and the synthetic messages a repair added. `partial`: the `emitted` ledger the attempt checkpointed, and the head if a request was sent |
| `degrade_reason` | `turn_degrade_reason`: `empty_end_turn`, `stream_truncation`, `refusal`, `context_overflow`, `max_tokens`, `stuck_loop`, `stuck_loop_cumulative`, `iteration_cap` | |
| `apology` | text | Written once, by `degradedReply` |

```sql
CHECK chk_turn_iterations_outcome: CASE status
  WHEN 'open'           THEN outcome IS NULL
  WHEN 'awaiting_tools' THEN outcome->>'kind' = 'drained'
  WHEN 'completed'      THEN outcome->>'kind' = 'drained'
  WHEN 'degraded'       THEN outcome->>'kind' =
                             CASE WHEN degrade_reason IN ('stuck_loop', 'stuck_loop_cumulative') THEN 'drained' ELSE 'partial' END
  WHEN 'interrupted'    THEN outcome->>'kind' = 'partial'
  ELSE TRUE END                                                    -- failed keeps what it held
CHECK chk_turn_iterations_degrade: (status IN ('degraded')) = (degrade_reason IS NOT NULL)
CHECK chk_turn_iterations_apology: apology IS NULL OR status IN ('degraded')
```

Immutable but for its transitions, the attempt claim and the one `apology` write.

### `turn_tool_results`

| Column | Type | |
|-|-|-|
| `turn_id`, `iteration` | FK `(turn_id, iteration)` → `turn_iterations`, NOT NULL | |
| `position` | integer NOT NULL, `CHECK (position >= 0)` | UNIQUE `(turn_id, iteration, position)` |
| `attempt` | integer NOT NULL, `CHECK (attempt >= 1)` | The `toolCall` attempt that last claimed the row |
| `tool_use_id`, `tool_name` | text NOT NULL | From the stored content, for pairing and Class D |
| `status` | `turn_tool_result_status` NOT NULL: `started`, `settled`, `synthetic` | |
| `outcome` | JSONB, `TurnToolOutcomeSchema`, discriminated on `kind`: `ok { content }`, `rejected { message }`, `error { message }`, `unknown`, `synthetic { content }` | `unknown`: no attempt settled, so the effect may or may not have happened; the model is told so |
| `synthetic_reason` | `turn_tool_synthetic_reason`: `volume_nudge`, `cut_off`, `unknown_tool`, `not_started`, `call_cap` | |

```sql
CHECK chk_turn_tool_results_outcome: CASE status
  WHEN 'started'   THEN outcome IS NULL
  WHEN 'settled'   THEN outcome->>'kind' IN ('ok', 'rejected', 'error', 'unknown')
  WHEN 'synthetic' THEN outcome->>'kind' = 'synthetic' END
CHECK chk_turn_tool_results_synthetic: (status IN ('synthetic')) = (synthetic_reason IS NOT NULL)
```

The `started` row is the durable tool-start marker: written before the handler runs, so a call whose effect may have committed is never recorded as not started.

### `reply_deliveries`

One row per reply, session and part: the obligation to deliver, recorded in the transaction that persists the reply.

| Column | Type | |
|-|-|-|
| `reply_message_id` | UUID FK `messages.id`, NOT NULL | UNIQUE `(reply_message_id, session_id, part)` |
| `conversation_id` | UUID FK `conversations.id`, NOT NULL | |
| `session_id` | UUID FK `channel_sessions.id` ON DELETE CASCADE, NOT NULL | |
| `part` | `reply_delivery_part` NOT NULL: `text` (the reply and the turn's generated media), `voice` | |
| `status` | `reply_delivery_status` NOT NULL: `owed`, `streamed`, `delivered`, `skipped`, `failed` | |
| `reason` | `reply_delivery_reason`: `refused` (the adapter refused the session), `no_text` (a degraded stage), `out_of_attempts` | `(status IN ('skipped', 'failed')) = (reason IS NOT NULL)` |

`INDEX reply_deliveries_owed_idx ON (created_at) WHERE status = 'owed'`, for the [reconciler](#the-lane-report-and-the-reconciler) and the stage's origin wait. Rows are written once and transition once.

### `pipeline_runs`: what slice 6 adds

| Column | Type | |
|-|-|-|
| `stage_index` | integer NOT NULL, `CHECK (stage_index >= 0)` | The position of `current_stage` in the pinned definition, written with it; the migration backfills it from the definition |
| `stage_checkpoint` | JSONB, `StageCheckpointSchema`: `{ stageIndex, iteration, outcome: "replied" \| "degraded" \| "truncated", replyMessageId, artifact? }` | The current stage's committed turn. `CHECK (stage_checkpoint IS NULL OR status = 'running')`; cleared by the transition that moves the cursor |

`chk_pipeline_runs_parked_gate_unclaimed` compares the claim's gate key with `id || ':' || stage_index || ':' || iteration`.

### Retention

A Schedule, `turn-retention` (hourly), deletes the turn child rows (`turn_inputs`, `turn_iterations`, `turn_tool_results`) of each terminal turn older than the namespace's retention, and of each turn the reconciler failed, and `reply_deliveries` rows past `owed` older than that. `turns` rows are kept: once a batch's rows are released, the row is the only record of its membership.

## States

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

| From | To | By | Guard | Writes, one transaction behind the conversation write |
|-|-|-|-|-|
| — | `open` | `admitTurn` | [Admission](turn-batching.md#admission); replay by status ([below](#activities)) | As turn-batching's Admit; `pauses = 0` |
| `open`, `paused` | same | Defer, by `routeWake` or `admitTurn` | `WHERE id AND status IN ('open','paused')` | As turn-batching's Defer |
| `open` | `paused` | `pauseTurn(generation)` | `WHERE id AND status = 'open' AND pauses = generation` | `pause_reason`; `pauses + 1` |
| `paused` | `open` | `resumeTurn(generation)` | `WHERE id AND status = 'paused' AND pauses = generation` | `pause_reason = NULL` |
| `open` | `completed` | `persistTurn` | turn-batching's Complete | As Complete; the `reply_deliveries` rows |
| `open`, `paused` | `interrupted` | `interruptTurn` | `WHERE id AND status IN ('open','paused') AND interrupt_wake_id IS NOT NULL AND user_message_id IS NOT NULL` | `pause_reason = NULL`; the kept transcript; `reply_message_id`; rows `answered`; iterations closed ([below](#iteration)); settlement wake as Complete |
| `open`, `paused` | `failed` (`released`) | `interruptTurn` | The same, with `user_message_id IS NULL` | `pause_reason = NULL`; rows `pending`; the settlement wake |
| `open`, `paused` | `failed` | `failTurn` (`turn/fail-turn.ts`, over the kind) | `WHERE execution_key AND status IN ('open','paused')` | `failure_kind`; `pause_reason = NULL`; the rows back to `pending`; iterations `open`, `awaiting_tools`, `interrupted` to `failed`; per the kind table, the keyed cooldown write with the owed `conversation/cooldown/lapse-armed`, or the settlement wake |

Illegal: every other transition, and any write to a terminal turn but Consume.

### Iteration

```mermaid
stateDiagram-v2
  [*] --> open: llmIteration claims attempt 1
  [*] --> degraded: iteration cap
  open --> open: a later attempt claims
  open --> awaiting_tools: outcome, calls owed
  open --> completed: outcome, none owed
  open --> degraded: degrade verdict
  open --> interrupted: cancelled, or closed by interruptTurn
  awaiting_tools --> completed: every position has a row
  awaiting_tools --> degraded: Class D
  open --> failed: the turn failed
  awaiting_tools --> failed: the turn failed
  interrupted --> failed: the turn failed
```

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `open` | `llmIteration(n)` | Keyed insert on `(turn_id, n)`; the turn `open`; `n = 1` or iteration `n-1` `completed` | `attempt = 1` |
| `open` | `open` | `llmIteration(n)`, a later attempt | `WHERE status = 'open'` | `attempt + 1`, returned as this attempt's number |
| `open` | `awaiting_tools` / `completed` | `llmIteration(n)` | `WHERE status = 'open' AND attempt = mine` | `outcome` (`drained`); for `awaiting_tools`, the `synthetic` rows of intercepted positions (`volume_nudge`, `cut_off`, `unknown_tool`, `call_cap`) |
| `open` | `degraded` | `llmIteration(n)` | `WHERE status = 'open' AND attempt = mine` | `degrade_reason`, `outcome` (`partial`) |
| — | `degraded` | `degradedReply` at the cap | Keyed insert on `(turn_id, n+1)`, `n` the cap | `attempt = 1`, `degrade_reason = 'iteration_cap'`, `outcome` (`partial`, empty) |
| `open` | `interrupted` | `llmIteration(n)` acknowledging a cancellation | `WHERE status = 'open' AND attempt = mine` | `outcome` (`partial`): what it streamed |
| `open` | `interrupted` | `interruptTurn` | In its transaction | `outcome` (`partial`, empty): an attempt that never acknowledged left no checkpoint |
| `awaiting_tools` | `completed` | `completeIteration(n)`, `interruptTurn` | `WHERE status = 'awaiting_tools'` | For each `started` position, `settled` `unknown`; for each position with no row, `synthetic` `not_started` (`interruptTurn` only) |
| `awaiting_tools` | `degraded` | `completeIteration(n)` | Class D trips | `degrade_reason` (`stuck_loop`, `stuck_loop_cumulative`); the `drained` outcome and the tool rows kept |
| `degraded` | `degraded` | `degradedReply` | `WHERE apology IS NULL` | `apology` |
| `open`, `awaiting_tools`, `interrupted` | `failed` | The turn's Fail | In Fail's transaction | — |

### Tool call

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `started` | `toolCall` | Keyed insert on the position; the turn read `FOR SHARE` as `open`, the iteration `awaiting_tools` | `attempt = 1` |
| `started` | `started` | `toolCall`, a later attempt | The same guard; `WHERE status = 'started'` | `attempt + 1` |
| — | `synthetic` | `llmIteration`, `interruptTurn` | Keyed insert | `outcome`, `synthetic_reason` |
| `started` | `settled` | `toolCall` after the handler | `WHERE status = 'started' AND attempt = mine` | `outcome` |
| `started` | `settled` (`unknown`) | `completeIteration`, `interruptTurn` | `WHERE status = 'started'` | `outcome` |

The `FOR SHARE` read serializes a tool start against Fail and Interrupt, which update the turn row: under REPEATABLE READ the later of the two fails `40001` and the transactor re-runs it on the other's commit, so no call starts on a terminal turn.

### Reply delivery

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `owed`, `streamed`, `skipped` (`no_text`) | `persistTurn`, `runStageTurn` | In the reply's transaction | One row per target and part |
| `owed` | `delivered`, `skipped` (`refused`) | `deliverToSession` | `WHERE status = 'owed'` | — |
| `owed` | `failed` (`out_of_attempts`) | The workflow after `deliverToSession` runs out; the reconciler | `WHERE status = 'owed'` | — |

Each transition is a `tx`-first store method returning `transitioned`, `stale` with the status found, or `not_found`, one use-case file per activity ([state-machines.md](../.agents/rules/state-machines.md)).

## Routing a wake

`route-wake` is the one function on `inbound/ready`, unlaned:

```ts
defineFunction({ id: "route-wake", trigger: "inbound/ready", workflowType: "routeWakeWorkflow",
  idempotency: (event) => event.id });
```

Its activity `routeWake` (30 s, 5 attempts) runs one transaction behind the conversation write:

| Wake | Held turn | Policy | Writes | Result, then |
|-|-|-|-|-|
| `window` | `open` or `paused` whose `interrupt_wake_id` is this wake | — | — | The recorded answer: `interrupt { executionKey }` |
| `window`, trigger row `user` and `pending` | `open` or `paused`, `batch_source = 'user'`, no request | `interrupt` | Defer the authorised rows; `interrupt_wake_id` | `interrupt { executionKey }`: the workflow signals `turnInterrupt` through `getExternalWorkflowHandle`; not-found is success |
| `window` | `paused` | `queue`, or no interrupt arm | Defer | `notify_paused` when the trigger row is `user`: `notifyPaused` (30 s, 3 attempts, best-effort) |
| `window` | `open` | `queue`, or no interrupt arm | Defer | `deferred` |
| `window`, no authorised row | any | — | — | `none` |
| `window` | none | — | Owed `turn/wake` | `forwarded` |
| `settlement`, `cooldown_lapse` | any | — | Owed `turn/wake` | `forwarded`: authority and Consume are admission's |

`turn/wake` carries `{ conversationId, wakeEventId, origin, turnId? }`, id `turn-wake-<inbound/ready id>`, recorded in `OWED_EVENT_TYPES` with admission as its consumer guard ([owed-events.md](owed-events.md#consumer-guards)). A retried `routeWake` appends the same ids again, which changes nothing a wake reads, and the owed record conflicts onto its row.

**The lane's ingress is bounded while a turn is held.** A window wake finds the held turn and writes Postgres, so the lane gets no signal from it. The lane receives a job per wake that found no turn held, one settlement wake per turn exit, one lapse wake per failure streak, and one per stage: none grows with the length of a pause.

## The workflow

`turnWorkflow` in `agent/handle-message.workflow.ts`:

```ts
defineFunction({
  id: "handle-message",
  trigger: "turn/wake",
  workflowType: "turnWorkflow",
  concurrency: conversationTurnLane, // { scope: "conversation-turn", key: conversationId, limit: 1 }
});
```

**Input:** the `turn/wake` event, and after a continue-as-new `carried: { turnId, nextIteration, deadline, pauses, prepared: { voice } }`: ids and counters.

**Phases**, readable through `turnStateQuery`:

```ts
type TurnPhase =
  | { kind: "admitting" }
  | { kind: "preparing"; turnId: string }
  | { kind: "model"; turnId: string; iteration: number }
  | { kind: "tools"; turnId: string; iteration: number; running: number; settled: number }
  | { kind: "closing"; turnId: string; iteration: number; step: "complete" | "degrade" }
  | { kind: "paused"; turnId: string; iteration: number; reason: PauseReason; resumeAt: number; generation: number }
  | { kind: "interrupting"; turnId: string }
  | { kind: "finishing"; turnId: string; step: "stream" | "targets" | "persist" | "deliver" | "announce" }
  | { kind: "failing"; turnId: string | null; failureKind: TurnFailureKind }
  | { kind: "done"; outcome: "skipped" | "completed" | "interrupted" | "failed" };
```

**Messages.**
- Signal `turnInterrupt`, no payload: shortens the wait; `loadTurnFlags` decides.
- Update `turnControl { action: "resume_now" | "abandon", generation }`. The validator rejects `resume_now` outside `paused` or with a `generation` other than the current pause's, and `abandon` in `admitting`, `interrupting`, `finishing`, `failing` and `done`, and either action while a request for it is pending. The handler records the request and waits for the main loop to decide it, then returns the committed outcome: `resumed`, `abandoned`, or `superseded { by: "deadline" | "interrupt" | "abandon" | "completed" | "failed" }`. The loop decides every pending request before it continues as new and before it returns, so `allHandlersFinished` always holds there ([temporal.md → State and messages](../.agents/rules/temporal.md#state-and-messages)).

**Shape:**

```
if carried: flags = loadTurnFlags → terminal → done
else:
  admitted = nonCancellable(admitTurn(wake))
    none | deferred | settled → done (skipped)
    cooldown { notify }       → notifyInCooldown; done (skipped)
  deadline = admitted.createdAt + PAUSE_CEILING
  prepared = pausable(prepareTurn)  → turn_failed → done (failed)
for n in nextIteration..MAX_ITERATIONS:            // 20
  safePoint()                                     // loadTurnFlags, controls; may interrupt or fail
  maybeContinueAsNew(n)
  verdict = pausable(cancellable(llmIteration(n)))
    turn_failed            → done (failed)
    interrupted            → interrupt
    tools(calls)           → runCalls(calls); safePoint-after-group;
                             c = completeIteration(n, lost)
                             c.continue → next n; c.degrade → degradedReply; break
    continue               → next n
    final | truncated      → break
    degrade                → degradedReply; break
cap reached                → degradedReply(iteration_cap)
finishStream(complete) → resolveReplyTargets → persistTurn(targets, streamed)
  turn_failed → done (failed)
→ emit(cooldown cleared, degraded) → deliverToSession × owed rows → announceReply → done (completed)
```

- `safePoint()` runs `loadTurnFlags` and decides pending controls: a terminal status ends the run with no write (another writer settled it); a recorded request runs [the interrupt](#busy-policy-and-interrupt); an `abandon` runs [Fail](#failure-exit-and-cooldown-ordering) with `operator`. It runs at the start of each iteration, after each tool group, at pause entry and at each pause wake, and first after a continue-as-new.
- `pausable(f)` runs `f`; a failure out of attempts is classified, a `TimeoutFailure` as `timed_out` and anything else through `readActivityFailure`; a pausing kind runs [the pause](#pauses), a terminal kind runs Fail.
- `admitTurn` runs in `CancellationScope.nonCancellable`, so its result is always known: a cancellation that arrives during admission takes effect after it, against the turn it admitted or none.
- A native cancellation (`temporal workflow cancel`; cogmo issues none) is an abandon with kind `cancelled`; its cleanup runs in a non-cancellable scope.
- `runCalls` walks the call plan in order, running consecutive `parallelSafe` calls as one `Promise.allSettled` of `toolCall`s, at most 50 at a time; a position whose activity runs out of attempts is reported lost.

**Continue-as-new** happens at an iteration boundary or a pause's resume, with no activity running and every control decided, when `continueAsNewSuggested` or `historyLength` passes 8,000. The carried input is under 1 KB. The workflow id, and so `execution_key`, survives it, and the lane sees one execution.

**History bound.** An activity costs three events and a workflow task three. An iteration holds at most `MAX_CALLS_PER_ITERATION` (64) calls; `llmIteration` answers the rest with `synthetic` `call_cap` rows. One iteration then costs at most about `3 × (64 + 4) + 12 ≈ 220` events, twenty about 4,400, and 50 pauses about 750 more. A turn past 8,000 continues as new at its next boundary, and no single iteration comes near the warning. Payloads: the call plan is a position, a flag and a kind per call, under 4 KB; every other argument and result is a handful of ids. Controls are bounded by the validator: one pending per action, fenced by the generation.

**No workflow timeout** ([Detecting workflow failures](https://docs.temporal.io/encyclopedia/detecting-workflow-failures) advises against them); the pause ceiling and activity timeouts bound the run.

## Activities

Each is a use-case file under `agent/handle-message/`, registered through `createTurnActivities(deps)` and `resultActivity`. **Attempts:** an activity whose work is keyed transactions takes 5, since a retry after its commit replays and writes nothing; one that calls a provider or a tool handler takes 3, `handle-message`'s `retries: 2`. **Heartbeats:** a heartbeating activity sets `heartbeatTimeout` 15 s and runs its work inside `heartbeating` (`src/temporal/heartbeat.ts`), given a 5 s interval for these activities; with the SDK's throttle at 12 s, a cancellation reaches the work within about 12 s. *Local* activities are reads under a second that change nothing, so a rerun before their marker is recorded is harmless and their lack of heartbeats costs nothing ([Local activities](https://docs.temporal.io/local-activity)).

| Activity | Args → result | Kind, timeouts | Attempts | Idempotent on | Error dispositions |
|-|-|-|-|-|-|
| `routeWake` | wake → `interrupt { executionKey }` \| `notify_paused` \| `deferred` \| `forwarded` \| `none` | Regular, 30 s | 5 | Defer's appends; the request's partial unique index; the owed event's id | `conversation_not_found`: outcome |
| `notifyPaused` | conversation → — | Regular, 30 s | 3 | Best-effort | — |
| `admitTurn` | conversation, execution key, wake → `admitted { turnId, createdAt }` \| `none` \| `deferred` \| `settled` \| `cooldown { notify }` | Regular, 30 s | 5 | Replay by `execution_key`: a held turn is `admitted`, a terminal one `settled` with nothing claimed | `conversation_not_found`: outcome |
| `notifyInCooldown` | conversation → — | Regular, 30 s | 3 | Best-effort | — |
| `prepareTurn` | turn → `prepared { voice }` \| `turn_failed` | Regular, heartbeat, start-to-close 10 min | 3 | The user row, the summary, snapshot and turn-context rows, `turn_inputs`; a terminal turn returns `turn_failed` | `provider_unavailable`: retryable, then pausing; `auth`, `billing`: non-retryable, pausing; `bad_request`: non-retryable, terminal |
| `llmIteration` | turn, n → `tools { calls }` \| `continue` \| `final` \| `truncated` \| `degrade` \| `interrupted` \| `turn_failed` | Regular, heartbeat, start-to-close 15 min, `WAIT_CANCELLATION_COMPLETED` | 3 | `(turn_id, n)` and the claimed attempt: a stored outcome returns without a provider call | As `prepareTurn` |
| `toolCall` | turn, n, position → `ok` \| `rejected` \| `error` \| `stale` | Regular, heartbeat, start-to-close 15 min | 3 for a `retry: "safe"` tool, 1 for `"once"` | The position's row and attempt; the tool's own key ([Tools](#tools-under-activities)) | Handler failures are results; a throw is a bug |
| `completeIteration` | turn, n, lost positions → `continue` \| `degrade { reason }` | Regular, 1 min | 5 | The guarded transition | — |
| `degradedReply` | turn, reason → — | Regular, heartbeat, 5 min | 3 | `apology` set once; synthesis skipped when set | Synthesis falls back to fixed text inside |
| `finishStream` | turn, mode `complete` \| `stopped` \| `failed` → `{ streamedSessionIds }` | Regular, 2 min | 3 | Read-and-close of the in-process handles | — |
| `resolveReplyTargets` | turn → session ids and parts | **Local**, 5 s | 3 | Read | — |
| `persistTurn` | turn, targets, streamed → `persisted { replyMessageId, clearedCooldownEpoch }` \| `turn_failed` | Regular, 30 s | 5 | Complete's replay | — |
| `deliverToSession` | reply delivery row → `delivered` \| `skipped` | Regular, 2 min | 5 | `WHERE status = 'owed'`; send-then-crash in [Failure modes](#failure-modes) | Transport 5xx/429 retryable; a refusal is `skipped` |
| `failDelivery` | reply delivery row → — | Regular, 30 s | 5 | Guarded transition | — |
| `announceReply` | turn → `announced` \| `unannounced` | Regular, 30 s | 5 | Event id `response-ready-<replyMessageId>` | Never fails the turn |
| `loadTurnFlags` | turn → `{ status, interruptRequested, pauses }` | **Local**, 5 s | 3 | Read | — |
| `pauseTurn` | turn, reason, generation → `paused` \| `stale` | Regular, 30 s | 5 | Guarded transition; the notice only on the transition from generation 0 | — |
| `resumeTurn` | turn, generation → `resumed` \| `stale` | Regular, 30 s | 5 | Guarded transition | — |
| `failTurnAndArm` | conversation, execution key, kind, write key → `armed { consecutiveFailures, causeClass }` \| `settled` \| `superseded` | Regular, 30 s | 5 | The keyed cooldown write ([turn-batching.md → After a failure](turn-batching.md#after-a-failure)) | `conversation_not_found`: outcome |
| `notifyTurnFailure` | turn or execution key → — | Regular, 30 s | 3 | Best-effort; marks refused attachments | — |
| `interruptTurn` | turn → `interrupted` \| `released` \| `terminal` | Regular, 2 min | 5 | Guarded transitions; keyed closing rows | — |
| `emit` | events → — | The flow layer's | Unlimited | Event ids | Contract errors non-retryable |

Every activity rebuilds what it needs from rows: the provider through `resolveProvider`, the scoped `Service`, the frozen tool table, the transcript under the pins, the stream handle by stream key.

**`llmIteration(n)`.** First statement: the turn's status and `interrupt_wake_id`; a terminal status returns `turn_failed`, a request returns `interrupted` before any provider call. Then it claims its attempt, loads the view under the pins and iterations `1..n-1` with their tool results, replays the loop's control state from them (repair budgets, volume-cluster counts, the `streamed` ledger, the head chain), checks the rebuilt prefix against the stored heads ([prompt-caching.md → Head check](prompt-caching.md#head-check-confirmed)), streams the request, classifies it as `runLlmIteration` and `classifyPostStream` do (`agent/loop.ts`), and stores the outcome under its attempt. On cancellation it aborts the stream and stores what it streamed as `interrupted`. A write that reads `stale` means another attempt or a terminal transition won: it returns what the row holds and pushes nothing more. A truncated reply's notice is pushed inside the same activity. The loop code splits along these lines into pure functions over rows; `runStreamingAgentLoop` stays for callers without rows.

**`completeIteration(n)`** settles lost calls as `unknown`, pushes the iteration's `tool_result` cards, and runs Class D over the stored calls and results.

### Pauses

A pausing kind out of attempts (`auth`, `billing` at once; `provider_unavailable`, `timed_out` after three) runs `pauseTurn`, then sleeps one minute doubling to one hour, clamped to `deadline`. The sleep races `turnControl` and `turnInterrupt`. At a wake the loop runs `safePoint`, then decides in this order, the first that holds winning, and answers every other pending control `superseded`:

| Precedence | Wake | Does |
|-|-|-|
| 1 | `deadline` reached | Fail with the pause reason |
| 2 | `abandon` | Fail with `operator` |
| 3 | An interrupt, recorded | `interruptTurn`: a paused turn is at a safe point |
| 4 | `resume_now` for this generation | `resumeTurn`, then the paused activity again |
| 5 | Timer, before `deadline` | The same |

A turn pauses at most `MAX_PAUSES` (50) times; the 51st pausing failure fails it with its reason.

**The pause clock is wall-clock age**: `deadline` is `turns.created_at` plus `PAUSE_CEILING` (24 h), fixed at admission and carried across continue-as-new. It bounds how late a reply can arrive, which is what a person waiting notices; cumulative paused time would not, since the running stretches between pauses add to it. `created_at` is the database's clock and the comparison is the workflow's, so a skew between the two moves the ceiling by the skew.

The first pause sends one notice ("I can't reach the model right now; I'll answer when it's back"). A `pauseTurn` retried after its commit may send it twice.

### What a paused turn blocks

- **The lane.** A paused turn keeps its conversation's lane and its claim: same-conversation stages and settlement and lapse wakes wait, and `uq_turns_open` covers `paused`. No later turn starts before the paused one settles, so no failure's cooldown can be outrun.
- **New messages defer to it, outside the lane.** `routeWake` Defers a window wake's rows to the paused turn and, for a `user` trigger, sends the pause notice, once per such wake as the cooldown notice is once per window wake ([turn-batching.md → Admission](turn-batching.md#admission)). The turn's exit owes their settlement wake.
- **A newer inbound supersedes a paused turn only under `interrupt`.** Under `queue` it is answered by the next turn. Under `interrupt` the paused turn stops at once.
- **The operator** can resume now or abandon ([Operator controls](#operator-controls)).

### Operator controls

`cogmo turn resume <conversation-id>` and `cogmo turn abandon <conversation-id>` (`cli/turn.ts`) read the conversation's held turn and its `pauses` from Postgres, send `turnControl` to its `execution_key` with that generation, and print the result: `resumed`, `abandoned`, `superseded by …`, `not_paused`, or `not_running` when the workflow is closed or unknown (the [reconciler](#the-lane-report-and-the-reconciler)'s case). Abandon cancels running activities (`TRY_CANCEL`), then runs Fail with `operator`: rows `pending`, no cooldown, no wake, and the failure notice.

## Failure exit and cooldown ordering

On a terminal kind, the ceiling or an abandon, the workflow runs, in order: `finishStream(failed)`; `failTurnAndArm(writeKey: "turn-failed:<execution_key>")`, whose transaction records the owed `conversation/cooldown/lapse-armed` when it arms a streak's first failure; when `armed`, `emit` of `conversation/cooldown/entered` with the kind's `causeClass`; `notifyTurnFailure` per the kind table; then it returns `{ status: "failed", kind }` without throwing, so the lane reports nothing.

- **The cooldown is armed before the lane releases**: all of it runs inside the job the lane holds.
- **A turn clears only the cooldown it probed**: Complete clears `WHERE lastErroredAt = probed_cooldown_epoch` (`agent/turn/complete-turn.ts`), and a pause arms nothing.
- **Obligations survive the workflow.** What a terminal transition owes is recorded in its transaction: the lapse wake with Fail, the settlement wake with Complete, Interrupt and the abandoned Fail, the `reply_deliveries` rows with Complete, the next stage or gate with the stage's advance. The relay drains the events and the reconciler the deliveries, so a workflow terminated after the commit loses none.
- **Telemetry is not an obligation.** `conversation/cooldown/entered` and `conversation/cooldown/cleared` are emitted after the commit; a workflow terminated between them, or a `persistTurn` retried into `already_completed`, which returns no cleared epoch, emits none ([owed-events.md](owed-events.md#inventory) classes `cleared` disposable).
- **A workflow that dies before its own Fail** leaves the turn held; the lane report fails it, and routing Defers new wakes to it meanwhile.
- `conversation/errored` and `recover-conversation` are deleted with the move; their write is the turn workflow's and the lane report's `failTurn`.

## Streaming and delivery

**Stream key.** `RoutingContext.runId` becomes `streamKey`, the turn's `execution_key`. Every activity that pushes calls `deliveryRouter.prepare(streamKey, { iteration, attempt })` and gets the process's handle for that key, or a new one. A handle drops pushes from an attempt older than the newest it has seen for that iteration, and a later attempt of the same iteration rewrites its text in place ([crash-recovery.md → Streaming dedup](crash-recovery.md#streaming-dedup-across-the-same-process)). Cogmo runs one worker, so every activity runs where the adapters live ([orchestration-temporal.md → Open questions](orchestration-temporal.md#open-questions-and-residuals)).

**Coverage.** `finishStream(complete)` returns a session as streamed only when its handle was opened by iteration 1 and every iteration's committed attempt (`turn_iterations.attempt`) pushed into it, each other attempt's text was rewritten by a later attempt of its iteration, and the adapter closed it without error. Any other handle, opened in another process, missing an iteration, or closed with an error, leaves its session to final delivery. `finishStream(stopped)` and `finishStream(failed)` end each handle with the adapter's abort and return nothing.

**Final delivery.** `resolveReplyTargets` returns the turn's targets (`inbound_ids` sessions, the receive-all overlay, broadcast for `scheduled`) with their parts (`voice` where the turn's voice mode asks for it). `persistTurn` records a `reply_deliveries` row per target and part in Complete's transaction: `streamed` for a covered session's `text`, `owed` otherwise. `deliverToSession` runs for each `owed` row: the reply text from `turns.reply_message_id` and the turn's generated media through the adapter's batch `deliver`, or the synthesized voice. The row's transition records the outcome; an activity out of attempts ends in `failDelivery`. Each row is delivered by the workflow, or after a termination by the reconciler.

**What a retry re-sends.** A completed activity never runs again. A retried `llmIteration` before its outcome commits re-streams its iteration: as edits in the same process, as a new message in another. After the commit it returns the stored outcome and pushes nothing. A retried `completeIteration` or `degradedReply` may push its cards or apology twice. A `deliverToSession` that sent and died before its transition commits sends again: no adapter's batch `deliver` takes a key ([Open question 8](#open-questions-for-the-owner)).

## Tools under activities

Every call is an activity: `ToolSpec.durable` is retired, and with it the bare-body re-execution it guarded. `ToolSpec.retry` replaces it: `"safe"` where a second run returns or converges on the first's effect (a downstream key, an idempotent write, a read), `"once"` where it doesn't. `toolCall` reads its row first: `settled` or `synthetic` returns it; none inserts `started`; `started` claims the next attempt and runs the handler again with the same key. It builds the turn's `Service`, binds the live handler to the frozen table, runs it with `ToolCallContext { idempotencyKey, signal }`, and writes `settled` under its attempt; a write that reads `stale` returns `stale`, and the workflow reads the row.

**Out of attempts** a position settles as `unknown`, and the model reads that the call's outcome is unknown and its effect may have happened. A late attempt that finishes after that is fenced by its attempt: its effect may land, its result does not.

**The idempotency key** stays `<first inbound id>:i<n>:p<position>:<digest>` (`agent/loop.ts` `toolCallKey`), so a turn re-admitting a failed turn's rows dedups a call that lands at the same coordinates with the same arguments ([turn-batching.md → Failure modes](turn-batching.md#failure-modes)).

**Cancellation.** `ToolCallContext` gains `signal: AbortSignal`, the activity's `cancellationSignal`. It fires on an operator abandon and on a server timeout; an interrupt does not cancel a running call.

| Tool | Effect | `retry` | Honours `signal` | Downstream key |
|-|-|-|-|-|
| `delegate_coding` | Task, sandbox, PR | `safe` | Before admission | `coding_tasks.idempotency_key` (exists) |
| `schedule_task` | Recurring fire | `safe` | Before the insert | `scheduled_tasks.idempotency_key` (exists) |
| `start_pipeline` | Run, conversation | `safe` | Before the insert | `pipeline_runs.idempotency_key`; the `randomUUID()` fallback goes (a key always exists) |
| Skill tools | Arbitrary | `safe` | Passed to `runner.invoke` | `skill_runs` recovery point (exists) |
| `register_skill` | Deploy | `safe` | Passed to `runner.register` | `no_op` on an unchanged tip (exists) |
| `generate_image` | Billed generation, upload | `safe` | Passed to the provider call | **New:** objects under `generated/<sha256(key)>/<attempt>`; an attempt that finds an object under the prefix adopts the first and generates nothing; the `settled` row names the object the transcript uses, and a `stale` attempt deletes its own |
| `send_document` | Upload | `safe` | Passed to the upload | **New:** the same prefix rule |
| `write_file` | Object write | `safe` | Passed to S3 | Idempotent; **new:** a write whose current bytes equal its content succeeds without the freshness gate |
| `edit_file` | Object edit | `once` | Passed to S3 | None: a lost attempt reads `unknown`, and the model re-reads before editing again |
| `core_memory_update`, `activate_pipeline`, `remove_task` | Converging writes | `safe` | No | Idempotent |
| `memory_retain` | `pending_memories` insert | `once` until [Open question 1](#open-questions-for-the-owner) adds a key | No | None: an unkeyed insert (`agent/store/pending-memories.ts`) |
| `define_pipeline` | Billed compile, inert version | `safe` | Passed to the compile | None: a stray inert version |
| `web_search`, `web_answer`, `fetch_url`, `memory_recall`, `memory_reflect`, `subagent__*` | Billed reads | `safe` | Passed to `fetch` and `LlmProvider.chat` (`ChatOptions.signal`) | None needed; the row records one result |
| MCP tools | Unknown | `once` | Passed to the SDK's request options | None: the MCP contract has no key slot |
| `read_file`, `list_files`, `list_tasks`, `list_pipelines`, `core_memory_read`, `get_current_time` | Reads | `safe` | `read_file`, `list_files` | — |

### Per-process state a restart loses

| State | Where | A worker restart mid-turn |
|-|-|-|
| File-freshness map | `agent/files.ts` `readState`, one per process (`boot/storage.ts`), keyed by path across every conversation | Emptied: a later `edit_file`, or `write_file` over an existing file, gets `not_read` and the model re-reads. **Scoped per conversation** in this slice (keyed `conversationId:path`), since the gate's meaning is "read in this conversation" |
| Delivery handles and sent-media sets | `transport/adapters/telegram/adapter.ts` `#activeStreams`, `#sentMedia`; `transport/adapters/web/index.ts` `#active`, `#finished` | The stream resumes in a new message; the session is not covered, so final delivery sends it the reply and the turn's media, which may repeat media the lost handle had sent |
| MCP connection pool | `mcp/client/pool.ts` | Reconnects; a stateful server's session is lost; an in-flight call settles `unknown` |
| Skill workers | `skills/worker-container/pool.ts`, `skills/worker-wasm/pyodide-worker.ts` | The run dies; the keyed retry resumes from its recovery point or reports it lost |
| LLM resolver memo, image adapter cache | `llm/resolver.ts`, `agent/image-tools-loader.ts` | Rebuilt; a routing change since the turn froze its model can resolve another provider, as on any activity |
| Attachment render memo | `agent/attachments/attachment-reader.ts` | Re-downloads |
| Parse memo | `agent/tools.ts` `defineTool` | Recomputed |

## Busy policy and interrupt

`TURN_BUSY_POLICY` ([turn-batching.md → Busy policy](turn-batching.md#busy-policy)) is read by `routeWake` ([Routing a wake](#routing-a-wake)). Under `queue` a window wake Defers to the held turn; under `interrupt` it also records the request.

**Interrupt authority is the wake's trigger row**: a `user` row still `pending`, so not in the held turn. A scheduled trigger never interrupts, and no window-membership record is needed. Residual: a window whose newest arrival is a scheduled row hands on that row, and a `user` row in the same window does not interrupt.

The request is `turns.interrupt_wake_id` and the turn's status; its life:

```mermaid
stateDiagram-v2
  [*] --> none
  none --> requested: routeWake writes interrupt_wake_id
  requested --> released: interruptTurn, no user row
  requested --> interrupted: interruptTurn, user row
  requested --> ignored: the turn completed or failed first
```

| From | To | Guard | Writes |
|-|-|-|-|
| none | requested | `routeWake`: held `user` turn, `interrupt_wake_id IS NULL`, trigger row `user` and `pending` | `interrupt_wake_id`; the wake's rows deferred |
| requested | released / interrupted | `interruptTurn`, at a safe point | The turn transitions above |
| requested | ignored | Complete or Fail commits first | Theirs; the request stays on the terminal row, and the deferred rows' settlement wake answers the new message |

**Safe points:** the start of an iteration; the end of a tool group; pause entry and each pause wake; a running `llmIteration`, which the workflow cancels with `WAIT_CANCELLATION_COMPLETED`. A running tool group is never cancelled: its calls finish. Once `finishStream(complete)` begins, the turn completes.

**A cancelled `llmIteration`** ends one of three ways, and `interruptTurn` reads the row, not the activity's result: its outcome committed before the cancel (the row holds it; an `awaiting_tools` iteration's calls are `not_started`); it acknowledged and stored its fragment (`interrupted`); or it never acknowledged, dead or in retry backoff (`open`, closed `interrupted` with an empty fragment). Text a dead attempt streamed is on the user's screen and not in the transcript.

**`interruptTurn`**, one transaction behind the conversation write, after `finishStream(stopped)`:

- **No user row:** Fail as `released`: rows `pending`; the settlement wake, whose authority is the turn's own and deferred rows, admits them with the new message.
- **User row:** the kept transcript, then `interrupted`, with the settlement wake when rows were deferred. The kept transcript is the turn's completed iterations as `persistTurn` writes them, the closed iterations above, and for the last iteration in `interrupted` one assistant row with its fragment if it has one; then one closing row ("Stopped to read your new message."), harness-tagged. A turn with no iteration keeps its user row and the closing row. Rows `answered`. The closing row is model-facing; the user's stream ends with the adapter's abort. The next turn's request is the stored transcript under its own pins, so the prefix holds or breaks exactly as after any turn ([prompt-caching.md → Append-only Transcript](prompt-caching.md#append-only-transcript-confirmed)).

A stopped turn reads and writes no cooldown. Readers of a terminal turn gain an `interrupted` arm: persist's re-run (`already_completed` with the reply), Fail's stale match, the failure notice (none), reply routing, the rejected-attachment marks (none), and the Observer, which reads `interrupted` like `completed`.

## The lane report and the reconciler

`reconcile-on-failure.ts` and `handle-message`'s `onFailure` are deleted. `report-turn-failure` is a Temporal function on `flow/function.failed` (`concurrency: { scope: "turn-report", key, limit: 1 }`), acting on `handle-message` jobs only. Its `key` narrows `data.event` by its `name` (`turn/wake`) and keys on `data.conversationId`; another event keys on the job id. Its activity `reportTurnFailure` (30 s, 5 attempts) runs behind the conversation write:

| Report `reason` | Turn by `execution_key` | Does |
|-|-|-|
| `failed`, `timed_out`, `lane_error` | Held | Fail with the failure's type if it is a kind, else `internal`, write key `failed:<jobId>`; then `emit` `entered` and `notifyTurnFailure` |
| `cancelled`, `terminated` | Held | Fail `cancelled` or `terminated`; `notifyTurnFailure` |
| any | None | `notifyTurnFailure` for the wake's conversation; nothing else: the rows stay `pending` for the next arrival |
| any | Terminal | Logs only |

Every Fail is the guarded transition, so a report and the reconciler settle a turn once whichever commits first, and a report never arms a cooldown for a turn it didn't find held.

The **reconciler**, a Schedule `turn-reconcile` every 5 minutes, per [turn-batching.md → The reconciler](turn-batching.md#the-reconciler-proposed):
- fails `abandoned` each held turn whose workflow the server does not know or reports closed for more than 15 minutes, beyond the report's retry window;
- runs `deliverToSession` for each `owed` delivery row older than 15 minutes whose turn's or stage's workflow is closed or unknown.

Its activities (`listStrandedTurns`, `abandonTurn`, `listOwedDeliveries`: 1 min, 5 attempts) take a Temporal client by injection, as the dispatcher's do. The retention sweeper's one activity, `sweepTurnRows`, takes 5 min and 3 attempts.

## `pipeline-stage-runner`

`pipelineStageWorkflow` in `agent/pipeline/stage-runner.workflow.ts`, on `conversationTurnLane` keyed by the run's conversation, triggered by `pipeline/stage.due` `{ runId, stageIndex, iteration, conversationId }`, id `pipeline-stage-due-<runId>-<stageIndex>-<iteration>`. The gate key is `<runId>:<stageIndex>:<iteration>`, and `pipeline/gate.pending` carries `{ runId, gateKey, conversationId, timeoutMs, onTimeout }`: the gate prompt and the waiter's reminders load the names by run id (`notifyPipelineGate({ runId, gateKey, reminder })`).

| Step | Activity | Kind, timeouts, attempts | Idempotent on |
|-|-|-|-|
| Load | `loadStageRun` → `agentic` \| `gate` \| `not_at_cursor` \| `unsupported` | Local, 5 s, 3 | Read |
| The origin wait | `readOriginDelivery`, polled every 2 s for at most 30 s: whether the origin conversation's turn that started the run (its newest turn created before the run) is terminal with no `owed` delivery row; the timeout proceeds | Local, 5 s, 3 | Read |
| Gate | `parkAtGate`: park, recording the owed `pipeline/gate.pending` | Regular, 30 s, 5 | The cursor's guarded transition |
| Turn | `runStageTurn`: the stage's loop, then in one transaction its messages, the `stage_checkpoint` and the reply's `reply_deliveries` rows | Regular, heartbeat, start-to-close 60 min, 3 | `stage_checkpoint` at the cursor: a retry finds it and returns it |
| Delivery | `deliverToSession` per `owed` row | As the turn's | As the turn's |
| Artifact | `extractStageArtifact`, into the checkpoint | Regular, heartbeat, 5 min, 3 | The checkpoint's `artifact` |
| Advance | `advanceStage` / `completeRun`: the artifact into `stage_outputs`, the cursor moved, the checkpoint cleared, the next `pipeline/stage.due` owed, in one transaction | Regular, 30 s, 5 | The cursor's guarded transition |
| Failure | `failRunAt`: the reason and detail into the run row | Regular, 30 s, 5 | Guarded transition |

Before the checkpoint commits, a retry re-runs the stage's loop: its prompt row is keyed on the cursor and its tool calls on that row's id, so keyed tools dedup; it re-bills the stage's iterations ([Open question 5](#open-questions-for-the-owner)). After it, nothing re-runs. A lane report for `pipeline-stage-runner` fails the run at the reported cursor through `report-stage-failure` (`reportStageFailure`, 30 s, 5 attempts). **Cost bound:** 3 attempts × 20 iterations × 2 requests (a stream and its replay) before the checkpoint, and 3 extraction calls.

**Stage re-arm** ([Cutover](orchestration-temporal.md#cutover-proposed)): every `running` run gets `pipeline/stage.due` at its cursor: a run with a checkpoint resumes after it; one without runs the stage under the keys above. A gate keyboard posted before the cutover carries the slug-form key; the tap edge maps it to the index form for the run's current gate before it emits.

## Cutover and deploys

Retiring `durable` changes the frozen tool table, so each conversation opens one `configuration` epoch at its next turn ([crash-recovery.md → Tool durability policy](crash-recovery.md#tool-durability-policy)). No `turns` row is open after the cutover's migration ([turn-batching.md → Rollout](turn-batching.md#rollout)), so no turn crosses engines; the inbound re-arm answers what Inngest held. `recover-conversation` and the gate waiter run only on the train, which no release has shipped, so no job of theirs is open at the cutover and the gate waiter's history is re-recorded. Within the major, a deploy replays open turn workflows on the new code: a change to the commands the workflow issues goes behind `patched()`; the row schemas (`FrozenTurnInputsSchema`, `TurnIterationOutcomeSchema`, `TurnToolOutcomeSchema`, `StageCheckpointSchema`) and every activity's arguments and results change additively ([temporal.md → Versioning](../.agents/rules/temporal.md#versioning)).

## Failure modes

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| `routeWake` commits, result lost | Rows deferred, a request, or an owed `turn/wake` | The retry re-decides on the same rows: the appends repeat harmlessly, the request returns its recorded answer, the owed record conflicts onto its row |
| `route-wake` terminated after a request, before the signal | Request recorded | The turn reads it at its next safe point; the signal only shortened the wait |
| `admitTurn` commits, result lost | Turn `open`, rows `claimed` | Replay by `execution_key` returns it |
| A duplicate `turn/wake` after retention | A terminal turn | Replay returns `settled`; nothing is claimed or prepared |
| `admitTurn` commits after its workflow was terminated | Turn `open`, no owner | Routing Defers to it; the reconciler fails it `abandoned` after 15 minutes and its settlement wake admits the rows |
| The workflow dies before admission | No turn | The report notifies; rows stay `pending` for the next arrival: the quiet-conversation residual, with a notice |
| `prepareTurn` dies after the user row, before `turn_inputs` | User row, no inputs | The retry finds the row and freezes afresh; nothing used the first freeze. STT before the user row's commit is re-billed |
| `prepareTurn` dies after the summary row | Summary stored | The retry skips the summarization |
| Inside `llmIteration`, before the outcome commits | Iteration `open` | The next attempt claims, re-sends and re-bills; re-streamed as edits in the same process, as a new message in another |
| After the outcome commits, before Temporal records it | `awaiting_tools`/`completed`/`degraded` | The retry returns the stored verdict, no provider call |
| A timed-out `llmIteration` attempt still running beside its retry | Two attempts | Only the newest claimed attempt's write commits; the handle drops the older one's pushes in-process; in another process the stale attempt's text is a stray message the transcript doesn't hold (residual, until its heartbeat delivers the cancel) |
| Between `toolCall`'s `started` row and the handler's effect | `started` | A `safe` tool's retry runs it again with the same key; a `once` tool settles `unknown` |
| Between the effect and the `settled` write | `started` | As above; keyed tools return their row |
| A worker death mid-tool | `started` | The heartbeat times the attempt out in 15 s; as above |
| A late tool attempt after its position settled `unknown` | `settled` | Its write reads `stale`; its effect may land after the model moved on, which `unknown` told it |
| Fail commits while a tool is starting | `failed` | The `FOR SHARE` read serializes the two; a start after Fail returns `stale` and runs nothing |
| A worker death mid-stream | Iteration `open` | Retried after the heartbeat timeout; the stream resumes in a new message; the session is not covered, so final delivery reaches it |
| Between `completeIteration`'s pushes and its commit | `awaiting_tools` | The retry pushes the cards again |
| An activity out of attempts with a pausing kind | `paused` | Lane held, one notice, resumed on the timer |
| The same, terminal, or the ceiling | `failed`, cooldown armed, lapse wake owed, rows `pending` | One transaction; the relay delivers the lapse wake even if the workflow dies next |
| `failTurnAndArm` commits, result lost | `failed` | The keyed write returns the recorded blob; the emits follow |
| The workflow dies (bug, termination) before its Fail | Held turn | The lane report fails it; a terminated lane leaves it to the reconciler |
| `pauseTurn` retried after its commit | `paused` | `stale` on the generation; residual: the notice sent twice |
| A paused turn across a restart or deploy | `paused`, its timer on the server | Resumes when a worker is back; `deadline` is carried, so downtime can't stretch the ceiling |
| `resume_now` sent twice, or after the pause it named | — | The generation fences it: the second reads `not_paused` or is rejected |
| Two controls and the timer ready together | One decision | The precedence table; the others are answered `superseded` |
| `persistTurn` commits, result lost | `completed`, deliveries `owed` | The retry returns the reply id; `cooldown/cleared` is not emitted (telemetry) |
| The workflow terminated after `persistTurn` | Deliveries `owed` | The reconciler delivers them after 15 minutes |
| `deliverToSession` sends, then dies before its transition | `owed` | Residual: that session gets the reply twice |
| A delivery out of attempts | `failed` (`out_of_attempts`) | The turn stays completed; the transcript holds the reply |
| `announceReply` unconfirmed | `completed` | As [orchestration-temporal.md → Event fan-out](orchestration-temporal.md#event-fan-out): no idle timer armed |
| A deploy mid-turn | Rows as written | `patched()` and additive schemas |
| Two wakes at once | One turn | The second Defers, in routing or in admission, and the first turn's settlement wake admits its rows |
| An interrupt during `admitting` or `preparing` | Request on the turn | Read at the first safe point: `released` before the user row, `interrupted` after |
| An interrupt during `model` | Iteration as the cancel left it | `interruptTurn` reads the row ([above](#busy-policy-and-interrupt)) |
| An interrupt during `tools` or `closing` | Calls running, or the close in flight | They finish; the turn stops at the next safe point |
| An interrupt during `paused` | Paused | Precedence 3, unless the deadline or an abandon came first |
| An interrupt during `finishing` | Ignored | The turn completes; the settlement wake answers the new row |
| `interruptTurn` commits, result lost | `interrupted` or `failed` (`released`) | The retry reads the terminal status and returns it |
| An abandon at any phase | `failed` (`operator`) | Running activities get cancellation by heartbeat; an `interrupted` iteration goes to `failed` with the turn |
| An abandoned turn's activity still running | `failed`, rows released | Its next write reads `stale`; residual: a stream or effect it finishes after the release |
| A native cancel or termination | `failed` (`cancelled`/`terminated`), notice | No cooldown and no wake: the rows wait for the next arrival |
| History near its limit | Continued as new | At an iteration boundary or a resume; one iteration stays within the bound above |
| A stage retried after its checkpoint | Checkpoint | Returned; no second transcript or delivery |
| A stage terminated after its advance | Cursor moved, next stage owed | The relay delivers it |

**Cost bounds.** One `llmIteration`: 3 attempts × 2 requests (the stream and its `stream_replay`). One turn: 20 iterations × 6, plus `prepareTurn` and `degradedReply` × 3. A paused turn: one run of the paused activity per resume, at most 50 pauses; auth and billing failures are refused unbilled.

## Tests

| Test | Tier | Red against |
|-|-|-|
| Every transition and CHECK of the turn tables, `reply_deliveries` and the `pipeline_runs` additions, illegal ones through raw SQL; `uq_turns_open` refuses a second held turn | Unit, PGlite | The current schema |
| Admission replay: a terminal turn is `settled` | Unit | Today's replay: `admitted` for a completed turn with rows |
| Defer to a `paused` turn | Unit | Today's guard: `stale` |
| `routeWake`: each row of its table, and its retry | Unit | — |
| `llmIteration` re-entry per status and attempt: stored outcome, no provider call; `turn_failed`; `interrupted` before the call; a stale attempt's write | Unit | — |
| Control state from rows equals the in-memory loop's over the same script | Unit | The in-memory loop as oracle |
| `toolCall` re-entry and attempts; a start racing Fail; `once` out of attempts reads `unknown` | Unit | — |
| `generate_image` adoption, `send_document`, `write_file` equal bytes | Unit | Today's handlers: a second image, a second object, `not_read` |
| Freshness map per conversation | Unit | Today's process-wide map: a read in conversation A lets B edit |
| Coverage: a handle opened in iteration 2, one with a foreign attempt, one closed with an error are not covered | Unit | — |
| Fail records the lapse wake in its transaction: terminate after the commit, the wake still comes | Integration | `recover-conversation`'s emit after the write |
| Fail arms before release: a wake behind a failing turn meets the cooldown | Integration | `recover-conversation` on its own lane: the wake admits first |
| Terminate after `persistTurn`: the reconciler delivers once | Integration | — |
| A probe clears only its epoch | Unit | — |
| Pause: a provider 503 three times pauses with one notice; the timer resumes and the turn completes with no second user row and no repeated tool call; the ceiling fails with the reason and arms | Integration, short periods | — |
| Controls: `resume_now`, `abandon`, a duplicate, a stale generation, two at once with the timer | Integration | — |
| The pause notice, once per `user` window wake; none for scheduled, settlement or lapse wakes; the lane gets no signal for them | Integration | — |
| Interrupt at each phase per the failure table; a scheduled trigger doesn't interrupt; one request per wake on redelivery; a request carried across continue-as-new | Integration | — |
| Worker death mid-stream and mid-tool | Integration | — |
| The lane report for a turn that died held, for a job never admitted, for `terminated` | Integration | — |
| Continue-as-new at a boundary keeps the turn id and resumes at `nextIteration` with no second `prepareTurn` | Integration | — |
| No content in history: a turn with tools, a pause, an interrupt, a failure and a stage with a gate; every payload in `fetchHistory()` parses as ids, kinds and counts | Integration | Today's stage events: slugs and names |
| Stage: a retry after the checkpoint writes no second transcript; termination after the advance still runs the next stage; the origin wait ends at the origin's delivery | Integration | `persistStageMessages`' unkeyed insert |
| Replay histories: a plain turn, tools, a pause and resume, an interrupt, a failure, routing, a stage, the gate waiter | Unit, `replay.test.ts` | — |
| Turn-level suites move from `handle-message.replay.test.ts` and `@inngest/test` to activities over fake deps and integration over the dev server | — | — |

## Build order

Each lands on `next-major` with its tests and is landable alone.

1. **Tools.** `ToolCallContext.signal` and the handlers that honour it; image and document prefixes; `write_file` equal bytes; the freshness map per conversation; `start_pipeline` without a random key. On the Inngest path.
2. **Pipeline ids.** `pipeline_runs.stage_index`; `pipeline/stage.due`, the gate key and `pipeline/gate.pending` without slugs or names; the gate notify by run id; the tap's key mapping; the gate waiter's history re-recorded. On the Inngest stage runner.
3. **Reply deliveries.** `reply_deliveries`; `handle-message`'s persist and the stage's write the rows; `batch-delivery` and `redeliver-unstreamed` become per-row delivery. On the Inngest path.
4. **Turn schema.** The enum values, then the columns, tables and CHECKs (two migrations); the store methods, each `/** @public called by the turn workflow's activities (turn-workflow.md → Build order 6) */`.
5. **Turn use cases** over rows, the loop split into pure functions; `@public` with the same reason.
6. **The move.** `route-wake` and `turn/wake`; `turnWorkflow` and `pipelineStageWorkflow` together (they share the lane) with `stage_checkpoint`; `report-turn-failure`, `report-stage-failure` and the reconciler; the owed lapse wake, gate and stage handoffs; admission replay by status; the stage re-arm; replay histories. Deleted in the same PR: the Inngest functions, `reconcile-on-failure.ts`, `recover-conversation`, `conversation/errored`. Pausing kinds fail at once as their kind.
7. **Retention.** The `turn-retention` Schedule.
8. **Pauses.** `paused`, the ceiling, the widened Defer and Fail guards, the pause notice in routing, `turnControl` and `cogmo turn`.
9. **Interrupt.** `routeWake`'s request arm, `turnInterrupt`, `interruptTurn`; boot accepts `TURN_BUSY_POLICY=interrupt`.

## Settled design

| Criterion | Where |
|-|-|
| Effects outside the fence | [Tools under activities](#tools-under-activities) |
| Final-reply delivery | [Streaming and delivery](#streaming-and-delivery), [`reply_deliveries`](#reply_deliveries) |
| Local activities | [Activities](#activities): `resolveReplyTargets`, `loadTurnFlags`, `loadStageRun`, `readOriginDelivery` |
| What a paused turn blocks | [What a paused turn blocks](#what-a-paused-turn-blocks), [Operator controls](#operator-controls) |
| Cooldown ordering | [Failure exit and cooldown ordering](#failure-exit-and-cooldown-ordering) |
| The pause clock | [Pauses](#pauses) |
| The tables | [Storage](#storage) |
| Per-process state | [Per-process state a restart loses](#per-process-state-a-restart-loses) |

## Open questions for the owner

1. **`memory_retain`'s key.** (a) Add `pending_memories.idempotency_key` (nullable, unique where set); the tool becomes `safe` and a retry finds its row. (b) Keep it `once`: a lost attempt reads `unknown`, and a crash between the insert and the settle can still stage a duplicate, which costs one Observer pass and is consolidated by Hindsight. *Recommend (a)*: one column, and the tool is then keyed like every other irreversible effect.
2. **The pause ceiling.** A paused turn holds its conversation, and with it that conversation's scheduled fires and, for a run's conversation, its pipeline stages, until it resumes or the ceiling. (a) 24 h: progress kept through a long outage, the user told once and on each new message. (b) 1 h, then Fail and the cooldown, whose lapse wake retries once from scratch. *Recommend (a)*, with `cogmo turn abandon` as the operator's way out; the cost is fires and stages up to a day late during an outage.
3. **Abandon's outcome.** (a) Rows `pending`, the failure notice, no wake: answered at the next message. (b) Rows `pending` and a settlement wake: retried at once. *Recommend (a)*: an operator abandons a turn because retrying it isn't working.
4. **`/repair` on a paused turn.** `repair` (`transport/namespaces/conversations.ts`) clears the cooldown, and a paused turn has none armed. (a) Yes: `repair` also records an owed `conversation/repair.requested`, keyed on the command's inbound, whose function signals the held turn through `getExternalWorkflowHandle` with the generation from `turns.pauses`; no module gains a Temporal client. (b) No: `/repair` does nothing to a paused turn and says it resumes on its own. *Recommend (a)*: it is the user's retry-now.
5. **The stage turn's granularity.** (a) One activity up to its checkpoint, as above: a worker death or timeout before the checkpoint re-runs the stage's loop, up to 3 × 20 iterations × 2 requests. (b) The stage on the turn tables with its own `turns` row (`batch_source = 'pipeline'`): no re-bill, at the cost of touching admission, routing and the Observer. *Recommend (a)* for slice 6.
6. **Interrupt authority.** By the wake's trigger row, as above, or a record of the window's membership so a user row in a window a scheduled row closed also interrupts. *Recommend the trigger row*: the residual is a reply that waits as under `queue`.
7. **Schema beyond the approved set.** The fixes need `reply_deliveries` and two `pipeline_runs` columns (`stage_index`, `stage_checkpoint`). Without them: deliveries are recorded only in history and lost on a termination after persist; a stage retried after its persist writes a second transcript and delivers twice; stage slugs stay in workflow ids and events. *Recommend approving them.*
8. **A send whose outcome is unknown.** (a) At-least-once: `deliverToSession` sends again, so a crash between the send and its transition repeats the reply to that session. (b) At-most-once: the row goes `sending` before the send, and a retry that finds `sending` marks it `failed` without sending, so the same crash loses the reply on that session (the transcript keeps it). *Recommend (a)*: a duplicate is visible and harmless; a lost reply is silent.
