# The Turn on Temporal `[confirmed]`

Slice 6 of [orchestration-temporal.md](orchestration-temporal.md#migration-plan-proposed): `handle-message` as a Temporal workflow. `pipeline-stage-runner` follows in its own design and PR series (plan slice 6b), which starts from the [stage section](#pipeline-stage-runner-proposed). Batching, admission, the cooldown and the busy policy are [turn-batching.md](turn-batching.md)'s; the loop's repairs and degrades are [agent-resilience.md](agent-resilience.md)'s; the byte-stable prefix is [prompt-caching.md](prompt-caching.md)'s; recording an event with the transaction that owes it is [owed-events.md](owed-events.md)'s. This doc says how the turn runs on Temporal and what it stores; the stage runner's section, `[proposed]`, carries its schema, activities, failure rows and tests. Paths are under `apps/server/src/`.

**History holds ids, kinds, counts and statuses only.** No message text, model output, tool name, argument or result, memory content, path from user content, pipeline name, stage slug or error text reaches a workflow id, a workflow argument, an activity argument or result, a signal, an update, a query result, an emitted event or a failure detail. Content lives in Postgres and object storage and is loaded by id. The pipeline gate is the exception until the [stage series](#the-stage-series-proposed) moves its key to the index form: its event, its id and the waiter's argument and workflow id hold the stage slug and the pipeline name. Failures pass through `scrubActivityFailures` ([orchestration-temporal.md → Errors](orchestration-temporal.md#errors)), and every error union an activity returns or throws is a closed schema of kinds.

## Temporal behaviour relied on

| Claim | Source |
|-|-|
| An activity learns of cancellation only by heartbeating; the SDK normally sends a heartbeat every 80% of `heartbeatTimeout`; `cancellationSignal` aborts on a workflow's cancel and on a server timeout; `info.attempt` is the attempt number, from 1 | [activity.Context](https://typescript.temporal.io/api/classes/activity.Context), [Detecting activity failures](https://docs.temporal.io/encyclopedia/detecting-activity-failures) |
| A timed-out attempt keeps running on its worker until it sees cancellation, and its retry can run beside it | [Detecting activity failures](https://docs.temporal.io/encyclopedia/detecting-activity-failures) |
| Without a heartbeat timeout a dead worker shows only at `startToCloseTimeout`; set the heartbeat timeout 2–3× the interval | [Long-running activity](https://docs.temporal.io/design-patterns/long-running-activity) |
| `TRY_CANCEL` is the default activity cancellation type; `WAIT_CANCELLATION_COMPLETED` holds the call until the activity acknowledges; `CancellationScope.nonCancellable` shields its activities | [Cancellation](https://docs.temporal.io/develop/typescript/cancellation) |
| Retry defaults: 1 s initial, coefficient 2, max 100× initial, unlimited attempts | [Retry policies](https://docs.temporal.io/encyclopedia/retry-policies) |
| A local activity is at-least-once and reruns if the workflow task fails before its marker; it can't heartbeat; it should finish in seconds; signals wait for it | [Local activities](https://docs.temporal.io/local-activity) |
| Payloads: 2 MB error, 512 KB warning; 4 MB per gRPC message and per history transaction | [Self-hosted defaults](https://docs.temporal.io/self-hosted-guide/defaults), [Blob size limit](https://docs.temporal.io/troubleshooting/blob-size-limit-error) |
| History: warning at 10,240 events or 10 MB, termination at 51,200 or 50 MB; `continueAsNewSuggested`, `historyLength` | [Self-hosted defaults](https://docs.temporal.io/self-hosted-guide/defaults), [WorkflowInfo](https://typescript.temporal.io/api/interfaces/workflow.WorkflowInfo) |
| Wait for handlers before continue-as-new; never continue as new in a handler | [Continue-as-new](https://docs.temporal.io/develop/typescript/continue-as-new) |
| A child that continues as new is one execution to its parent | [Child workflows](https://docs.temporal.io/child-workflows) |
| A workflow signals another through `getExternalWorkflowHandle`; it can't send an update; update validators are synchronous and reject by throwing | [Message passing](https://docs.temporal.io/develop/typescript/message-passing) |
| An accepted update's request is recorded in its `WorkflowExecutionUpdateAccepted` event; a rejected update is never written to history; a replay runs no validator | `@temporalio/proto` (`acceptedRequest`; `EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_REJECTED`: "never written to history"), `@temporalio/workflow` (`doUpdate` runs the validator only on `runValidator`) |
| `executeUpdate` resends and polls until the outcome, with no deadline of its own; a worker's `NativeConnection` turns a `withDeadline` deadline into each RPC's relative timeout, which the core client's retries reapply per attempt, and ignores an abort signal; the SDK puts an update's id on its handler's log lines | `@temporalio/client` (`_startUpdateHandler`, `pollForUpdateOutcomeWithContext`), `@temporalio/worker` (`NativeConnection.sendRequest`), `@temporalio/core-bridge` (`sdk-core` `grpc.rs` `req_cloner`), `@temporalio/workflow` (`workflowLogAttributes`) |
| `patched()` and `deprecatePatch()`; `runReplayHistories` | [Versioning](https://docs.temporal.io/develop/typescript/versioning), [Testing](https://docs.temporal.io/develop/typescript/testing-suite) |

## Units

| Unit | Durable id | Storage |
|-|-|-|
| A wake's routing | The `inbound/ready` event id | Its writes: a Defer, an interrupt request, or an owed `turn/wake` |
| A turn | `turns.execution_key`, the turn workflow's id: the lane job id, `handle-message:<turn/wake event id>`, hashed as the dispatcher hashes it ([Surface](orchestration-temporal.md#surface)) | `turns` |
| A turn's frozen inputs | `turn_id` | `turn_inputs` |
| An iteration | `(turn_id, iteration)`: the workflow's loop counter, carried across continue-as-new | `turn_iterations` |
| A tool call | `(turn_id, iteration, position)`: the call's index among the iteration's `tool_use` blocks | `turn_tool_results` |
| A lease on a row | `10 × generation + info.attempt`: the turn's pause generation, which the workflow passes to `llmIteration`, `toolCall`, `completeIteration` and `degradedReply`, and the activity's attempt number. No leased activity has more than 9 attempts (each has at most 5), and a resume at generation g follows every lease of generation g − 1, so a later invocation always holds the larger number, whatever order the invocations reach Postgres; with `MAX_PAUSES` at 50 the largest attempt-derived lease is 505. A row inserted without a claim (the cap row, a `synthetic` row) carries its inserting activity's lease and is never claimed. `interruptTurn`, which retries without limit, writes its rows with `10 × generation + 9`, `generation` being `turns.pauses` read under the conversation lock, above every lease of its generation and 509 at most; its turn is terminal once it commits, so nothing claims them | `lease` on `turn_iterations` and `turn_tool_results` |
| A pause | Its **generation**: `turns.pauses` after the pause's own increment, 1 for a turn's first pause; 0 before any | `turns.pauses` |
| An interrupt request | The requesting wake's `inbound/ready` event id | `turns.interrupt_wake_id` |
| A reply's delivery to a session | `(reply_message_id, session_id, part)` | `reply_deliveries` |

A turn of rows a failed turn released is a new turn, with its own rows and user row ([turn-batching.md → What reads the turn](turn-batching.md#what-reads-the-turn)).

## Storage

Every table has `id` (UUIDv7) and `created_at`. The turn tables are in `agent/store/` (`schema/turns.ts`), `reply_deliveries` in `transport/store/`. Each enum value lands in the build step whose code first writes it, with the arms every exhaustive match over its enum gains ([Build order](#build-order)).

### `turns`: what slice 6 adds

```sql
turn_status            += 'paused', 'interrupted'
turn_failure_kind      += 'bad_request', 'auth', 'billing', 'provider_unavailable', 'timed_out',
                          'cancelled', 'terminated', 'released', 'operator'
turn_pause_reason AS ENUM ('auth', 'billing', 'provider_unavailable', 'timed_out');
turn_settlement_wake  += 'redriven'                    -- the reconciler's one re-drive; Consume moves it to 'consumed'

turns.pause_reason      turn_pause_reason      -- set exactly in paused
turns.pauses            integer NOT NULL       -- the generation; Admit writes 0
turns.resumed_at        timestamptz            -- null until the first resume; Resume writes now(); liveness ages an open turn from it
turns.interrupt_wake_id text                   -- set once, never cleared
UNIQUE INDEX uq_turns_interrupt_wake (interrupt_wake_id) WHERE interrupt_wake_id IS NOT NULL
UNIQUE INDEX uq_turns_open (conversation_id) WHERE status IN ('open', 'paused')       -- widened
INDEX turns_settlement_owed_idx ON (created_at) WHERE settlement_wake = 'owed'                    -- the reconciler's scan
CHECK chk_turns_pauses:        pauses >= 0
CHECK chk_turns_pause_reason:  (status IN ('paused')) = (pause_reason IS NOT NULL)
CHECK chk_turns_interrupt:     interrupt_wake_id IS NULL OR batch_source = 'user'
CHECK chk_turns_interrupted:   status NOT IN ('interrupted') OR interrupt_wake_id IS NOT NULL
CHECK chk_turns_released:      failure_kind IS DISTINCT FROM 'released'
                                 OR (interrupt_wake_id IS NOT NULL AND user_message_id IS NULL)
CHECK chk_turns_reply:         (status IN ('completed', 'interrupted')) = (reply_message_id IS NOT NULL)       -- widened
CHECK chk_turns_user_message:  status NOT IN ('completed', 'interrupted') OR user_message_id IS NOT NULL     -- widened
CHECK chk_turns_settlement_wake: (settlement_wake <> 'none') =
        (status IN ('completed', 'interrupted', 'failed')
         AND (cardinality(deferred_ids) > 0
              OR (status IN ('failed') AND failure_kind IN ('abandoned', 'released')))))      -- widened
```

`execution_key` holds the workflow id. `created_at` is the claim's time and the pause clock's origin. A value added by `ADD VALUE` and a CHECK naming it go in two migrations ([architecture-rules.md](../.agents/rules/architecture-rules.md)); `redriven`, `turns_settlement_owed_idx` and the widened `chk_turns_settlement_wake`, which names no new value, share one. `chk_turns_settlement_wake` is generated DDL; its `interrupted` and `released` terms come with those values. `failure_kind` is NULL outside `failed`, so its term sits under the `failed` guard: bare, it reads NULL on a completed turn with no deferred rows, and the CHECK would pass that turn holding `owed`. `turns` is empty when the major migrates: the table is the train's, created in the same boot.

**Every exit settles the rows deferred to it.** Each terminal transition records the settlement wake when `deferred_ids` is not empty, whatever the kind; `abandoned` and `released` add the turn's own rows to its authority ([turn-batching.md → Admission](turn-batching.md#admission)). After an arming kind the wake meets the cooldown and is spent, and the rows wait for the lapse wake or the next arrival, as turn-batching has it.

| Failure kind | Arms the cooldown | `causeClass` | Own rows | Notice | Written by |
|-|-|-|-|-|-|
| `internal` | Yes | `bug` | `pending`, wait for the lapse wake | Failure | The workflow's Fail; the lane report |
| `bad_request`, `auth`, `billing` | Yes | `B` | As `internal` | Failure | The workflow (`auth`, `billing` at the pause ceiling or at `MAX_PAUSES`) |
| `provider_unavailable`, `timed_out` | Yes | `A` | As `internal` | Failure | The workflow at the pause ceiling or at `MAX_PAUSES`; `timed_out` also for a timeout outside `pausable` |
| `abandoned` | No | — | In the settlement wake | None | The [reconciler](#stranded-work-and-the-reconciler) |
| `released` | No | — | In the settlement wake | None | `interruptTurn` before the user row |
| `operator` | No | — | `pending` until the next arrival, which the notice invites | Failure | The workflow, on an operator's [abandon](#controls) (`cogmo turn abandon`) |
| `cancelled`, `terminated` | No | — | As `operator` | Failure: the cancel exit's for `cancelled`, the lane report's for `terminated` | A native cancel; the lane report |
| `rows_deleted` | No | — | None left | None | Admission replay; `prepareTurn` before the user row |

`causeClass` is `conversation/cooldown/entered`'s, derived from the kind (`agent/turn/fail-turn.ts`).

### `turn_inputs`

`turn_id` (UUID FK `turns.id`, NOT NULL, UNIQUE) and `inputs` (JSONB NOT NULL, `FrozenTurnInputsSchema`): the snapshot (profile, model, summarization model), the frozen tool table as text, voice mode, core-memory scope, model limits, the previous reply's token counts (`lastTokens`, null before the first reply; its input count may be null), and the view's pins: the compaction cutoff (the summary the view loads under: the one the turn stored, else the one it loaded, null for none), the attachment cutoff, the epoch's `system_prompt_snapshots` id, and `viewRewrite`. Insert-once through `ON CONFLICT (turn_id) DO UPDATE` with a no-op SET, returning the stored row.

`viewRewrite` (`ViewRewriteSchema`) is null when the rows under the pins render the view, and otherwise records how compaction rewrote it: `{ summary, keptFromMessageId }`, the summary the view leads with (null for a cut) and the first row it keeps. A cut leads with the truncation marker when that row is not a user row. It is set for a Strategy 3 cut, which also drops any summary ahead of it; for a summary the turn didn't store (capped at `max_tokens`, or its write failed); and for one whose cutoff a concurrent `/compact` stored first with other text. A cut never splits a `tool_use` from its result: truncation snaps back to the assistant row. `rebuildTurnView` (`agent/handle-message/rebuild-turn-view.ts`) rebuilds the view from the pins and committed rows, byte for byte what `prepareTurn` built: the epoch's system prompt and the frozen tools, then the rows through the turn's own under the pinned summary and attachment cutoff, the rewrite, the thinking strip and the stored turn context.

### `turn_iterations`

| Column | Type | |
|-|-|-|
| `turn_id` | UUID FK `turns.id`, NOT NULL | |
| `iteration` | integer NOT NULL, `CHECK (iteration >= 1)` | UNIQUE `(turn_id, iteration)` |
| `lease` | integer NOT NULL, `CHECK (lease >= 1)` | The [lease](#units) that last claimed the row; only it writes the outcome |
| `status` | `turn_iteration_status` NOT NULL: `open`, `awaiting_tools`, `completed`, `degraded`, `interrupted`, `failed` | |
| `outcome` | JSONB, `TurnIterationOutcomeSchema`, discriminated on `kind` | `drained`: content blocks (tool inputs canonical), stop reason, model, usage, `repaired`, the `emitted` ledger, the request head, reported transformations, the post-stream verdict and the synthetic messages a repair added. `partial`: the `emitted` ledger an attempt checkpointed, and the head if a request was sent |
| `degrade_reason` | `turn_degrade_reason`: `empty_end_turn`, `stream_truncation`, `refusal`, `context_overflow`, `max_tokens`, `stuck_loop`, `stuck_loop_cumulative`, `iteration_cap` | |
| `apology` | text | Written once, by `degradedReply` |

```sql
CHECK chk_turn_iterations_outcome: CASE status
  WHEN 'open'        THEN outcome IS NULL
  WHEN 'failed'      THEN outcome IS NULL                         -- keeps what it held
                          OR COALESCE(outcome->>'kind', '') IN ('drained', 'partial')
  WHEN 'degraded'    THEN COALESCE(outcome->>'kind', '') =
                          CASE WHEN degrade_reason IN ('stuck_loop', 'stuck_loop_cumulative') THEN 'drained' ELSE 'partial' END
  WHEN 'interrupted' THEN COALESCE(outcome->>'kind', '') = 'partial'
  ELSE COALESCE(outcome->>'kind', '') = 'drained' END            -- awaiting_tools, completed
CHECK chk_turn_iterations_degrade: (status IN ('degraded')) = (degrade_reason IS NOT NULL)
CHECK chk_turn_iterations_apology: apology IS NULL OR status IN ('degraded')
```

`interrupted` and its arm of `chk_turn_iterations_outcome` land in build step 8, with the turn's `interrupted`.

### `turn_tool_results`

| Column | Type | |
|-|-|-|
| `turn_id`, `iteration` | FK `(turn_id, iteration)` → `turn_iterations`, NOT NULL | |
| `position` | integer NOT NULL, `CHECK (position >= 0)` | UNIQUE `(turn_id, iteration, position)` |
| `lease` | integer NOT NULL, `CHECK (lease >= 1)` | The [lease](#units) that last claimed the row |
| `tool_use_id`, `tool_name` | text NOT NULL | From the stored content, for pairing and Class D |
| `status` | `turn_tool_result_status` NOT NULL: `started`, `settled`, `synthetic` | |
| `outcome` | JSONB, `TurnToolOutcomeSchema`, discriminated on `kind`: `ok { content }`, `rejected { message }`, `error { message }`, `unknown`, `synthetic { content }` | `unknown`: no attempt settled, so the effect may or may not have happened, and the model is told so |
| `synthetic_reason` | `turn_tool_synthetic_reason`: `volume_nudge`, `cut_off`, `unknown_tool`, `not_started`, `call_cap` | |

```sql
CHECK chk_turn_tool_results_outcome: CASE status
  WHEN 'started' THEN outcome IS NULL
  WHEN 'settled' THEN COALESCE(outcome->>'kind', '') IN ('ok', 'rejected', 'error', 'unknown')
  ELSE COALESCE(outcome->>'kind', '') = 'synthetic' END
CHECK chk_turn_tool_results_synthetic: (status IN ('synthetic')) = (synthetic_reason IS NOT NULL)
```

The `started` row is the durable tool-start marker: written before the handler runs, so a call whose effect may have committed is never recorded as not started. Positions are bounded by the response's `max_tokens`; those past `MAX_CALLS_PER_ITERATION` (64) are `synthetic` `call_cap`, written in one statement.

### `reply_deliveries`

One row per reply, session and part: the obligation to deliver, recorded in the transaction that persists the reply.

| Column | Type | |
|-|-|-|
| `reply_message_id` | UUID FK `messages.id`, NOT NULL | UNIQUE `(reply_message_id, session_id, part)` |
| `owner_workflow_id` | text NOT NULL | The workflow that owes the delivery: the turn's `execution_key`, or from the stage series the stage job's id |
| `session_id` | UUID FK `channel_sessions.id` ON DELETE CASCADE, NOT NULL | |
| `part` | `reply_delivery_part` NOT NULL: `text`, `voice` | |
| `status` | `reply_delivery_status` NOT NULL: `owed`, `streamed`, `delivered`, `skipped`, `failed` | |
| `reason` | `reply_delivery_reason`: `refused`, `no_text`, `out_of_attempts` | `(status IN ('owed', 'streamed', 'delivered') AND reason IS NULL) OR (status = 'skipped' AND reason IN ('refused', 'no_text')) OR (status = 'failed' AND reason = 'out_of_attempts')`, NULL-safe |

`INDEX reply_deliveries_owed_idx ON (created_at) WHERE status = 'owed'`.

```mermaid
stateDiagram-v2
  [*] --> owed
  [*] --> streamed
  [*] --> skipped: no_text
  owed --> delivered
  owed --> skipped: refused, no_text
  owed --> failed: out_of_attempts
```

| From | To | By | Guard |
|-|-|-|-|
| — | `owed`, `streamed`, `skipped` | The reply's persist | In its transaction |
| `owed` | `delivered`, `skipped` | `deliverToSession` | `WHERE status = 'owed'` |
| `owed` | `failed` | `failDelivery`, after `deliverToSession` runs out | `WHERE status = 'owed'` |
| `streamed`, `delivered`, `skipped`, `failed` | deleted | `sweepTurnRows`, with its turn's child rows | The turn terminal and older than the namespace's retention, or failed by the reconciler |
| any | deleted | `sweepTurnRows` | Older than the namespace's retention, its owner closed or unknown; an `owed` row so deleted is a lost reply ([Failure modes](#failure-modes)) |

### Retention

A Schedule, `turn-retention` (hourly; one activity `sweepTurnRows`, 5 min, 1 min heartbeat, 3 attempts), deletes, for each terminal turn older than the namespace's retention or failed by the reconciler: its child rows, its `reply_deliveries` rows past `owed`, and the generated objects under its positions' prefixes that no `settled` row names (not built: generated objects are not yet keyed by position, [Build order](#build-order) item 6); and every `reply_deliveries` row older than the namespace's retention whose owner the server reports closed or doesn't know: one past `owed`, and one still `owed`, which loses that reply to its session. On that age path, a row whose owner is open is kept. The activity takes a Temporal client by injection, as the reconciler's do. `turns` rows are kept: once a batch's rows are released, the row is the only record of its membership.

The activity reads the retention once, then runs two paths, each at most 10 transactions of 100 rows; the rest wait for the next run. The **terminal path** reads, oldest first, the terminal turns that still have child rows or reply rows past `owed` and no `owed` reply row, claimed before the cutoff (a turn's age is its `created_at`) or failed `abandoned`, `FOR SHARE`; locks their iterations; and deletes their tool results, iterations and inputs, then their reply's rows past `owed`, in one transaction. A terminal turn takes no other write to those rows, so the status read is the guard. A turn whose reply is still `owed` keeps its rows, since delivery rebuilds the reply from them; once the age path deletes that row, the next run sweeps the turn. Which `turn_status` values are terminal is one map over the enum (`TERMINAL`, `agent/store/turns.ts`), which the sweep and the reconciler's settlement scan read, so a new value takes a side. The **age path** then reads the delivery rows created before the cutoff in id order, asks each owner once per run outside any transaction, and deletes a page's rows of closed and unknown owners in one, re-checking the age; each page that deleted an `owed` row logs a warning once it commits. The activity heartbeats and stops before its next batch or owner read once its attempt is cancelled or timed out. Heartbeats don't extend the 5 minute start-to-close and the client's calls carry no deadline of their own, so the age path stops reading owners 3 minutes into the attempt and waits at most 1 minute for any one read, leaving its row unresolved; it then deletes the page's rows already resolved and ends the run: each run deletes what it resolved, however slow the owner reads. Each read's call carries a gRPC deadline 5 seconds past that wait, so a stalled call ends within 4 min 5 s of the attempt's start; the deadline is per request, so a call the client retries can run that much longer in the background, with no effect on the sweep, whose wait has ended. The result counts the turns swept, the delivery rows deleted and, of those, the `owed` ones (`lostDeliveries`). Residual: each run's age path starts from the oldest row, so more than 1,000 aged rows whose owners still run hide the rows behind them until those owners close.

## States

**Lock order:** the `conversations` row, the `turns` row, the `turn_iterations` row, the `turn_tool_results` row. A transaction takes them in that order and never takes an earlier one after a later one. **No external call runs inside a transaction:** the transactor re-runs a transaction on `40001`, so a provider call, an upload or a send happens before or after it.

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
| — | `open` | `admitTurn` | [Admission](turn-batching.md#admission); a replay of a terminal key is `settled`, of an `open` or `paused` one `admitted` | As Admit; `pauses = 0` |
| `open`, `paused` | same | Defer, by `routeWake` or `admitTurn` | `WHERE id AND status IN ('open','paused')` | As Defer |
| `open`, `paused` | same | `requestInterrupt`, by `routeWake` under `interrupt` | `WHERE id AND status IN ('open','paused') AND batch_source = 'user' AND interrupt_wake_id IS NULL` | `interrupt_wake_id`, beside the Defer |
| `open` | `paused` | `pauseTurn(generation)` | `WHERE id AND status = 'open' AND pauses = generation - 1`; a retry that finds the turn `paused` at this generation is this pause, already applied, and returns `paused` | `pause_reason`; `pauses = generation` |
| `paused` | `open` | `resumeTurn(generation)` | `WHERE id AND status = 'paused' AND pauses = generation AND interrupt_wake_id IS NULL`; a retry that finds the turn `open` at this generation is this resume, already applied, and returns `resumed`; one that finds it `paused` at this generation with a request returns `interrupt_requested` and writes nothing | `pause_reason = NULL`; `resumed_at = now()` |
| `open` | `completed` | `persistTurn` | Complete | As Complete; the `reply_deliveries` rows |
| `open`, `paused` | `interrupted` | `interruptTurn` | `WHERE id AND status IN ('open','paused') AND interrupt_wake_id IS NOT NULL AND user_message_id IS NOT NULL` | `pause_reason = NULL`; the kept transcript; `reply_message_id`; rows `answered`; iterations closed ([below](#iteration)); the settlement wake |
| `open`, `paused` | `failed` (`released`) | `interruptTurn` | The same, with `user_message_id IS NULL` | `pause_reason = NULL`; rows `pending`; the settlement wake |
| `open`, `paused` | `failed` | `failTurn` (`turn/fail-turn.ts`, over the kind) | `WHERE execution_key AND status IN ('open','paused')` | `failure_kind`; `pause_reason = NULL`; the rows `pending`; iterations `open`, `awaiting_tools`, `interrupted` to `failed`; `started` tool rows to `settled` `unknown`; per the kind table, the keyed cooldown write with the owed `conversation/cooldown/lapse-armed`; the settlement wake |

Illegal: every other transition, and any write to a terminal turn but Consume and the reconciler's re-drive ([turn-batching.md → States](turn-batching.md#states)).

The request has no status of its own: `interrupt_wake_id` is set once and never cleared, and the turn's status says what became of it ([Busy policy and interrupt](#busy-policy-and-interrupt)).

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

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `open` | `llmIteration(n)` | The turn read `FOR SHARE` as `open` with no request; keyed insert on `(turn_id, n)`; `n = 1` or iteration `n-1` `completed` | `lease` |
| `open` | `open` | `llmIteration(n)` | The turn read `FOR SHARE` as `open` with no request; `WHERE status = 'open' AND lease < mine` | `lease = mine` |
| `open` | `awaiting_tools` / `completed` / `degraded` | `llmIteration(n)` | The turn read `FOR SHARE` as `open` with no request; `WHERE status = 'open' AND lease = mine` | `outcome`; `degrade_reason`; for `awaiting_tools`, the `synthetic` rows of intercepted positions, with its lease |
| — | `degraded` | `degradedReply` at the cap | The turn read `FOR SHARE` as `open`; keyed insert on `(turn_id, n+1)`, `n` the cap | `lease`, `degrade_reason = 'iteration_cap'`, `outcome` (`partial`, empty) |
| `open` | `interrupted` | `llmIteration(n)` acknowledging a cancel, or at a fence that reads the request | The turn read `FOR SHARE` as `open` with `interrupt_wake_id` set, the lease of its generation or a later one; `WHERE status = 'open' AND lease = mine` | `outcome` (`partial`): what it streamed, and the head once a fence passed (`recordInterruptedFragment`) |
| `open` | `interrupted` | `interruptTurn` | In its transaction, which holds the turn | `outcome` (`partial`, empty) |
| `awaiting_tools` | `completed` | `completeIteration(n)`, `interruptTurn` | `completeIteration`: the turn read `FOR SHARE` as `open`; `interruptTurn`: in its transaction (`closeInterruptedTurnRows`). `WHERE status = 'awaiting_tools'` | `started` positions `settled` `unknown`; positions with no row `synthetic` `not_started`, with the activity's lease (`interruptTurn`'s, [Units](#units)) |
| `awaiting_tools` | `degraded` | `completeIteration(n)` | The turn read `FOR SHARE` as `open`; Class D trips | `degrade_reason`; the `drained` outcome and the settled rows kept; `started` positions `settled` `unknown`; positions with no row `synthetic` `not_started`, with its lease |
| `degraded` | `degraded` | `degradedReply` | The turn read `FOR SHARE` as `open`; `WHERE apology IS NULL` | `apology` |
| `open`, `awaiting_tools`, `interrupted` | `failed` | Fail | In Fail's transaction | — |

A cancelled attempt that reads the turn `open` with no request (a server timeout, or an abandon) writes nothing and exits: a timeout's retry claims the row, and an abandon goes to `decide`. One that reads it `open` with a request stores its fragment and exits; `interruptTurn` closes any other `open` iteration with an empty one. One that reads the turn terminal returns `stale`. `interruptTurn` leaves a `completed` or `degraded` last iteration as it is, an outcome committed before the request, and the kept transcript follows it ([Busy policy and interrupt](#busy-policy-and-interrupt)). A `failed` iteration on a held turn is a bug, and `interruptTurn` throws on it: only Fail's close writes `failed`, in the transaction that makes the turn terminal.

**A paused turn is not runnable.** Every guard and fence that reads the turn `open` reads `paused` as it reads a terminal status: the write returns `turn_stale` and each use case its stale value, writing nothing. Only a late attempt of the generation before the pause can meet it, since the workflow pauses only once the activity's attempts are spent. After the resume the turn is `open` at the next generation, and every guard compares it with the attempt's: a leased write whose lease's generation (`⌊lease / 10⌋`) is below `turns.pauses` returns `turn_stale`, `llmIteration`'s ownership read returns `stale` before any provider call, and `prepareTurn`, which takes the generation, builds nothing for a turn past it, and writes nothing once the turn's generation changed under its build: the user row is set only on a turn `open` at the generation the build read (`setTurnUserMessage`'s conditional UPDATE), and the `rows_deleted` Fail, the summary, epoch and turn-context writes, the rejection marks and the freeze each read that generation under the conversation's lock.

### Tool call

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `started` | `toolCall` | Keyed insert; the turn read `FOR SHARE` as `open`, then the iteration `FOR SHARE` as `awaiting_tools` | `lease` |
| `started` | `started` | `toolCall` | The same reads; `WHERE status = 'started' AND lease < mine` | `lease = mine` |
| — | `synthetic` | `llmIteration`, `completeIteration`, `interruptTurn` | Keyed insert inside the iteration's guarded transition above | `outcome`, `synthetic_reason`, the activity's lease (`interruptTurn`'s, [Units](#units)) |
| `started` | `settled` | `toolCall` after the handler | The turn read `FOR SHARE` as `open`; `WHERE status = 'started' AND lease = mine` | `outcome`; for an `in_settle` tool with an `ok` outcome, then the handler's rows |
| `started` | `settled` (`unknown`) | `completeIteration`, `interruptTurn`, Fail | Inside the guarded transition that closes the iteration, or Fail's; `WHERE status = 'started'` | `outcome` |

**What the guards enforce.** The tables above are every write to an iteration or tool row. Each, but Fail's and Interrupt's, reads the turn `FOR SHARE` as `open` in its own transaction and returns `stale`, writing nothing, when it finds the turn otherwise. A transaction that commits after Fail or Interrupt reads the terminal status: directly, or, when its snapshot predates their commit, its `FOR SHARE` read of the row they updated raises `40001` and the transactor's retry ([store-pattern.md](../.agents/rules/store-pattern.md)) reads it. One that commits first is outside the snapshot Fail took at its conversation write, so Fail can leave its row `started` or `open`; the handler or provider call it admitted may begin before or after Fail commits, and its effect or bill may land, but its settle or outcome write then reads the turn terminal and returns `stale`. Such a row stays under the failed turn until retention: a residual readers ignore, since every reader of a terminal turn goes by its status. A handler whose `signal` aborted on a timeout settles nothing, and its retry runs.

Each transition is a `tx`-first store method (`agent/store/turn-iterations.ts`) returning `transitioned` (`claimed` for a claim, `closed` for Fail's and the interrupt's closes), `stale` with the row found, `turn_stale` with the turn's status, or `not_found`; a claim of iteration `n` before iteration `n-1` completed returns `out_of_order`, a claim or an outcome on a turn carrying a request returns `interrupt_requested`, writing nothing, and a tool start on an iteration not `awaiting_tools` returns `iteration_stale`. One use-case file per activity ([state-machines.md](../.agents/rules/state-machines.md)).

## Routing a wake

`route-wake` is the one function on `inbound/ready`, unlaned (`defineFunction({ id: "route-wake", trigger: "inbound/ready", workflowType: "routeWakeWorkflow" })`). Its activity `routeWake` (30 s; 10 attempts, intervals to 1 min) runs one transaction behind the conversation write; the first row that matches decides:

| Wake | Held turn | Policy | Writes | Result, then |
|-|-|-|-|-|
| `window` | One whose `interrupt_wake_id` is this wake | — | — | The recorded answer, `interrupt { turnId, executionKey }`, whatever the turn's status now |
| `window`, no authorised row | any | — | — | `none` |
| `window`, trigger row `user` and `pending` | `user`, no request | `interrupt` | Defer; `interrupt_wake_id` | `interrupt`: the workflow signals `turnInterrupt` through `getExternalWorkflowHandle`. Not-found (`ExternalWorkflowExecutionNotFound`) is success; any other failure is logged at warning with the ids, and the run completes: the request is in Postgres for the next safe point |
| `window`, trigger row `user` and `pending` | `user`, a request recorded | `interrupt` | Defer | `deferred`: the request ends a pause at once, so no pause notice |
| `window` | `paused` | otherwise | Defer | For a `user` trigger, `notify_paused { turnId, generation }`: `notifyPaused` (30 s, 3, best-effort); otherwise `deferred` |
| `window` | `open` | otherwise | Defer | `deferred` |
| `window` | none | — | Owed `turn/wake` | `forwarded` |
| `settlement`, `cooldown_lapse` | any | — | Owed `turn/wake` | `forwarded`: authority and Consume are admission's |

A window event without an `origin` reads as `window`. `turn/wake` carries `{ conversationId, wakeEventId, origin, triggerInboundId, turnId? }`, id `turn-wake-<inbound/ready id>`, in `OWED_EVENT_TYPES` with admission as its consumer guard ([owed-events.md](owed-events.md#consumer-guards)). A retried `routeWake` appends the same ids again, which changes nothing a wake reads. A redelivery past retention re-routes against the current rows: whatever is still `pending` is still owed.

**Window traffic stays off the lane while a turn is held.** A window wake that finds a held turn writes Postgres, not the lane. The lane still gets a job per wake that found no turn held, one settlement wake per turn exit and at most one re-drive of it, one lapse wake per failure streak, one per stage, and a signal per relay redelivery of those. A hold long enough for these to matter shows as the lane's `backlog` alarm (`laneAlarm`); the operator abandons the held turn.

## The workflow

`turnWorkflow` in `agent/handle-message.workflow.ts`: `defineFunction({ id: "handle-message", trigger: "turn/wake", workflowType: "turnWorkflow", concurrency: conversationTurnLane })`, the lane `{ scope: "conversation-turn", key: conversationId, limit: 1 }`.

**Input:** the `turn/wake` event; after a continue-as-new, `carried: { turnId, generation, deadline, next }`, where `next` is `{ step: "prepare" }` or `{ step: "iteration"; iteration }`, the activity the continued run starts with.

**Phases**, through `turnStateQuery`:

```ts
type TurnPhase =
  | { kind: "admitting" }
  | { kind: "preparing"; turnId: string }
  | { kind: "model"; turnId: string; iteration: number }
  | { kind: "tools"; turnId: string; iteration: number; running: number; settled: number }
  | { kind: "closing"; turnId: string; iteration: number; step: "complete" | "degrade" }
  | { kind: "paused"; turnId: string; iteration: number | null; reason: TurnPauseReason; resumeAt: number; deadline: number; generation: number }   // iteration null: preparation
  | { kind: "interrupting"; turnId: string }
  | { kind: "finishing"; turnId: string; step: "stream" | "targets" | "persist" | "deliver" | "announce" }
  | { kind: "failing"; turnId: string | null; failureKind: TurnFailureKind }
  | { kind: "done"; outcome: "skipped" | "completed" | "interrupted" | "superseded" | "failed" };
```

### Controls

- Signal `turnInterrupt` (`agent/handle-message/turn-interrupt.ts`), no payload: it only wakes the run, and `loadTurnFlags` decides. The handler counts signals (`signalled`). A watcher on a running `llmIteration`'s scope reads `loadTurnFlags` at each new count and cancels the step only when `interruptRequested`, so a stray or duplicate signal cancels nothing. The pause wait wakes when `signalled` passes `seen`, which the run sets before each read, so a signal that brings no request costs one read.
- Update `turnControl` (`agent/handle-message/turn-control.ts`): `{ action: "resume_now"; generation }` or `{ action: "abandon" }`. An accepted update's request and id are recorded in history and a rejected one's are not, so the validator first parses its whole argument list strictly, one request and no other field or argument, and checks the update id against the two forms the senders mint: a lowercase UUID (the CLI's) and `turn-resume-<turnId>-<generation>` (`resume-paused-turn`'s request id). It refuses anything else with the fixed failure type `invalid_request`, which echoes none of it and which no sender sends.
- **Rejections.** `rejectTurnControl` then rejects with a reason, the rejection's failure type: `phase` for either action once the run has stopped accepting controls, for `abandon` in `admitting`, `interrupting`, `finishing`, `failing` and `done`, and for `resume_now` of the generation `pauseTurn` is pausing the turn at, which the database holds paused before the phase does; `not_paused` for any other `resume_now` outside `paused`; `stale_generation` for `resume_now` of another generation; `pending` for either action while one of its kind is pending. The handler records the request and waits for `decide` to answer it: `resumed`, `abandoned`, or `superseded { by: "deadline" | "interrupt" | "abandon" | "completed" | "failed" }`. `turnControlsQuery` returns which actions are pending and whether the run accepts more.
- **Senders**, `cogmo turn resume|abandon` and `resumePausedTurn`, mint one update id per request, reused by every resend and retry, and resend a `phase` rejection three times at 1 s. Each starts one deadline per request before it reads the turn: 20 s at the activity attempt's start, inside its 30 s, and 60 s in the CLI once bootstrap, which writes, has finished; an abandon during a model call waits for the step's cancellation or its heartbeat timeout. One latched deadline on the process's monotonic clock bounds the read, each send and each resend wait. It bounds the wait, not the result: an answer that arrives is taken, since it says what the workflow did. Work the deadline has abandoned settles unobserved, and a late failure is logged by ids and error name. No send or resend starts past the deadline, nor a wait it would outlast. `withDeadline` bounds each RPC by the time left ([Temporal behaviour relied on](#temporal-behaviour-relied-on)). Past the deadline, on a server the connection can't reach, or on its load refusal (`RESOURCE_EXHAUSTED`), the request is `unreachable`: the activity's attempt fails retryable and the CLI prints it and exits 1.
- **Before a continue-as-new and before the return**, the run answers every pending request, stops accepting controls, then awaits `allHandlersFinished`. An update accepted during that await would wait for a `decide` that never runs, so the validator rejects it with `phase`.
- **Abandon's answer** follows Fail's verdict: `armed`, `failed` and `no_turn` answer `abandoned`, and so do `superseded`, since an earlier attempt of the same write applied it, and `conversation_not_found`, which leaves no turn to hold; `settled { status }` answers `superseded { by: status }`, `interrupt` for an `interrupted` turn.
- **The interrupt's answers.** A request pending when `decide` takes the interrupt is answered `superseded { by: "interrupt" }`. The run returns `{ status: "interrupted", turnId, stop: "interrupted" | "released" }`; `interruptTurn`'s `terminal` ends it `superseded`, as `turn_failed` does.
- **Abandon cancels the current step.** Each step runs in a cancellable scope of its own, a tool group's calls in one, which a watcher cancels once an abandon is pending: `prepareTurn`, `toolCall`, `completeIteration` and `degradedReply` cancelled with `TRY_CANCEL`; `llmIteration` with `WAIT_CANCELLATION_COMPLETED`, so the abandon waits for the acknowledgement, or for the attempt's heartbeat timeout if its beats stop. An attempt that doesn't watch its signal runs on, fenced by the turn's status: its writes read `stale`. An abandon pending when the step ends fails the turn whatever the step returned: a value, a failure out of attempts or the cancellation. Admission, the pause's own activities, the exit's writes and `finishing` run in no such scope; an abandon accepted during a pause activity is taken at the next decision. Then Fail with `operator`.
- **A request still pending when the run ends** is answered `superseded { by: "completed" }` after a completion, else `superseded { by: "failed" }`.
- **A native cancel** answers the pending requests `superseded { by: "failed" }`, then runs the cancel exit.

`cogmo turn resume <conversation-id>` and `cogmo turn abandon <conversation-id>` (`cli/turn.ts`) read the held turn and its generation from Postgres, send `turnControl` to the `execution_key` as a sender, and print one line of ids and kinds: the answer, `no_turn` when the conversation holds none, the rejection, `not_running` when the workflow is closed or unknown, or `unreachable`. They exit 0 for `resumed`, `abandoned` and `superseded`, else 1. Abandon asks no confirmation.

### Decide

`decide` runs at every safe point outside a pause: after admission, at the start of each iteration, before each tool group (the first included, so a request that arrived while `llmIteration` returned `tools` closes every call `not_started`), before `completeIteration`, and first after a continue-as-new. A pause has its own two decisions. At pause entry the pure `pauseEntry` fails the turn at or past `deadline`, then at `MAX_PAUSES`, and otherwise pauses it; a turn already terminal is caught by `pauseTurn`'s `stale`. At each pause wake `decidePaused` reads `loadTurnFlags` and takes the rows below; at every other safe point `decide` takes rows 1, 3 and 4, and otherwise goes on. Each takes the first that holds:

| Precedence | Condition | Does |
|-|-|-|
| 1 | The turn is terminal | Ends the run with no write: another writer settled it |
| 2 | Paused and `deadline` reached | Fail with the pause reason |
| 3 | An `abandon` pending | Fail with `operator` |
| 4 | An interrupt recorded | [`interruptTurn`](#busy-policy-and-interrupt) |
| 5 | Paused, `resume_now` for this generation pending | `resumeTurn`, then the paused activity again |
| 6 | Paused, the timer due | The same |
| 7 | Otherwise | Paused: sleep to the next timer or `deadline`, racing the controls; else go on |

The requests the decision didn't take are answered `superseded` by it. An accepted `resume_now` is answered `resumed` once `resumeTurn` returns `resumed`, its replay included. A `resumeTurn` that returns `interrupt_requested`, for the timer's resume or an operator's, leaves the turn paused, and the paused decision is taken again with the request: the deadline, then an abandon accepted while `resumeTurn` ran, then the interrupt at the paused generation, each answering a pending `resume_now` as above.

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
    stale                  → decide: terminal → done (superseded); else Fail internal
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
→ deliverToSession × owedDeliveryIds → announceReply → emit(cooldown cleared, degraded) → done (completed)
```

- `pausable(f)` wraps `prepareTurn` and `llmIteration`, the two activities that call a provider; it runs `f`, and a failure out of attempts is classified, a `TimeoutFailure` as `timed_out` and anything else through `readActivityFailure`. The pausing kinds are `auth`, `billing`, `provider_unavailable` and `timed_out`. A terminal kind runs [Fail](#failure-exit-and-cooldown-ordering). A pausing kind runs `pauseTurn(generation + 1)`, whose replay after a lost result returns the committed generation, then the notice at generation 1 and `decidePaused` at each wake until it resumes or exits. A pausing kind at or past `deadline`, or at `MAX_PAUSES` (50, per turn, read from `turns.pauses`), fails the turn with its reason at once: no `pauseTurn`, no pause notice. A failure out of attempts of any other activity is terminal: `timed_out` for a `TimeoutFailure`, else `internal`.
- `turn_failed`, from any activity, means another writer settled the turn: the run leaves the turn as it is, writes no exit and returns `superseded`.
- `admitTurn` runs in `CancellationScope.nonCancellable`, so a cancel during admission acts on the turn it admitted or none. A native cancellation (cogmo issues none) is an abandon with kind `cancelled`, its cleanup in a non-cancellable scope.
- `runCalls` walks the call plan, a position, a `parallelSafe` flag and the tool's `retry` class per call, running consecutive parallel-safe calls as one `Promise.allSettled` of `toolCall`s, at most 50 at a time, each through the proxy of its class; a position whose activity runs out of attempts is left to `completeIteration`, which reads it from the rows.
- The ending's `emit`, after the reply is delivered and announced, sends `conversation/cooldown/cleared` when `persistTurn` cleared an epoch, and `conversation/degraded` for a degraded reply, with id `conversation-degraded-<turnId>` and its `runId` the execution key.

**Continue-as-new** happens at an iteration boundary or a resume, with no activity running and every control answered, when `continueAsNewSuggested` or `historyLength` passes 8,000; never while paused. At a resume, `next` names the paused activity, which the continued run runs again. The carried input is under 1 KB; the workflow id survives it, and the lane sees one execution.

**History bound.** An activity costs three events and a workflow task three. One iteration costs at most about `3 × (64 + 4) + 12 ≈ 220` events, and its `decide` before each group, a local-activity marker each, up to about 290; twenty about 5,800; 50 pauses about 750; final delivery three per target, a handful of sessions. A turn past 8,000 continues as new at its next boundary. Payloads are ids and counts; the call plan is under 1 KB.

**No workflow timeout** ([Detecting workflow failures](https://docs.temporal.io/encyclopedia/detecting-workflow-failures)); the pause ceiling and activity timeouts bound the run.

## Activities

Each is a use-case file under `agent/handle-message/`, registered through `createTurnActivities(deps)` and `resultActivity`. Their names, arguments and results are `agent/handle-message/turn-activities.ts`, their timeouts and retries `agent/handle-message/activity-options.ts`, and the four functions `agent/turn-functions.ts`. `failTurnAndArm` is Fail, the use case `failTurn` (`agent/turn/fail-turn.ts`), registered under the name of what it does. **Attempts:** keyed transactions take 5, since a retry after the commit replays and writes nothing; provider and handler work takes 3.

**The exit's writes never run out of attempts.** `failTurnAndArm` and `interruptTurn` retry without limit (1 s doubling to 30 s) inside `CancellationScope.nonCancellable`. A retry policy is per activity, and `interruptTurn` picks its arm inside its transaction, so both its arms share the policy. Each is one Postgres transaction and depends on nothing else, and every outcome is a value: `failTurnAndArm`'s `armed`, `failed` for a kind that arms nothing, `no_turn` when no turn holds the key, `settled` for a turn already terminal, `superseded` and `conversation_not_found`; `interruptTurn`'s `interrupted`, `released` and `terminal`. Only a database error or a bug retries. A timed-out attempt can run on beside its retry; that is safe, since the conversation row lock serialises them and every outcome is a value the later one reads back. The transaction opens with `SET LOCAL lock_timeout = '2s'` and `statement_timeout = '5s'`, per-statement safeguards that end an attempt waiting on a lock or a stalled statement and free its connection; they bound neither pool acquisition nor the whole transaction. A database outage holds the turn, and its lane, in `failing` or `interrupting` until Postgres returns; nothing else of the turn's could progress meanwhile. A bug in the write, a lock on the conversation row that is never released, or a statement always past `statement_timeout` holds them until an operator acts, each attempt failing the same way ([Operability](#operability)); the lane report and the reconciler run the same Fail, and `turnControl` refuses an abandon in `failing` and `interrupting`. A `finishStream(failed)` or `finishStream(stopped)` that runs out of attempts is logged, and the exit goes on to its write; a cancellation of the workflow follows the native-cancel rule ([Shape](#shape)), and `finishStream(complete)` is not part of the exit.

**Heartbeats.** A heartbeating activity runs inside `heartbeating` (`src/temporal/heartbeat.ts`), which takes an interval (5 s here; 10 s for a call that names none), and sets `heartbeatTimeout` to `TURN_HEARTBEAT_TIMEOUT` (`agent/handle-message/activity-options.ts`), set from a measurement by one rule, the **heartbeat rule**: `TURN_HEARTBEAT_TIMEOUT ≥ max(15 s, 2 × the longest gap between beats)` that the [heartbeat-gap test](#tests) measures on CI's runner. The 15 s floor is permanent. The activities share one Node event loop with attachment parsing and the wasm skill host, and a stall past the timeout is a false timeout: a second `llmIteration` under a larger lease, billed again. The constant's comment states the rule and the stall it tolerates; the test prints the longest gap on every run and fails once twice that gap passes the timeout. In production each attempt's end line carries its own longest gap (`maxBeatGapMs`). The SDK's normal throttle interval sends a beat to the server every 80% of the timeout, which is how often a cancel can reach a beating activity; a stall or the network adds to it.

**Local** activities are reads under a second that change nothing ([Local activities](https://docs.temporal.io/local-activity)).

| Activity | Args → result | Kind, timeouts | Attempts | Idempotent on |
|-|-|-|-|-|
| `routeWake` | wake → `interrupt { executionKey }` \| `notify_paused` \| `deferred` \| `forwarded` \| `none` | 30 s | 10 | Defer's appends; the request's unique index; the owed event's id |
| `admitTurn` | conversation, execution key, wake → `admitted { turnId, admittedAt }` (`turns.created_at`, ISO: the pause clock's origin) \| `none` \| `deferred` \| `settled` \| `cooldown { notify, lastErroredAt }` | 30 s | 5 | Replay by `execution_key` and status |
| `notifyInCooldown`, `notifyPaused`, `notifyTurnFailure` | conversation or turn → — | 30 s | 3 | Best-effort |
| `prepareTurn` | turn, generation → `prepared { voice }` \| `turn_failed` | Heartbeat, 10 min | 3 | The user row, summary, snapshot and turn-context rows, `turn_inputs`; nothing for a turn past its generation |
| `llmIteration` | turn, n, generation → `tools { calls }`, each call a position, `parallelSafe` and its tool's `retry` \| `continue` \| `final` \| `truncated` \| `degrade { reason }` \| `interrupted` \| `turn_failed` | Heartbeat, 15 min, `WAIT_CANCELLATION_COMPLETED` | 3 | `(turn_id, n)` and the lease |
| `toolCall` | turn, n, position, generation → `ok` \| `rejected` \| `error` \| `stale` | Heartbeat, 15 min | 3 for `retry: "safe"` and `"in_settle"`, 1 for `"once"` | The row and lease; the tool's own key |
| `completeIteration` | turn, n, generation → `continue` \| `degrade { reason }` \| `turn_failed` | 1 min | 5 | The guarded transition |
| `degradedReply` | turn, reason, generation → — | Heartbeat, 5 min | 3 | `apology` set once |
| `finishStream` | turn, `complete` \| `stopped` \| `failed` → `{ sessions }`: per session, `textCovered` and the positions of the media it sent | 2 min | 3 | Read-and-close of the process's handles |
| `resolveReplyTargets` | turn → session ids, parts and `batch` | **Local**, 5 s | 3 | Read |
| `persistTurn` | turn, targets, streamed → `persisted { replyMessageId, clearedCooldownEpoch, owedDeliveryIds }` \| `turn_failed` | 30 s | 5 | Complete's replay |
| `deliverToSession`, `failDelivery` | delivery row, conversation, turn, and for `deliverToSession` `finishStream`'s sessions (none from the reconciler) → `delivered` \| `skipped` / — | 2 min / 30 s | 5 | `WHERE status = 'owed'` |
| `announceReply` | turn → `announced` \| `unannounced` | 30 s | 5 | Event id `response-ready-<replyMessageId>` |
| `loadTurnFlags` | turn → `{ status, interruptRequested, generation }`; `interruptRequested` from `interrupt_wake_id` | **Local**, 5 s | 3 | Read |
| `pauseTurn` | conversation, turn, reason, generation → `paused { generation }` \| `stale { status, generation }` | 30 s | 5 | Guarded transition behind the conversation write; a replay finding `paused` at its generation returns `paused`. It sends nothing: the workflow runs `notifyPaused` after a `paused` at generation 1 |
| `resumeTurn` | conversation, turn, generation → `resumed` \| `interrupt_requested` \| `stale { status, generation }` | 30 s | 5 | Guarded transition behind the conversation write; a replay finding `open` at its generation returns `resumed`; a turn `paused` at its generation with a request returns `interrupt_requested`, writing nothing |
| `failTurnAndArm` | conversation, execution key, kind, write key → `armed { turnId, lastErroredAt, cooldownSeconds, consecutiveFailures, causeClass }` \| `failed { turnId }` \| `no_turn` \| `settled { turnId, status }` \| `superseded` \| `conversation_not_found`; `turnId` is the turn the key holds, on a replay too | 30 s, non-cancellable | Unlimited | The keyed cooldown write ([turn-batching.md → After a failure](turn-batching.md#after-a-failure)) |
| `interruptTurn` | conversation, turn, the run's generation → `interrupted` \| `released` \| `terminal { status }` \| `conversation_not_found` | 2 min, non-cancellable | Unlimited | Guarded transitions; keyed closing rows; a replay returns `interrupted` or `released` from the committed row, `terminal` only for another terminal status. Its lease's generation is `turns.pauses` read under the lock; one that differs from the run's is logged at error, and the row's is used |
| `emit` | events → — | 30 s | 3, best-effort: telemetry, after the reply or the notice | Event ids |
| `resumePausedTurn` (`resume-paused-turn`) | request id, conversation, turn, generation → `resumed` \| `superseded { by }` (accepted, then `decide` took another exit) \| `rejected { reason }` \| `not_running` (the workflow is closed or unknown); `unreachable` thrown retryable | 30 s | 5 | The update id, the request's event id; the generation check; a sender's deadline ([Controls](#controls)) |

`notifyInCooldown` takes the conversation and the admission's cooldown epoch, and sends nothing once that cooldown has lapsed or been replaced. `notifyPaused` takes the conversation, the turn and a generation, `routeWake`'s read or the first pause's 1, and sends the pause notice only while the turn is still `paused` at that generation. The turn workflow runs it after `pauseTurn` returns `paused` at generation 1, best-effort as routing does: out of attempts it is logged and the pause goes on, so a slow delivery can't fail a turn that paused.

`prepareTurn` and `llmIteration` map `provider_unavailable` to retryable then pausing, `auth` and `billing` to non-retryable pausing, and `bad_request` to terminal; `conversation_not_found` is an outcome where it can occur. Every activity rebuilds what it needs from rows: the provider through `resolveProvider`, the scoped `Service`, the frozen tool table, the transcript under the pins, the stream handle by stream key.

**`prepareTurn`** (`agent/handle-message/prepare-turn.ts`) runs the turn's preparation, `prepareTurnView` (`agent/handle-message/prepare-turn-view.ts`), its steps inline, and writes `turn_inputs` last. A turn with its `turn_inputs` row returns the stored voice decision, a completed one included, and a failed turn `turn_failed`; a completed turn without the row is a bug and throws. A turn whose inbound rows were all deleted before its user row was written fails `rows_deleted` and returns `turn_failed`; the Fail's transaction re-reads the turn under the conversation's lock, and a user row another attempt wrote since makes it build again.

- **Keys and re-runs.** Each earlier write is keyed, so a re-run finds it: the user row on `turns.user_message_id`, set in the transaction that inserts it, whose presence also skips transcription and arrival; the summary on its conversation and cutoff, under which the re-run loads its history; the epoch's snapshot on the conversation and its opening row; the turn context on its row, whose stored text the view carries and whose voice decision `turn_inputs` records, whichever attempt stored it. The re-run loads the turn's row without its context. `turn_inputs` is written under the conversation's lock, which a turn's failure takes too, and only while the turn is `open`: else `turn_failed`.
- **Overlapping attempts.** A turn is settled once it is no longer `open` or has `turn_inputs`. No guarded write lands and no failure is returned for a settled turn; a provider call already past its fence completes. An attempt that finds its turn settled stops, without logging a failure, and returns what the rows hold or builds again. After three builds it returns what the rows hold for a settled turn and throws for one still unsettled (`agent/handle-message/preparation-fence.ts`). Compaction drops the stop it catches without a log and logs every other error it degrades.

  | Write or call | Guard or fence | What a stale attempt can still do |
  |-|-|-|
  | The user row | Its transaction reads the turn and sets `turns.user_message_id` by a conditional UPDATE of the turn's row, which a failure updates too, so a concurrent failure raises `40001` and the retry reads the turn settled; a turn with `turn_inputs` already has its row | Nothing |
  | Arrival's attachment derivatives and decode claims | None: keyed on the original, the same bytes whichever attempt writes them | Write one the other attempt writes too |
  | The summary, the epoch's snapshot, the turn context | Guarded: in the write's transaction, the conversation's lock, which a failure and a freeze take too, then the turn read unsettled | Nothing |
  | Rejected-attachment marks, and a failure's return | Guarded the same way, every failure a missing speech-to-text included: an unsettled turn gets the marks and the failure, a settled one returns the rows' result | Nothing |
  | `turn_inputs` | Under the lock: an `open` turn with none stored, none of whose originals the view sent was marked rejected since it loaded; else the stored decision, `turn_failed`, or another build | Nothing |
  | Speech-to-text, the counts, recall | Fenced: the turn read unsettled in a transaction of its own just before the call; a recall for a settled turn returns none, and the attempt stops at its next fence or guard | Complete a call already past its fence, billed |
  | The summarization call | `shouldSummarize`'s read, the fence, which also declines a span whose cutoff holds a summary and abandons the compaction: no call, no cut, no further count | Two attempts past it both bill the call |
- **Failures.** A count's or speech-to-text's failure, and a resolution of the route or the summarization model refused for its configuration, is recorded with its kind, status and step and rethrown as a plain error without the provider's message (`agent/handle-message/provider-failure.ts`), so compaction's catch can't swallow it. The build returns the recorded kind for an error the recorder threw and rethrows any other; its log line carries only the kind, status and step. Only a failed summarization call falls through to truncation; a summarization model with no usable route pauses the turn as `auth`. A voice batch with no speech-to-text configured is `auth`. A `bad_request` on the turn's first count marks its attachments rejected, in the transaction that finds the turn unsettled (`markTurnOriginals`, `agent/handle-message/mark-rejected-attachments.ts`).
- **Streaming.** Preparation opens no stream and pushes nothing, so the Temporal turn shows no summarization banner: it reads the targets' voice capability through `resolveReplyTargets`.

**`llmIteration(n, generation)`** reads the turn first: a terminal turn returns `turn_failed`, a request `interrupted`, before any provider call. It claims its lease, loads the view under the pins and iterations `1..n-1` with their tool results, replays the loop's control state from them with `replayLoopControl` (`agent/loop/control.ts`): the repair budgets, Class D's counters, the `streamed` ledger and the head chain, and the messages the loop appended, from which the volume-cluster counts follow. `replayLoopControl` takes a prefix of the turn's iterations and refuses any other row: `llmIteration` and `completeIteration` pass iterations `1..n-1`, all `completed`; a stuck-loop `degraded` iteration is accepted only last, for `persistTurn`, which passes the turn's iterations up to its last `completed` or stuck-loop one and so rebuilds the messages a Class D ending keeps, its pair left out. `llmIteration` checks the rebuilt prefix against the stored heads ([prompt-caching.md → Head check](prompt-caching.md#head-check-confirmed)), streams the request outside any transaction as `runLlmIteration` does (`agent/loop.ts`), classifies it with `decideIteration`, stores the outcome under its lease and seals the iteration's handle. A write that reads `stale` returns what the row holds and pushes nothing more. `runStreamingAgentLoop` runs over the same functions for callers without rows.

`llmIteration` (`agent/handle-message/llm-iteration.ts`) takes the lease, which the binding computes, and the activity's cancellation as an `AbortSignal`, which aborts the request. Once the attempt has seen the cancellation it writes, pushes, appends and seals nothing, and whatever its body throws becomes the signal's reason (`cancellable`, `agent/handle-message/attempt-guards.ts`); it checks before each push, the notice's handle, the notice and the seal. A cancellation that lands while the outcome's commit is in flight leaves the outcome stored, and its retry returns it. The one write after the cancellation is the fragment: on an abort, outside `writeUnlessCancelled`, the attempt runs `recordInterruptedFragment` (its guard is the iteration table's) with the ledger its own push wrapper mirrored and the head once a fence has passed, then rethrows the reason; for an abort with no request, an abandon or a server timeout, the guard writes nothing. It returns `interrupted` only for a turn with `interrupt_wake_id` set: at its first read, at a fence, for an iteration stored `interrupted`, or at a claim the request refuses. A refused claim reads the row again first and returns the verdict an earlier attempt stored, committed after this attempt's first read and before the request, with no provider call. Besides the provider failure kinds, which it reads only from what the provider itself threw, it returns `stale`: a larger lease holds the iteration, or the stream key is closing. The workflow then runs `decide`, and ends `superseded` for a terminal turn or fails an open one `internal`. A 400 or 413 on the turn's first iteration marks its attachments rejected, as the first count does, in the transaction that finds the turn open and the iteration `open` under this lease, and not once the attempt is cancelled. Every other throw propagates. Under `reopen` a stored head that no longer holds is logged and the rebuilt request sent. A retry that finds the outcome stored returns its verdict, `continue` for a tool round already closed, and neither appends nor seals.

The fence reads, in a transaction of its own, the turn `open` and the row `open` under this lease; a fence that finds otherwise returns what the rows hold, and one that finds a request aborts the attempt into the fragment write, so no `stream_replay` or further candidate is billed. The same fence goes to the provider as `ChatOptions.beforeRequest`: `FallbackLlmProvider` awaits it before each candidate, and the attempt's hook skips the first, which the request's own fence has just cleared. A caller with no hook starts the first candidate at once. The guard on a write is its conditional UPDATE under the turn read `FOR SHARE` as `open`, with the signal checked before the write and again after it, inside every execution of the transaction, the transactor's `40001` re-runs included (`writeUnlessCancelled`); a cancellation that lands during the commit itself commits.

**The NUL rule.** Postgres text and `jsonb` hold no NUL, and replacing one is not one-to-one, so it is replaced only where nothing is keyed on the string. A NUL in visible text (text deltas and text blocks), in a string value of a tool's input at any depth, and in a handler's content, rejection or thrown message becomes U+FFFD. One anywhere else from the provider is refused: a tool call's id or name, an object key at any depth of its input, a thinking block's text or signature, and the response's metadata (the model id, the input transformations). A NUL that coercion parses out of an argument key rejects the call. A refusal is a malformed response: the attempt throws a `ProviderProtocolError`, which Class C takes as `stream_truncation`, a `stream_replay` while its budget lasts and a degrade after, and a replay refused the same way degrades. The rule runs where a response or frame enters the attempt (`agent/handle-message/response-nul.ts`, over `util/without-nul.ts`, whose walk is iterative), outside what records the provider's own failures, so nothing it throws is classified as one. The pushes, the stored outcome, the `tool_use_id` and `tool_name` columns and every later rebuild and head check read the value the rule passed. A refusal after frames were pushed, like any `stream_truncation` repair, leaves the first attempt's text and `tool_start` cards on screen while the row holds the replay's outcome, and `stream_replay` pushes no text; the `emitted` ledger keeps the first attempt's output, so `finishStream`'s coverage rule can tell that the streamed output differs from what the turn kept.

| Write or call | Guard or fence | What a stale or cancelled attempt can still do |
|-|-|-|
| The claim | Guarded: the keyed insert, or an `open` row of a smaller lease | Nothing; it returns what the row holds |
| Opening the stream | Fenced, then `prepareIteration` under the lease | A preparation already in flight when the cancellation lands finishes: it may open handles, take the stream's lease and send take-backs of superseded output. The request's fence then stops the attempt, which sends nothing |
| Each provider request, the stream and its `stream_replay`, and each fallback candidate of either | Fenced immediately before the request and before each candidate; a fence that finds the iteration another's aborts the attempt's requests | Complete a request already past its fence, billed; its pushes drop once a larger lease takes the iteration. Residual: an SDK's own retries of one candidate's request are not fenced |
| The outcome and its `synthetic` rows | Guarded: `WHERE status = 'open' AND lease = mine` | Nothing |
| The fragment, on a cancel or a fence that reads the request | Guarded: the turn read `FOR SHARE` as `open` with the request, the lease of its generation or a later one; `WHERE status = 'open' AND lease = mine` | Nothing. A dead attempt's never lands: `interruptTurn` closes the row empty, and a late write reads the turn `interrupted`, through `40001` when its snapshot predates the commit |
| The truncation notice, then the seal | Only after the attempt's own outcome commits; the signal checked before the notice's handle, before the notice and before the seal | Nothing. A notice never appended (the attempt died or was cancelled before the append), or a cancellation before the seal, leaves the iteration unsealed; whether its sessions then read covered is `finishStream`'s coverage rule. A notice appended that a handle failed to take, or that a quarantined handle skipped, still seals; that session misses an append (`appendsTaken` short of the key's `appends`) and reads uncovered |
| A provider failure's return, and its rejected-attachment marks | Guarded: the turn read `FOR SHARE` as `open`, the iteration `open` under this lease, the signal checked inside the transaction | Nothing; `stale` |

**What re-bills.** An attempt that dies, times out or fails before its outcome commits leaves the row `open`, and its retry sends the request again. Per attempt that is at most two fenced requests, the stream and its `stream_replay`; each may run through the fallback candidates, each fenced, and through the SDK's unfenced retries of one candidate. Once the outcome commits, an attempt whose fence runs after the commit calls no provider; one already past its fence completes its request.

**`completeIteration(n)`** (`agent/handle-message/complete-iteration.ts`) settles a `started` call as `unknown` and writes a position with no row `synthetic` `not_started`, since its handler never ran, replays the control state over iterations `1..n-1`, runs Class D on iteration `n` with `closeIteration`, and then pushes the iteration's `tool_result` cards from the rows the close committed. It decides the close from the rows its write's transaction reads, so a call that settles after the first read is in the decision or raises the `40001` that retries it. A retry that finds the close committed returns what the row holds and pushes the cards again. It takes the activity's cancellation as an `AbortSignal`: once the attempt has seen it, it writes and pushes nothing, checking before each card, and whatever its body throws becomes the signal's reason. A cancellation that lands while the close commits, or after it, leaves the close stored, and its cards wait for the retry.

| Write or call | Guard or fence | What a stale or cancelled attempt can still do |
|-|-|-|
| The close and its `synthetic` rows | Guarded: the turn read `FOR SHARE` as `open`; `WHERE status = 'awaiting_tools'`; the rows carry its lease; the signal checked before and after the write, inside every execution of the transaction | Nothing; it returns what the committed close holds. Residual: a cancellation during the commit commits |
| The cards | After the close, from the rows its transaction committed or found closed, through `prepareAppend`, which carries no lease; the signal checked before each card | Append them again |

**The ending.** `degradedReply`, `finishStream` and `persistTurn` read the turn's end from its rows through `replayTurnEnding` (`agent/handle-message/replay-turn-ending.ts`): `replayLoopControl` over the iterations up to the last `completed` or stuck-loop one, then a terminal `partial` iteration's emitted ledger and head added with `recordSent`. A loop that hasn't ended throws. The `reply_deliveries` rows are planned by `planReplyDeliveries` (`agent/handle-message/reply-deliveries.ts`).

**`degradedReply(turn, reason, lease)`** (`degraded-reply.ts`) takes the lease its binding computes, as `llmIteration` does. At the cap it inserts the cap's row; then it synthesizes the apology over the rebuilt view and the appended messages, with the subtype the row's `degrade_reason` names, writes it, and acts through `prepareAppend` on the same rows `finishStream` reads: when the stream shows what the turn keeps (`streamShowsKept`, nothing to take back; calls are counted per id, since a provider may repeat an id across iterations and the ledger holds ids alone) it appends the apology; otherwise final delivery sends the apology to the uncovered text, and the append stream's `takeBack(iteration)` takes back what each handle the key holds shows of the degraded iteration, whose output the turn never keeps: a post-stream degrade's `partial` output and a stuck loop's dropped pair alike (the cap's row streamed nothing, so nothing is sent). That take-back is the fence's own per-handle record, the one a lease that takes over uses: what the handle shows of the iteration is owed back and sent once, so a handle that took it is sent nothing again, and one whose take-back failed is sent it on the next request. A provider resolution failure keeps its type; a failed synthesis call reaches the turn's log line as its kind and status only (`withPlainFailures`, `provider-failure.ts`), so the line's `fallback` reads `error`, not the failure's name, for a refusal or protocol failure. A retry finds the apology and calls nothing: it appends the apology again, so a session that took it twice shows it twice and is still covered; or it requests the take-back again, which sends nothing to a handle that took it.

| Write or call | Guard or fence | What a stale attempt can still do |
|-|-|-|
| The cap's row | As the iteration table's; the last row `completed` at the cap, else a bug | Nothing |
| The synthesis call | Fenced: in a transaction of its own, the turn `open` and the row's apology unset | Two attempts past the fence both bill the call; the first write's text stands |
| `apology` | As the iteration table's; `stale` returns the stored text, `turn_stale` stops | Nothing |
| The apology append | None: `prepareAppend` carries no lease; `stream_closed` sends nothing; a failed push is logged and leaves its session to final delivery | Append it again |
| The take-back | The fence's per-handle record of the iteration: sent once per handle, a failed one again on the next request; `stream_closed` sends nothing; a failure is logged | Nothing more on a handle that took it |

**`finishStream(turn, ending)`** (`finish-stream.ts`) writes nothing in Postgres. It closes the key with the ending (`complete` finishes; `stopped` and `failed` abort with fixed copy, never an error's text). On `complete` it reports each session the key reached: the positions, in the kept messages' media list, of the media its handle sent, and `textCovered`, by the rule below. `stopped`, `failed` and a turn no longer `open` report none. Media paths stay inside the call. A retry gets the first close's report.

**`resolveReplyTargets(turn)`** (`resolve-reply-targets.ts`) reads the turn, its conversation and `turn_inputs` and asks the router for the routing's targets, each with its parts and whether its adapter has a batch `deliver`; it writes nothing.

**`persistTurn(turn, targets, streamed)`** (`persist-turn-rows.ts`) is Complete (`turn/complete-turn.ts`). The messages it writes are the kept messages and a degraded turn's apology, each assistant row with its head over the rebuilt view (`compacted` when `pins.viewRewrite` is set), the usage summed over the drained responses. A degraded turn without its apology is a bug.

| Write | Guard | What a stale attempt can still do |
|-|-|-|
| The reply rows, `completed`, the inbounds `answered`, the delivery rows, the cooldown clear, the settlement wake | Complete's: under the conversation lock, the turn `open`; `completed` returns its reply with `clearedCooldownEpoch` null, `failed` returns `turn_failed`; both write nothing | Nothing |

`planReplyDeliveries` plans the rows from per-session facts: a session owes media when a medium its handle didn't send can still reach it, its text uncovered or its adapter with a batch `deliver`; `text` is `owed` while the session lacks the text or owes media, else `streamed` for covered text or `skipped` (`no_text`). A row records no more than its status, so `deliverToSession` reads which text is covered and which media were sent from `finishStream`'s result. Residuals: a post-stream degrade stores no response, so its usage and reported transformations are missing from the reply's counts and `diverged`; and no in-turn head check runs here, so a stored head that no longer holds under `reopen` is persisted `intact` and counted nowhere, until `persistTurn` reads the iteration's divergence check.

### Pauses

A pausing kind out of attempts (`auth`, `billing` at once; `provider_unavailable`, `timed_out` after the activity's attempts) pauses. Pause `g` resumes at `min(now + min(60 s · 2^(g−1), 3600 s), deadline)`: one minute doubling to one hour, by generation alone, so nothing more is carried. `deadline` is `admittedAt` (`turns.created_at`) plus `PAUSE_CEILING` (24 h), wall-clock age fixed at admission and carried across continue-as-new; a skew between the database's clock and the workflow's moves it by the skew. The ceiling is checked only at pause entry and at each pause wake: a turn that keeps running past it is bounded by its activities' timeouts and the iteration cap, not by the ceiling. A pause keeps the turn's rows (iterations, tool rows, `turn_inputs`), and the resumed activity runs at the next generation's leases, so a resumed `llmIteration(n)` claims the same row and replays iterations `1..n−1` from the rows. The first pause sends one notice ("I can't reach the model right now; I'll answer when it's back"), through the workflow's best-effort `notifyPaused` once `pauseTurn` has returned. The ceiling keeps a turn's progress through a long outage; meanwhile the paused turn holds its conversation's scheduled fires and stages, up to a day late, and `cogmo turn abandon` is the way out. The turn's stream key stays open through the pause, so the resumed activity streams into it; residual: on Telegram the open handle shows a typing indicator for the whole pause.

**`/repair` resumes a paused turn.** `repair` (`transport/namespaces/conversations.ts`) clears the cooldown, if one is open, and, when the conversation's held turn is `paused`, records in the same transaction an owed `turn/resume.requested` `{ conversationId, turnId, generation }` from the turn's row, id `turn-resume-<turnId>-<generation>`, one id per pause. It reads the held turn without the conversation's lock: a pause that ends meanwhile leaves a request for a generation the validator rejects. Its function, `resume-paused-turn` (unlaned), runs `resumePausedTurn`, which holds a Temporal client by injection, as the reconciler's activities do, sends `turnControl { resume_now, generation }` to the turn's `execution_key` with the event id as the update id, and logs the verdict ([Activities](#activities)). Out of attempts the resume is dropped, logged with its failure's kind, and the pause timer resumes the turn at its next wake. One request per pause reaches the turn: the dispatcher starts the function under `REJECT_DUPLICATE` on the event id, so a later `/repair` within the same pause, which records the id again once the relay has deleted the first row, starts nothing while the namespace retains the first run, though its reply says the retry runs now. `repair` returns `{ wasCoolingDown, resumeRequested }`; a requested resume's reply, "Retrying the paused turn in {label} now.", takes precedence over the cooldown's.

**What a paused turn blocks.** Its lane and its claim: same-conversation stages and settlement and lapse wakes wait, and no later turn starts, so no failure's cooldown is outrun. New messages Defer to it in routing, a `user` window wake getting the pause notice, and its exit owes their settlement wake. A newer inbound supersedes it only under `interrupt`.

## Failure exit and cooldown ordering

On a terminal kind, the ceiling or an abandon, the workflow runs `finishStream(failed)`, `failTurnAndArm(writeKey: "turn-failed:<execution_key>")`, `notifyTurnFailure` per the kind table, for the turn `admitTurn` returned, or Fail's `turnId` when admission never returned (on `no_turn` the notice names the admitted turn, or none when admission never returned), then `emit` of `conversation/cooldown/entered` when `armed` (id `cooldown-entered-<writeKey>`, its `runId` the execution key). A `cancelled` exit sends it too: admission is non-cancellable and the workflow holds the admitted turn before any cancellable step, so a cancel of a run that admitted a turn always reaches this exit, which then rethrows the cancellation, and the lane report's Fail of that job replays its write and sends nothing (`exitOwesNotice`, `reportOwesNotice`, `agent/handle-message/turn-report-kind.ts`). Any other exit returns `{ status: "failed", kind }` without throwing, so the lane reports nothing.

- **The cooldown is armed before the lane releases**: it all runs inside the job the lane holds, and `failTurnAndArm` never runs out of attempts ([Activities](#activities)).
- **A turn clears only the cooldown it probed**: Complete clears `WHERE lastErroredAt = probed_cooldown_epoch` (`agent/turn/complete-turn.ts`); a pause arms nothing.
- **What a transition owes is recorded in its transaction** and drained by the relay or by the reconciler: the lapse wake with an arming Fail, the settlement wake with every exit, the delivery rows with Complete. `conversation/cooldown/entered` and `conversation/cooldown/cleared` are telemetry, emitted after the commit; a workflow terminated in between, an emit out of its three attempts, or a `persistTurn` retried into `already_completed`, emits none ([owed-events.md](owed-events.md#inventory) classes them disposable).

## Streaming and delivery

**Stream key and fence.** `RoutingContext.streamKey` is the turn's `execution_key`. The pipeline stage passes its bare run id to the unfenced `prepare`, which nothing below applies to. An activity that pushes model text calls `deliveryRouter.prepareIteration(ctx, { iteration, lease })` (`transport/fenced-streams.ts`). A key's prepares, pushes, seals and close run one at a time, in arrival order. Only an iteration's largest lease opens handles and pushes; a smaller lease, or any lease once the iteration is sealed, opens nothing and its pushes drop. A lease takes over only once its prepare has opened its handles, so a prepare that throws leaves the smaller lease streaming. Sessions link onto physical handles (the web adapter hands a reconnected tab's new session the same handle), and each handle records, per iteration, what it took once it took it, and the appends it took. When a larger lease takes over an iteration, every handle the key holds is sent a `retract` naming what that handle took from the superseded leases, before the larger lease pushes; a take-back that fails is retried before the handle's next push for the iteration and when the iteration seals. The key counts each lease's pushes per iteration and each handle the pushes of its lease it took, so a handle linked after its lease pushed, or left out of a later prepare of that lease, shows the iteration incomplete. `seal()`, after the iteration's outcome is stored, accepts nothing more for it; once the key is closing a seal returns `stream_closed`, sending and recording nothing. `completeIteration`'s cards and `degradedReply`'s apology are appends after the seal, and the truncation notice an append just before it, through `prepareAppend`, which carries no lease; a retry may append them twice. Each adapter call on a fenced stream (`openStream`, a push, a take-back, the ending) runs under `STREAM_CALL_DEADLINE_MS` (45 s per call: above Telegram's longest wait between two writes, 30 s, with room for the write, and below `completeIteration`'s 1 min): a handle whose call runs out is quarantined, a session whose open runs out is left unlinked, and the key's queue moves on. A push or take-back to a quarantined handle is skipped, not returned as an error. `finishStream` calls `closeStream(streamKey, ending)`, which takes effect when called: the key moves to closing, so a push or seal queued before the close sends and records nothing; then every handle the key holds, a replaced one included, is ended once with the close's ending, a quarantined one without the close waiting for it, the others under the deadline; and the key moves to closed, whatever an ending or a media read does. The ending, not a skip, is what releases a quarantined handle: Telegram's handle stops typing at once and queues its closing write behind the one still in flight, and the adapter drops the handle once it settles. From closing on, a prepare returns `stream_closed` and opens no handle, pushes drop, and a repeat or concurrent close returns a copy of the first close's report. The router keeps the 256 most recently closed keys, and an open key until it closes; a turn closes its key on every exit that it runs. The fence is in-process: after a restart, or in another process, a late attempt is fenced only by its Postgres writes, and its pushes are the stray-message residual below. Cogmo runs one worker, so every activity runs where the adapters live ([orchestration-temporal.md → Open questions](orchestration-temporal.md#open-questions-and-residuals)).

**Coverage.** `closeStream` reports, for each session, read from its handle: the iteration whose prepare linked it, whether the handle replaced an earlier one or was already open under another session, whether it took reply content, whether it closed cleanly, the appends it took, and for each iteration whose prepare reached it the lease whose pushes it shows, whether it shows anything, whether every push and take-back went through and whether it was sent a take-back; with the lease that sealed each iteration and the appends the key sent. `isStreamCovered` admits a session's handle only when iteration 1's prepare linked it to a handle that replaced none and no other session held first, and the handle took content and still shows some of it (a sealed iteration's output or an append), shows every sealed iteration under the lease that sealed it, having taken every push of that lease, shows nothing of an unsealed iteration, was sent no take-back, took every append and closed cleanly. Any other session is left to final delivery: one absent from any of an iteration's prepares, linked later or after its lease pushed, sharing a handle it didn't open, that carried nothing or nothing that remains, missed or failed an append (the apology), was sent a take-back in any iteration, or whose handle was quarantined. `finishStream(stopped)` and `finishStream(failed)` end each handle with the adapter's abort.

**Text is covered** for a session when (a) `isStreamCovered` admits its handle, (b) the handle shows what produced the reply, and (c) the streamed ledger equals what the turn kept (`streamShowsKept`: the ledger's text is the kept assistant text and no streamed call is dropped). For (b), a final reply's iteration, the turn's last, is sealed and shown on the handle; a truncated reply's too, and the handle took an append, the notice; a degraded reply's "final" is the apology append, so the handle took an append. Appends are counted, not named: when the notice or the apology is never appended to an open key (the notice's ending, or `degradedReply`, finds the key closing, or stops before its append) and another append (a tool card) stands in for it, the session reads covered and the notice or apology never reaches the user: a loss, not a duplicate. Recording an append's kind on the handle (notice, apology, card) and requiring the reply's own would close it, at the cost of a kind on `AppendStream.push` and on each handle's append count; not built. Each ending fails these as follows:

| Ending | Fails (a) when | Fails (b) when | Fails (c) when |
|-|-|-|-|
| Final reply | the handle missed a sealed iteration's push, an append or its close, or was taken back | the last iteration never sealed, or the handle doesn't show it | a stream replay suppressed the reply's deltas |
| Truncated reply | as a final reply | as a final reply, or the key appended no notice | as a final reply |
| Degraded, nothing streamed by the degraded iteration | the handle missed the apology append, or as a final reply | the key appended no apology | — |
| Degraded, the degraded iteration streamed output | as above | as above | always: `degradedReply` takes the output back and appends no apology |
| Iteration cap | as a degraded reply | the key appended no apology | — |
| `stopped`, `failed`, a turn no longer `open` | — | — | — (no session is reported) |

**Final delivery.** `resolveReplyTargets` returns the turn's targets (the `inbound_ids` sessions, the receive-all overlay, broadcast for `scheduled`) and parts (`voice` where the voice mode asks and the session's adapter has `sendVoice`). `persistTurn` records a row per target and part ([The ending](#activities)). `deliverToSession` sends each `owed` row: the reply (unless the session's text was covered) and the media its handle didn't send through the adapter's batch `deliver`, or the synthesized voice; a part that would reach the chat empty settles `skipped` (`no_text`), or fails the attempt when every outstanding download failed.

**Residuals**: a stale attempt's push that reaches the handle before the larger lease does is visible until taken back, and in another process stays a stray message; a take-back reaches only what the adapter can still edit, and Telegram can't take back text already sent as a finished chunk, so a superseded attempt that streamed past a chunk boundary leaves that text with the retry's after it; the router can't tell whether it did, so a session sent any take-back gets final delivery, which on a stream taken back in full shows the reply twice; a key past the 256 most recently closed is forgotten, so a late prepare opens it afresh, and a key whose turn ended without `finishStream` (a terminated workflow) holds its handles until the process ends; an adapter call abandoned at its deadline may still land on the channel after its handle is quarantined, and a quarantined handle's ending writes what it buffered once its stuck call settles (on Telegram, its client's own timeout bounds that), so the session can show part of the reply above the final delivery it gets, and a handle whose open ran out is left to its adapter; a Telegram media upload that succeeds after its handle was ended records the stream's sent media again in the adapter, where nothing clears it until the process ends; the deadline bounds each call, and an operation can make several in a row (a prepare opens its sessions one after another, a push first sends its handle the take-back it owes), so one operation can hold the key past one deadline and its activity's attempt can run out first; final delivery sends a session the media its stream handle didn't report sent; a crash between storing the final iteration and sealing it leaves the iteration unsealed, so a handle that showed the whole reply reads uncovered and final delivery sends the reply again; a stuck iteration's result cards, appended after its text, add nothing to the text a take-back cuts: Telegram renders no `tool_result`, so its cut from the end of the buffer lands on the iteration's text and banner, and the web drops the named calls with their results; what a take-back can't reach stays, a photo or file the iteration's tool already sent; a take-back names calls by id, and the adapters match by id, so when a provider repeats an id across iterations Telegram cuts from the first banner with that id, taking kept iterations' text and banners with the discarded one, and the web drops every card with that id; the session's text is uncovered, so final delivery still sends the full reply below what remains; on Telegram, a preview whose buffer a take-back emptied is deleted at finish, and a failed delete leaves it, so the discarded fragment shows above the apology final delivery sends (a take-back that only shortens the buffer edits the preview to what remains); a `deliverToSession` that sent and died before its transition sends again, since no adapter takes a key: at-least-once, a duplicate being visible where a lost reply is silent; and a `voice` row's attempt synthesizes again, so TTS is billed once per attempt.

## Tools under activities

Every call is an activity, and the turn reads `ToolSpec.retry`, which sits beside `ToolSpec.durable` until the stage series retires `durable` ([Build order](#build-order)): `"safe"` where a second run returns or converges on the first's effect (a downstream key, an idempotent write, a read), `"in_settle"` where the handler's only effect is rows in cogmo's Postgres, `"once"` where neither holds. `toolCall` reads its row: `settled` returns how it settled, and a `synthetic` row, or an iteration no longer `awaiting_tools`, returns `stale`; none inserts `started`; `started` claims with its lease and runs the handler again with the same key. It builds the turn's `Service`, binds the live handler to the frozen table, runs it with `ToolCallContext { idempotencyKey, signal }` outside any transaction, and writes `settled` under its lease. An `in_settle` handler's `Service` holds its writes, and the settle transaction writes them after the guarded UPDATE transitions, for an `ok` outcome only. The handler never holds the transaction: `toolCall` scopes the call's `Service` to it, as the orchestrator scopes `Service` per request, so `service.memory.stageRetain` writes through the settle's `tx` (the service's injected `RetainWriter` runs each staged write: in a transaction of its own, or held for the settle transaction of an `in_settle` call). A class is `in_settle` only if every `Service` method its handler calls can be scoped this way. Its rows commit with an `ok` settled result or not at all: a late attempt reads `stale` and rolls its rows back, and a retry finds the position `settled`. Out of attempts a position settles `unknown`; a late attempt's effect may land after that, and its result does not.

`toolCall` (`agent/handle-message/tool-call.ts`) takes the lease and the activity's cancellation as an `AbortSignal`, which it hands the handler. Once the call has seen the cancellation it settles nothing, and whatever its body or the handler throws becomes the signal's reason, so its retry runs it again with the same key; a cancellation that lands while the settle commits leaves the call settled. A handler's throw is logged with its error class only. Its content, rejection and thrown message have NUL replaced with U+FFFD before the settle. Each write's guard checks the signal before and after the write, inside every execution of its transaction.

| Write or call | Guard or fence | What a stale or cancelled attempt can still do |
|-|-|-|
| The claim | Guarded: the turn read `FOR SHARE` as `open`, the iteration as `awaiting_tools`; the keyed insert, or a `started` row of a smaller lease | Nothing; a `settled` row returns how it settled |
| The handler | Fenced: the turn read `open` and the row `started` under this lease, in a transaction of its own just before the call | Complete a handler already past its fence; its effect may land, under the call's key |
| The settle | Guarded: the turn read `FOR SHARE` as `open`; `WHERE status = 'started' AND lease = mine` | Nothing; it returns how the row settled, or `stale`. Residual: a cancellation during the commit commits |

**The idempotency key** stays `<first inbound id>:i<n>:p<position>:<digest>` (`agent/loop.ts` `toolCallKey`), so a turn re-admitting a failed turn's rows dedups a call that lands at the same coordinates with the same arguments ([turn-batching.md → Failure modes](turn-batching.md#failure-modes)).

**Cancellation.** `ToolCallContext.signal` is the activity's `cancellationSignal`: an operator abandon or a server timeout. On the stage runner's Inngest path it never aborts, since a step once started runs to its end. An interrupt does not cancel a running call.

| Tool | Effect | `retry` | Honours `signal` | Downstream key |
|-|-|-|-|-|
| `delegate_coding` | Task, sandbox, PR | `safe` | Before admission | `coding_tasks.idempotency_key` |
| `schedule_task` | Recurring fire | `safe` | Before the insert | `scheduled_tasks.idempotency_key` |
| `start_pipeline` | Run, conversation | `safe` | Before the insert | `pipeline_runs.idempotency_key`; a call with no context opens an unkeyed run |
| Skill tools | Arbitrary | `safe` | Passed to `runner.invoke` | `skill_runs` recovery point |
| `register_skill` | Deploy | `safe` | Passed to `runner.register` | `no_op` on an unchanged tip |
| `generate_image`, `send_document` | Billed generation, upload | `safe` | Passed to the provider and the upload | Each attempt writes `generated/<turn_id>/<iteration>/<position>/<lease>`; the `settled` row names the object the transcript uses; the retention sweep removes the rest. Residual: overlapping attempts both bill |
| `write_file` | Object write | `safe` | Passed to S3 | Idempotent; a write whose current bytes equal its content succeeds without the freshness gate |
| `edit_file` | Object edit | `once` | Passed to S3 | None: a lost attempt reads `unknown`, and the model re-reads |
| `core_memory_update`, `activate_pipeline`, `remove_task` | Converging writes | `safe` | No | Idempotent |
| `memory_retain` | `pending_memories` insert | `in_settle` | No | The tool row: the staging row commits with an `ok` settled result, so neither a retry nor a resume after a long pause stages twice, whether or not the Observer drained the first. A later turn re-admitting a failed turn's rows has new tool rows: a retain it repeats stages a second row, the re-admission residual below |
| `define_pipeline` | Billed compile, inert version | `safe` | Passed to the compile | None: a stray inert version |
| `web_search`, `web_answer`, `fetch_url`, `memory_recall`, `memory_reflect`, `subagent__*` | Billed reads | `safe` | Passed to `fetch` and `LlmProvider.chat` | None needed |
| MCP tools | Unknown | `once` | Passed to the SDK's request options | None: the contract has no key slot |
| `read_file`, `list_files`, `list_tasks`, `list_pipelines`, `core_memory_read`, `get_current_time` | Reads | `safe` | `read_file`, `list_files` | — |

### Per-process state a restart loses

| State | Where | A worker restart mid-turn |
|-|-|-|
| File-freshness map | `agent/files.ts` `createFileWorkspace`, one per process, keyed `conversationId:path`; a skill run outside a conversation keeps its own | Emptied: a later edit gets `not_read` and the model re-reads |
| Delivery handles and sent-media sets | `transport/adapters/telegram/adapter.ts` `#activeStreams`, `#sentMedia`; `transport/adapters/web/index.ts` `#active`, `#finished` | The stream resumes in a new message; the session is not covered, so final delivery sends it the reply and the turn's media |
| MCP connection pool | `mcp/client/pool.ts` | Reconnects; a stateful server's session is lost; an in-flight call settles `unknown` |
| Skill workers | `skills/worker-container/pool.ts`, `skills/worker-wasm/pyodide-worker.ts` | The run dies; the keyed retry resumes from its recovery point or reports it lost |
| LLM resolver memo, image adapter cache | `llm/resolver.ts`, `agent/image-tools-loader.ts` | Rebuilt |
| Attachment render memo, parse memo | `agent/attachments/attachment-reader.ts`, `agent/tools.ts` | Recomputed |

## Busy policy and interrupt

`TURN_BUSY_POLICY` ([turn-batching.md → Busy policy](turn-batching.md#busy-policy)) is read by `routeWake`. Under `queue` a window wake Defers to the held turn; under `interrupt` it also records the request. **Authority is the wake's trigger row**: a `user` row still `pending`. A scheduled trigger never interrupts; a `user` row in a window whose newest arrival is scheduled does not either, and its reply waits as under `queue`.

```mermaid
stateDiagram-v2
  [*] --> none
  none --> requested: routeWake writes interrupt_wake_id
  requested --> released: interruptTurn, no user row
  requested --> interrupted: interruptTurn, user row
  requested --> ignored: Complete or Fail first
```

The request is `interrupt_wake_id` with the turn's status: `requested` while held, then the turn's exit. An ignored request stays on the terminal row, and the deferred rows' settlement wake answers the new message.

**Safe points** are `decide`'s, plus a running `llmIteration`, which the workflow cancels with `WAIT_CANCELLATION_COMPLETED` once the signal's watcher confirms the request ([Controls](#controls)). A running tool group is never cancelled. Once `finishStream(complete)` begins, the turn completes.

**A cancelled `llmIteration`** ends one of three ways, and `interruptTurn` reads the row, not the result: the outcome committed first (an `awaiting_tools` iteration's calls become `not_started`); the attempt acknowledged and stored its fragment (`interrupted`); or it never acknowledged (`open`, closed with an empty fragment). Text a dead attempt streamed is on the user's screen and not in the transcript. A cancelled step that returns a value anyway keeps it: `final`, `truncated` and `degrade` go on to the ending, and the request is ignored, since no safe point lies before it; `tools` and `continue` reach a `decide`, which takes the interrupt. A thrown cancellation runs `llmIteration` once more at the same generation, not interruptible. It returns, before any claim or provider call, the verdict a committed outcome stored (`final`, `truncated` and `degrade` end the turn, `tools` reaches the `decide` before the first group) or `interrupted` for a row left `open` or `interrupted`, which goes to `decide`, and `decide` takes the interrupt. An outcome stored after the request is refused (`recordIterationOutcome` reads the turn `FOR SHARE`): the attempt keeps what it streamed as the fragment and returns `interrupted`.

**The `interrupting` phase** runs `finishStream(stopped)`, best-effort as `finishStream(failed)` is, then `interruptTurn`, non-cancellable and retried without limit as Fail is ([Activities](#activities)). A native cancel during `finishStream(stopped)` follows the exit's rule, Fail `cancelled` and rethrow, though a request is recorded; once `interruptTurn` has started, `interrupted` stands and the run rethrows the cancellation after it. `interruptTurn` first reads the turn and its inputs, and rebuilds the view under the pins, each read under the exit's bounded statements. The rebuild reads no attachment: every ref renders as a placeholder, since the kept rows' heads take only the view's `base` (the epoch's prompt and the frozen tools), its length and its history start, and the kept rows come from the iterations. Its transaction then takes the conversation write and the turn `FOR UPDATE` (`lockTurnForExit`), closes the iterations (`closeInterruptedTurnRows`), re-lists them, builds the kept messages and their heads, inserts them and transitions the turn. A user row or `turn_inputs` that appeared since the first read returns it to the rebuild, at most three times, as `preparation-fence.ts` bounds `prepareTurn`.

- **No user row:** Fail as `released` (`releaseTurn`, guarded on `user_message_id IS NULL`); the settlement wake admits the turn's own and deferred rows with the new message.
- **User row:** the kept transcript, then `interrupted` (`interruptTurn`). It holds the completed iterations as `persistTurn` writes them, the iterations closed above, and the closing copy ("Stopped to read your new message.", the stream's abort copy), a text block tagged `interrupt_notice`: the last block of the last kept message when that is an assistant row, else a row of its own, since no adapter merges two consecutive assistant rows. So it follows the text of a fragment, or a reply (`final` or `truncated`) that committed before the request, kept with its iteration's head; after a tool round or a continuation prompt it is a row of its own. A `degraded` last iteration, committed before the request, keeps the iterations before it as `persistTurn` replays a degraded ending and none of its output; the copy is a row of its own, and no apology is written or sent. The tag is one of `HARNESS_ROW_TAGS` and not a prompt tag, so the web history and the Observer show it, as they show the truncation notice. That row is the turn's `reply_message_id`. A turn with no iteration keeps its user row and the closing row; one with no `turn_inputs` (paused in `prepareTurn` after the user row) gives the closing row the user row's profile and model, no head and 0 output tokens. Rows `answered`. The next turn's request is the stored transcript under its own pins ([prompt-caching.md → Append-only Transcript](prompt-caching.md#append-only-transcript-confirmed)).

The lane report never writes `released`: `TURN_FAIL_KINDS` leaves it out, as it leaves out `rows_deleted`, so a failure typed `released` reads as `internal` and `chk_turns_released` never meets a report. A stopped turn reads and writes no cooldown. At a pause's generation 1 the notice goes before `decidePaused`, so a turn interrupted at its first pause has sent the pause notice: residual. Readers of a terminal turn gain an `interrupted` arm: persist's re-run, Fail's stale match, the failure notice (none), reply routing, the rejected-attachment marks (none), the reconciler's settlement scan and retention (terminal, through `TERMINAL`), and the Observer, which reads it like `completed`. `released` owes no failure notice and arms nothing.

## The lane report

`report-turn-failure` is a Temporal function on `flow/function.failed` (`where: functionId === "handle-message"`, `concurrency: { scope: "turn-report", key, limit: 1 }`), so no other function's report starts it or enters its history; its key narrows `data.event` by `name` (`turn/wake`) to `conversationId`, else the job id. Its activity `reportTurnFailure` (`agent/handle-message/report-turn-failure.ts`, 30 s, 5) runs behind the conversation write:

| Report `reason` | Turn by `execution_key` | Does |
|-|-|-|
| `failed`, `timed_out`, `lane_error` | Held | Fail with the failure's type if it is a Fail kind, else `internal`, write key `failed:<jobId>`; notice for Fail's `turnId`; `emit` `entered`, best-effort |
| `terminated` | Held | Fail `terminated`; notice for Fail's `turnId` |
| `cancelled` | Failed `cancelled` by the workflow's cancel exit | Fail replays it as `failed`; no notice: the exit sent it |
| `failed`, `timed_out`, `lane_error` | None | Notice; the rows stay `pending` for the next arrival |
| `cancelled`, `terminated` | None | Nothing: no turn was opened to notify about |
| any | Terminal | Logs |

Every Fail is the guarded transition, so a report and the reconciler settle a turn once, whichever commits first. The workflow's own Fail never runs out of attempts, so a report fails a held turn only for a workflow that failed before reaching its Fail, a bug in workflow code, or one terminated. A report consumed late, after the reconciler abandoned the turn, finds it terminal and logs. A report whose activity runs out of attempts, or that never runs because its lane was cancelled, leaves the turn held, and the reconciler abandons it: the rows are retried through the settlement wake without the cooldown the report would have armed, and with no notice, since `abandoned` owes none. Both are residuals.

## Stranded work and the reconciler

**One rule.** A job the lane or the dispatcher accepted is reported when it fails, so it strands work only when an operator terminates it, its lane, or an unlaned run, or when a report itself fails. The reconciler re-drives what a domain row proves owed; the rest is a residual with an operator action:

| Stranded | Proof | Recovery |
|-|-|-|
| A held turn whose workflow is closed or unknown | `turns.status` | The reconciler fails it `abandoned`; its settlement wake admits its own and deferred rows |
| A settlement wake never admitted | A terminal turn with `settlement_wake = 'owed'`, no held turn in its conversation | The reconciler records the wake again, id `turn-settled-<turnId>:redrive`, and moves `settlement_wake` `owed` → `redriven` in the same transaction; the scan reads only `owed`, so a turn is re-driven once whatever the relay does. Consume moves `owed` or `redriven` to `consumed`, so whichever wake comes second is a no-op. A re-drive lost in turn leaves `redriven`: residual, the next arrival or `cogmo turn wake` |
| An `owed` delivery row whose owner is a closed Temporal workflow | `reply_deliveries.status`, `owner_workflow_id` | The reconciler runs `deliverToSession`, then `failDelivery` if it runs out |
| A window `turn/wake` accepted and never admitted; a `route-wake` run terminated or out of attempts | None that separates it from rows waiting by design (a failure streak) | Residual: the next arrival, or `cogmo turn wake <conversation-id>` |
| A stage cursor or a parked gate with no job | See [`pipeline-stage-runner`](#pipeline-stage-runner-proposed) | Residual: `cogmo pipeline resume` |

**`cogmo turn wake <conversation-id>`** (`cli/turn.ts`) records an owed `inbound/ready` `{ origin: "window", triggerInboundId: null }`, id `operator-wake-<id the CLI mints>`, so it is routed like any window wake with no trigger: it Defers to a held turn without an interrupt request or a pause notice, or forwards to admission, which takes every pending chat row and, in a cooldown, sends no notice ([turn-batching.md → Admission](turn-batching.md#admission)). With no pending row it records nothing and says so.

The **reconciler** is a Schedule, `turn-reconcile`, every 5 minutes ([turn-batching.md → The reconciler](turn-batching.md#the-reconciler-confirmed)). The settlement scan runs before the abandons; each scan reads 50 rows, oldest first; the delivery scan reads only a turn's reply rows. It acts on a row whose owner the server reports closed for more than 15 minutes. An owner it doesn't know: a held turn is abandoned; a turn owing its settlement wake is treated as closed once the row is 15 minutes old, a copy of a wake still in flight being Consume's no-op; a delivery is left (past retention), and its scan reads only rows younger than the namespace's retention, which the retention sweep deletes after. A closed owner's `deliverToSession` can still be running past its timeout, since an activity runs until it sees a cancel; a send that lands after the reconciler's is a duplicate, delivery's at-least-once residual ([Streaming and delivery](#streaming-and-delivery)). Its activities (`listStrandedTurns`, `abandonTurn`, `listOwedSettlements`, `rewakeSettlement`, `listOwedDeliveries`: 1 min, 5 attempts) take a Temporal client by injection, as the dispatcher's do; the settlement scan reads `turns_settlement_owed_idx`.

## `pipeline-stage-runner` `[proposed]`

The stage series' starting point. Decided: the `pipeline_runs` columns below, and a stage turn whose iterations and tool results are stored in rows, as the chat turn's are. The stage runner shares the turn's lane and these: `reply_deliveries`, `deliverToSession`, the lane report's shape, the reconciler's delivery scan and the stranded-work rule. Everything else it needs is here.

**Schema.** `pipeline_runs` gains:

| Column | Type | |
|-|-|-|
| `stage_index` | integer NOT NULL, `CHECK (stage_index >= 0)` | The position of `current_stage` in the pinned definition, written with it. The migration backfills it from each run's definition, a terminal run whose stage is absent (a run failed `unknown_stage`) getting 0. A non-terminal run with an absent stage is refused before any migration, by a boot guard beside the Daytona guard ([Cutover](orchestration-temporal.md#cutover-proposed)) |
| `origin_turn_id` | UUID FK `turns.id`, nullable | The turn whose `start_pipeline` call opened the run, from `ToolCallContext.turnId`; NULL for a run started elsewhere, or before the cutover |
| `stage_checkpoint` | JSONB, `StageCheckpointSchema`: `{ stageIndex, iteration, outcome: "replied" \| "degraded" \| "truncated", replyMessageId: string \| null, artifact? }` | The current stage's committed turn; `replyMessageId` NULL when the stage produced no text |

```sql
CHECK chk_pipeline_runs_checkpoint: stage_checkpoint IS NULL OR (status = 'running'
  AND (stage_checkpoint->>'stageIndex')::int = stage_index AND (stage_checkpoint->>'iteration')::int = iteration)
```

`chk_pipeline_runs_parked_gate_unclaimed` compares the claim's gate key with `id || ':' || stage_index || ':' || iteration`.

| Checkpoint from | To | By | Guard |
|-|-|-|-|
| NULL | set, no artifact | `runStageTurn`, with the stage's messages and delivery rows | `WHERE id AND status = 'running' AND stage_index AND iteration AND stage_checkpoint IS NULL` |
| set, no artifact | set, artifact | `extractStageArtifact` | The same cursor, `artifact` absent |
| set | NULL | `advanceStage`, `completeRun`, `failRunAt`, a cancel | The transition that moves or ends the cursor |

**Events.** `pipeline/stage.due` is `{ runId, stageIndex, iteration, conversationId }`, id `pipeline-stage-due-<runId>-<stageIndex>-<iteration>`. The gate key is `<runId>:<stageIndex>:<iteration>`. `pipeline/gate.pending` is `{ runId, gateKey, conversationId, timeoutMs, onTimeout }`. Every gate activity returns a closed verdict and loads names in its body: the resolver's `ResolveGateOutcome` keeps `kind`, `status` and the next cursor and drops `pipelineName` and stage slugs; its notices are built inside `notifyPipelineGate({ runId, gateKey, notice })` (30 s, 3 attempts, best-effort), where `notice` is a kind; its advance writes `stage_index` and records the next `pipeline/stage.due` owed, as `advanceStage` does.

**Tap edge.** A button's `callback_data` carries the run id, the action and `gateToken`, the first 8 hex of SHA-256 over a gate key, not the key (`agent/pipeline/gate-keyboard.ts`). A keyboard posted from the major uses the versioned form `pipe2:<runId>:<action>:<token>` over the index-form key, 59 bytes at most against Telegram's 64 ([InlineKeyboardButton](https://core.telegram.org/bots/api#inlinekeyboardbutton)); one posted before the cutover is `pipe:` over the slug-form key `<runId>:<current_stage>:<iteration>`. The edge compares a `pipe2:` token only with the index-form token of the run's current gate and iteration, and a `pipe:` token only with its slug-form token, then emits the index-form key, so an old button settles the gate it was posted for. Residual, as today: two gates of one run whose tokens collide (2^-32) accept each other's buttons.

**Claim migration.** The migration that rewrites `chk_pipeline_runs_parked_gate_unclaimed` to the index form runs, between the generated `DROP CONSTRAINT` and `ADD CONSTRAINT`, a commented data statement setting `gate_resolution = NULL` on every run: a claim only lets the resolver that wrote it recognise its committed resolution on a retry, no resolver crosses the cutover, and a retained slug-form claim of an earlier gate can equal a later gate's index-form key when a stage is named with a number.

**The workflow.** `pipelineStageWorkflow` in `agent/pipeline/stage-runner.workflow.ts`, on `conversationTurnLane` keyed by the run's conversation, triggered by `pipeline/stage.due`:

| Step | Activity → result | Kind, timeouts, attempts |
|-|-|-|
| Load | `loadStageRun` → `agentic` \| `gate` \| `not_at_cursor` \| `unsupported` | Local, 5 s, 3 |
| The origin wait | `readOriginDelivery` → `ready` \| `waiting`: `origin_turn_id` is terminal and has no `owed` delivery row; polled every 2 s, at most 30 s, then proceeds. A NULL origin is `ready`: a run the cutover re-arms at its first stage starts without waiting, as today when the origin's `response/ready` went by first | Local, 5 s, 3 |
| Gate | `parkAtGate` → `parked` \| `stale`; records the owed `pipeline/gate.pending` | 30 s, 5 |
| Turn | `runStageTurn` → `replied` \| `degraded` \| `truncated` \| `stale`: the loop, then one transaction with its messages, the checkpoint and its delivery rows; a set checkpoint returns its outcome | Heartbeat, 60 min, 3 |
| Delivery | `deliverToSession` per `owed` row, whatever the outcome | As the turn's |
| Outcome | `degraded` → `failRunAt(turn_degraded)`; `truncated` → `failRunAt(turn_truncated)`; `replied` goes on | — |
| Artifact | `extractStageArtifact` → `extracted` \| `invalid`, into the checkpoint; `invalid` → `failRunAt(artifact_invalid)` | Heartbeat, 5 min, 3 |
| Advance | `advanceStage` / `completeRun` → `advanced` \| `completed` \| `stale`: the artifact into `stage_outputs`, the cursor moved, the checkpoint cleared, the next event owed | 30 s, 5 |
| Failure | `failRunAt` → `failed` \| `stale`: reason and detail into the run row | 30 s, 5 |

A lane report for `pipeline-stage-runner`, narrowed by `where: functionId === "pipeline-stage-runner"`, fails the run at the reported cursor through `reportStageFailure` (30 s, 5).

**Before the checkpoint**, a retry replays the stage's committed call plan: `runStageTurn` stores each iteration's outcome and each tool result in rows of the `turn_iterations` and `turn_tool_results` shape, keyed by the run, `stage_index`, `iteration`, the loop iteration and the position, and rebuilds its loop state from them as `llmIteration` does. The iteration in flight re-bills, a `safe` call whose result was lost runs again with its key, and a `once` call started and not settled reads `unknown`: the chat turn's windows. Whether the rows are a fourth table or the turn tables with a nullable owner is the series' to design.

**`cogmo pipeline resume <run-id>`** (`cli/pipeline.ts`) re-drives a stranded run under an identity no closed workflow holds: a `running` run gets `pipeline/stage.due` at its cursor with id `pipeline-stage-due-<runId>-<stageIndex>-<iteration>:resume-<id the CLI mints>`, whose stage checks the cursor and resumes after a checkpoint; a `waiting_gate` run gets its waiter started through `dispatcher.startRun` as `pipeline-gate-waiter:<gateKey>:resume-<id>`, only when the gate's canonical waiter (`pipeline-gate-waiter:<gateKey>`) is closed or unknown; it checks `isPipelineGateParked` and doesn't post the keyboard again. A re-armed waiter restarts the gate's timeout and reminders from its start. A second resume while a resumed waiter lives starts another, and `pipeline/gate.settled` cancels only the canonical one: residual, a doubled reminder, since each waiter checks the gate before every reminder and the second timeout reads `stale`. A copy that meets a moved cursor or an unparked gate does nothing.

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| Retried after the checkpoint | Checkpoint | Returned; no second transcript or delivery |
| Retried before it | Committed iterations and tool rows | Replayed; the iteration in flight re-bills, as in the chat turn |
| Terminated after an advance or park | Cursor moved, next event owed | The relay delivers it |
| Its job lost from the lane | `running`, no job | Residual: `cogmo pipeline resume` |
| `gate.pending` accepted, its waiter never started | `waiting_gate`, no timeout or reminders | Residual: the user's tap, or `cogmo pipeline resume` |
| Origin turn never settles its deliveries | Origin `owed` | The wait proceeds at 30 s |

**Tests.** A `pipe:` tap posted before the cutover resolves the re-armed gate, and one for an earlier gate of the run is refused, a numeric stage name included; a `pipe:` token equal to the current gate's index-form token and not its slug-form token is refused, and one equal to both (a gate at index 1 named `1`) resolves it; a `pipe2:` tap resolves its gate; the boot guard refuses a `running` and a `waiting_gate` run with an absent stage, writing nothing, and the next boot after the old release's remedy migrates; the migrations over a run parked at index 1 holding a slug-form claim of a gate named `1` at index 0, and over the same run `running` at index 1 that later parks: the CHECK validates and the park succeeds; the `stage_index` backfill over a `running`, a `waiting_gate`, a terminal and a terminal `unknown_stage` run; a degraded, truncated or invalid stage fails the run after its transcript and delivery; `cogmo pipeline resume` restarts a closed stage id and a waiter-less gate, starts no waiter while the canonical one runs, and a copy is a no-op; a NULL origin doesn't wait; a retry after the checkpoint writes no second transcript; termination after the advance still runs the next stage; the origin wait ends at the origin's delivery; the resolver and gate events carry no slug or name in `fetchHistory()`; replay histories for the stage, the gate waiter and the resolver; a retry after a committed iteration and a settled tool row re-runs neither.

**What the series owes the released major:** the stage's iteration and tool-result rows, above; its build steps ([Build order → The stage series](#the-stage-series-proposed)); a guarded waiter replacement for `cogmo pipeline resume`, which checks for an active replacement before starting one and cancels it on settlement; retiring `ToolSpec.durable`.

## Cutover and deploys

The major's tool table carries `retry` where the last release's carried `durable`, so each conversation opens one `configuration` epoch at its next turn ([crash-recovery.md → Tool durability policy](crash-recovery.md#tool-durability-policy)). At the [cutover](orchestration-temporal.md#cutover-proposed) from the last Inngest release no `turns` row is open after its migration ([turn-batching.md → Rollout](turn-batching.md#rollout)), so no turn crosses engines; the cutover re-arms waiting inbound rows, parked gates under the index-form key and `running` stage cursors; `stage_index` is backfilled from each run's definition, retained gate claims are cleared, and `origin_turn_id` is NULL on the runs it finds; a gate keyboard posted before the cutover still settles its own gate ([`pipeline-stage-runner`](#pipeline-stage-runner-proposed) → Tap edge); a stage the last release persisted and didn't advance runs again ([orchestration-temporal.md → Cutover residuals](orchestration-temporal.md#cutover-residuals)). Within the released major, a deploy replays open workflows on the new code: a change to the commands a workflow issues goes behind `patched()`; the row schemas (`FrozenTurnInputsSchema`, `TurnIterationOutcomeSchema`, `TurnToolOutcomeSchema`, `StageCheckpointSchema`) and every activity's arguments and results change additively ([temporal.md → Versioning](../.agents/rules/temporal.md#versioning)).

## Failure modes

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| `routeWake` commits, result lost | Rows deferred, a request, or an owed `turn/wake` | The retry re-decides on the same rows |
| `route-wake` terminated, or out of attempts | Nothing, or a request | [Stranded work](#stranded-work-and-the-reconciler); a recorded request is read at the turn's next safe point |
| `admitTurn` commits, result lost | Turn `open` | Replay returns it; on the last attempt, the lane report fails it |
| A duplicate `turn/wake` after retention | A terminal turn | Replay returns `settled` |
| The workflow dies before admission | No turn | Notice; rows `pending` for the next arrival |
| `prepareTurn` dies after the user row | User row | The retry finds it, skips transcription and freezes afresh; STT before the commit is re-billed. Residual: the retry's recall query lacks the voice transcripts |
| `prepareTurn` dies after its summarization call, before `turn_inputs` commits | The rows committed so far | The retry loads under a stored summary and summarizes nothing again. Residual: the summarization call is re-billed when the attempt died before `persist-summary` committed, or when the turn stores no summary (capped at `max_tokens`, or its write failed); the counts and recall are re-sent |
| A `prepareTurn` retry after an attempt committed its user row, epoch or turn context | Those rows | The retry re-reads the profile, the model and the tool registry, so a change between the attempts gives the turn the retry's model and tools under the system prompt and turn context the earlier attempt stored. The user row keeps the earlier attempt's profile and model; `turn_inputs` and the reply rows carry the retry's. Residual: the next turn opens a `configuration` epoch |
| Two `prepareTurn` attempts overlap (a timed-out attempt still running) | One summary per cutoff, one `turn_inputs` | The guards and fences above: a stale attempt writes nothing and returns no failure once the other settled the turn, and `turn_inputs` records the voice decision of the stored turn context. Residual: two attempts past the summarization fence both bill the call; when their texts differ, the turn may send the text the row under its cutoff doesn't hold, and the next turn, continuing the epoch under that row, fails its head check once and opens a `prefix_violation` epoch |
| A `prepareTurn` attempt superseded at each of its three builds, the turn still unsettled | No `turn_inputs` | It throws, which reads as an internal failure after the activity's attempts. Reachable only by sustained overlap, a `/compact` storing a summary at the same cutoff, or a rejection marked before each freeze; a turn settled by then returns what the rows hold |
| An attachment the turn sent is marked rejected after its view loaded | The mark | Before the freeze, the freeze finds the mark and builds again over the placeholder. After it, no attempt of the turn marks one, since a failure marks only an unsettled turn; a refusal outside the turn's attempts can. `rebuildTurnView` reads marks live, so the turn's later requests render the placeholder where its first sent the attachment. Residual: the stored heads' check fails for the turn |
| A concurrent `/compact` stores the turn's cutoff first, with other text | The other text under the cutoff | `viewRewrite` records the turn's summary, so every request of the turn sends the text the turn built |
| Inside `llmIteration`, before the outcome commits | `open` | The retry claims a larger lease, re-sends and re-bills, within the bound in [What re-bills](#activities) |
| After the outcome commits | Outcome stored | The retry returns it, no provider call. An attempt already past its fence completes its request, billed |
| A timed-out `llmIteration` attempt still running | Two leases | Only the larger writes; its cancel writes nothing, since the turn holds no request |
| Between `toolCall`'s `started` row and the handler's effect, or the effect and `settled` | `started` | A `safe` tool runs again with the same key; a `once` tool settles `unknown` |
| A worker death mid-tool | `started` | The heartbeat times it out at `TURN_HEARTBEAT_TIMEOUT`; as above |
| An event-loop stall longer than `TURN_HEARTBEAT_TIMEOUT` | Two leases | A false timeout: the larger lease re-runs and, for `llmIteration`, re-bills. The timeout follows the heartbeat rule ([Activities](#activities)); a stall that reaches it shows as a large `maxBeatGapMs`, and as `cancellation: timed_out` when the worker receives the timeout ([Operability](#operability)) |
| A late tool attempt after its position settled | `settled` | Its write reads `stale`; its effect may land, which `unknown` told the model |
| A worker death mid-stream | `open` | Retried after the heartbeat timeout; the session is not covered, so final delivery reaches it |
| `completeIteration` committed, its cards not all pushed, or cancelled after the commit | Closed | The retry finds the close committed and pushes the cards again, from the committed rows |
| `llmIteration` committed its outcome, then died or was cancelled before appending the truncation notice or before the seal | Outcome stored, the iteration unsealed | The retry returns the stored verdict and neither appends nor seals. Whether the sessions read covered is `finishStream`'s coverage rule |
| A stream refused or broken after frames were pushed, then repaired by `stream_replay` | Outcome stored from the replay; `emitted` holds the first attempt's text and its calls' ids beside the replay's | The first attempt's text and cards stay on screen, a card possibly for a call that never runs. `finishStream`'s coverage rule compares the streamed ledger with what the turn kept, and a session whose stream differs gets final delivery of the stored reply |
| `llmIteration` appended the notice and a handle failed to take it | Outcome stored, the iteration sealed | That session is short of an append and reads uncovered, so final delivery sends the reply |
| A pausing kind out of attempts | `paused` | Lane held, one notice, resumed on the timer |
| A pausing kind at or past `deadline`, or at `MAX_PAUSES` | `failed` (the reason) | No pause and no pause notice; the cooldown is armed |
| `pauseTurn` committed, result lost | `paused` | The replay returns its generation, and the notice follows once. Residual: a `notifyPaused` attempt that sent and then died sends the notice twice |
| `loadTurnFlags`, `pauseTurn` or `resumeTurn` out of attempts at a pause (a Postgres outage) | `failed` (`internal`, or `timed_out` for a timeout), before the ceiling | Residual: the pause wait runs outside `pausable`'s catch, so an outage longer than those activities' attempts fails the turn rather than waiting it out |
| A late attempt of the generation before the pause, running after it | `paused` | It reads the turn not runnable and writes nothing. After the resume the turn's generation is past its own, so every guarded write, its ownership read and each of `prepareTurn`'s writes refuse it; an outcome it stored while the turn was still at its generation is returned to the new generation's attempt |
| The workflow terminated while paused | `paused`, its owner closed | The reconciler's held scan reads `paused`: `abandoned` after 15 minutes |
| The workflow fails while paused (a bug in workflow code) | `paused` | The lane report's Fail, whose guard takes `paused` |
| A native cancel while paused | `failed` (`cancelled`) | The cancel exit's Fail, from `paused` |
| `routeWake` committed `notify_paused`, result lost | Rows deferred | The retry appends nothing new and returns `notify_paused` again. Residual: a `notifyPaused` attempt that sent and then died sends the notice twice |
| A window wake while paused | Rows deferred | One pause notice per `user`-triggered window; the exit owes the settlement wake |
| A paused turn on Telegram | The stream key open | Residual: a typing indicator through the pause ([Pauses](#pauses)) |
| A terminal kind, the ceiling | `failed`, cooldown armed, lapse wake owed | One transaction |
| `failTurnAndArm` committed, result lost | `failed` | The keyed write returns the recorded blob |
| `failTurnAndArm` or `interruptTurn` during a database outage | Held turn, the workflow `failing` or `interrupting` | Retried without limit; the lane waits for Postgres, as everything on it does |
| Object storage unreachable during `interruptTurn` | The exit commits | It reads Postgres only. The heads hash `base`, the view's length, its history start and the kept rows; a ref renders as one block whatever its bytes, so a placeholder leaves all four as the attachment would, and no rendered block reaches a stored row |
| A bug in one of them | As above | Residual: the lane held until the build that fixes it; each attempt fails the same way |
| A lock on the conversation row that is never released | As above | Each attempt ends at `lock_timeout` and retries. Residual: the lane held until the lock's holder ends; each attempt fails the same way |
| A statement of the write always past `statement_timeout` | As above | Residual: the lane held until the statement's cause is fixed; each attempt fails the same way |
| An exit-write attempt timed out and still running beside its retry | One commits | The conversation row lock serialises them; the later one reads the outcome back |
| The workflow fails before its Fail (a bug in workflow code), or is terminated | Held turn | The lane report, or the reconciler |
| A paused turn across a restart or deploy | `paused`, its timer on the server | `deadline` is carried |
| Two controls and the timer at once | One decision | `decide`'s precedence |
| A `/repair` resume after the pause it named ended, or its attempt retried | Rejected by the validator, or answered once by its update id | Logged; the turn is as `decide` left it |
| A second `/repair` within one pause, the first request's run retained | `paused` | Residual: the start is deduplicated and nothing is sent, though the reply says the retry runs now; if the first run was dropped or rejected, the pause timer resumes the turn |
| A `resume_now` while `pauseTurn` runs | `paused` in Postgres, not yet in the workflow | Rejected `phase`, and resent |
| A send no worker answers, a server it can't reach, or a read of the turn that stalls | Unchanged | `unreachable` at the sender's deadline: the activity's attempt fails and retries, the CLI exits 1 |
| `resumePausedTurn` out of attempts | `paused` | The pause timer resumes it; the user's retry-now is lost |
| A `resume_now` accepted, then `decide` takes another exit | As `decide` left it | Answered `superseded { by }`, and `resumePausedTurn` logs it |
| A control during a continue-as-new or the return | Unchanged | Rejected `phase`, and resent |
| `persistTurn` committed, result lost | `completed` | The retry returns the reply id |
| The workflow terminated after `persistTurn` | Deliveries `owed` | The reconciler, after 15 minutes; a send of the closed workflow still running is a duplicate, the at-least-once residual |
| `deliverToSession` sent, then died | `owed` | Residual: the session gets the reply twice |
| A delivery out of attempts | `failed` (`out_of_attempts`) | The transcript holds the reply |
| Two wakes at once | One turn | The second Defers, and the first turn's exit wakes its rows |
| An interrupt at `admitting` or `preparing` | Request | `decide` after admission: `released` before the user row, `interrupted` after |
| An interrupt during `model`, `tools`, `closing`, `paused`, `finishing` | As [Busy policy and interrupt](#busy-policy-and-interrupt) | The row decides; a tool group and `finishing` run to their end |
| An abandon at any phase | `failed` (`operator`) | Deferred rows woken; own rows wait for the next arrival, with the notice |
| An abandon while `prepareTurn`, a tool, `completeIteration` or `degradedReply` runs | `failed` (`operator`) | `TRY_CANCEL`: an attempt that runs on writes nothing, its writes reading `stale`; residual: a provider call, an effect or a push it finishes |
| An abandon racing another Fail (the lane report, the reconciler) | `failed`, the first writer's kind | Fail returns `settled`, and the abandon is answered `superseded { by: "failed" }` |
| An abandon's Fail committed, result lost | `failed` (`operator`) | The replay returns the committed verdict, a later write's `superseded`; either answers `abandoned` |
| A native cancel with controls pending | `failed` (`cancelled`) | They are answered `superseded { by: "failed" }` before the cancel exit |
| An activity running after its turn failed | `failed`; a `started` tool row or `open` iteration Fail's snapshot missed | Its writes read the turn terminal and return `stale` ([What the guards enforce](#tool-call)); residual: a stream, effect or bill it finishes, and the row, until retention |
| `interruptTurn` committed, result lost | `interrupted` or `failed` (`released`) | The replay returns it from the committed row |
| `routeWake` recorded a request, result lost; or retried after the turn exited | The request | The retry finds the wake on `uq_turns_interrupt_wake` first and returns the recorded answer, so it never targets a newer turn |
| A second `user` window wake on a turn that carries a request | Rows deferred | `deferred`, no pause notice; one request per turn |
| A stray, duplicate or lost signal | Unchanged | A stray one is checked against `loadTurnFlags` before any cancel, and the count stops a busy loop; a lost one leaves the request for the next safe point or the pause timer |
| A signal to a workflow that has closed | The request on a terminal row | Not-found is success; the request is ignored and the settlement wake answers the deferred rows |
| An outcome committing while `llmIteration` is cancelled | The outcome | The rows decide: `awaiting_tools` closes its calls `not_started`, a `final` completes |
| `llmIteration` commits its outcome, then the interrupt's cancel throws | The outcome | The re-run returns the stored verdict, and the run goes on from it |
| An earlier attempt of `llmIteration`, past its fence, storing its outcome after the request (its retry returned `interrupted` without a claim) | The request | `recordIterationOutcome` reads the turn `FOR SHARE` with the request and writes nothing; the attempt stores what it streamed as the fragment. The read conflicts with `requestInterrupt`'s update, so an outcome committed before the request is the one the re-run reads, and none commits after it under the exit |
| A request commits after a pause wake's read chose a resume | The request | `resumeTurn` refuses it (`interrupt_requested`), and the paused decision is taken again with the request: the deadline or an abandon accepted while `resumeTurn` ran first, else the stop at the paused generation |
| An earlier `llmIteration` attempt's outcome commits after a retry's first read, then a request before the retry's claim | The outcome | The refused claim reads the row again and returns the stored verdict, with no provider call; the run goes on from it, as from any stored verdict |
| A local activity (`loadTurnFlags`, `resolveReplyTargets`) out of attempts | As the activity's failure | It reaches the workflow unwrapped and is read as an activity's failure: the turn takes its own exit. The watcher's read logs it and reads again at the next signal |
| A confirmed interrupt whose cancel is never acknowledged | Paused, then the interrupt | The heartbeat timeout reads as `timed_out`: the turn pauses, the notice going out at generation 1, and the paused decision takes the interrupt. Residual: one pause notice before the stop |
| A late claim beside `interruptTurn`, after the request | The request | The claim reads the turn `FOR SHARE` with the request and writes nothing (`interrupt_requested`, `llmIteration` returns `interrupted`). A request committed after that read waits on the share lock, so the exit's snapshot holds the claim and closes it |
| A dead or unacknowledged `llmIteration` attempt after `interruptTurn` | `interrupted` | Its fragment write reads the turn terminal, through `40001` when its snapshot predates the commit. Residual: what it streamed is on screen and not in the transcript |
| A late `setTurnUserMessage` racing the release | One of them | They update the same turn row, so the later one raises `40001`; `releaseTurn` requires `user_message_id IS NULL` and `chk_turns_released` backs it |
| A late tool settle, `completeIteration`, outcome, cap row or apology after the stop | `interrupted` | Each reads the turn terminal and writes nothing. Residual: an effect or bill already past its fence |
| A late `persistTurn`, Fail, `pauseTurn` or `resumeTurn` after the stop | `interrupted` | `turn_failed`, `settled { status: "interrupted" }` and `stale`; the run that reads them ends `superseded` |
| A push after `finishStream(stopped)` | The key closing | It drops |
| An abandon and an interrupt at once | `failed` (`operator`) | Abandon wins at every decision; once `interrupting`, the validator refuses abandon |
| A request across a continue-as-new | The request | The carried run's first `decide` reads it; the signal reaches the workflow id's current run |
| An external Fail (the lane report, the reconciler) racing `interruptTurn` | The first writer's | Under the conversation lock: `interruptTurn` reads `terminal`, or Fail `settled { status: "interrupted" }` |
| `llmIteration` commits `final`, `truncated` or `degrade`, its worker dies before reporting, the activity runs out of attempts on its heartbeat timeout, and a request is recorded before or during the pause | `paused`, then `interrupted` | The paused decision takes the interrupt, and `interruptTurn` keeps the reply with the closing copy as its last block, or for a degrade the iterations before it and the copy alone. Residual: no `reply_deliveries` row is planned for a stopped turn, so the reply is not delivered again; a session shows what the attempt streamed while its handle lasted, ended with the stopped copy, and a channel without streaming shows nothing of the turn. The transcript holds the reply, and the next turn answers |
| A `failed` iteration on a held turn | Held | Unreachable: only Fail's close writes `failed`, in the transaction that makes the turn terminal. `interruptTurn` throws on it, a bug: the lane held as for any bug in an exit write |
| A native cancel during `finishStream(stopped)` | `failed` (`cancelled`) | The exit's rule, though a request is recorded |
| `resumeTurn` committed, result lost | `open` at the generation | The replay returns `resumed`, and the paused activity runs again |
| An abandon cancels a running `llmIteration` | `open`, nothing written | The cancel goes to `decide`, which takes the abandon |
| The report of a workflow that failed before its Fail runs out of attempts, or is consumed after the reconciler | Held, then `abandoned`; or terminal | [The lane report](#the-lane-report): residual, no cooldown armed and no notice |
| A settlement wake never admitted | Terminal turn, wake `owed` | The reconciler records it again and marks it `redriven` |
| The re-driven wake also never admitted | `redriven` | Residual: the next arrival, or `cogmo turn wake` |
| An `owed` delivery past retention, its owner closed or unknown | Row deleted by `sweepTurnRows` | Residual: the reply is lost to that session; the transcript holds it |
| `sweepTurnRows` reaches a terminal turn whose reply is still `owed` | Turn's child rows kept | Delivery and the reconciler rebuild the reply from them; the turn is swept on the run after its last `owed` row goes |
| The reconciler's `deliverToSession` out of attempts | `failed` (`out_of_attempts`) | `failDelivery`; no retry loop |
| A native cancel or termination | `failed` (`cancelled`/`terminated`) | As `operator`; one notice, the cancel exit's or the report's |
| A termination while the cancel exit's Fail is in flight, or between its commit and its notice | `failed` (`cancelled`) | Residual: no notice; the Fail can commit after the termination, and the report's Fail reads the turn settled |
| An `admitTurn` attempt that timed out admits rows after its retry returned `none` | Turn `open`, no workflow running it | The reconciler abandons it and its settlement wake admits the rows again. Residual under a native cancel: the report's Fail is the turn's first, `cancelled`, and sends no notice; the rows wait for the next arrival |
| History near its limit | Continued as new | At a boundary or a resume |

**Cost bounds.** One `llmIteration`: 3 attempts × 2 requests (a stream and its `stream_replay`). One turn: 20 iterations × 6, plus `prepareTurn` and `degradedReply` × 3. Each resume re-runs the paused activity, at most 50; auth and billing failures are refused unbilled.

## Operability

**Every activity attempt logs one line when it starts and one when it ends.** One activity interceptor, `logActivityAttempts` (`src/temporal/attempt-log.ts`), writes both through the process logger for every activity the worker runs, the flow layer's and other modules' included. It sits on the worker's `interceptors.activity` outside `scrubActivityFailures`, so the end line reads the scrubbed failure history records; the scrub interceptor's own `activity failed` line keeps the error's text, which these lines never carry. Turn activities add their keys through `turnAttemptKeys` (`agent/handle-message/attempt-keys.ts`), which the composition root passes to the interceptor as `createTemporalWorker`'s `attemptKeys`: `src/temporal/` doesn't read domain arguments, and takes only the keys below from the extractor's answer, each only when its value has the key's type: a UUID for `turnId` and `conversationId`, a non-negative safe integer for the rest. Logging never changes how an attempt runs: whatever the extractor, the result's inspection or the logger throws or returns, the activity runs once, and its result is returned and its error rethrown unchanged. The extractor is synchronous, total and leaves its input unchanged; it reads the activity's arguments uncopied.

| Field | Line | Value |
|-|-|-|
| `msg` | Both | `activity attempt started`, `activity attempt ended` |
| `activityType`, `activityId`, `attempt` | Both | The activity's `Context.info` |
| `workflowType`, `runId` | Both | The calling workflow's type and run; a visibility query on `RunId` finds the execution. The workflow id is left off: a pipeline gate waiter's embeds a stage slug until the [stage series](#the-stage-series-proposed) moves the gate key to its index form |
| `turnId`, `conversationId`, `generation`, `iteration`, `position` | Both, turn activities | Each only where the activity's arguments carry it ([Activities](#activities)), parsed by a Zod schema that picks only these keys |
| `lease` | Both, `llmIteration`, `toolCall`, `completeIteration`, `degradedReply`; `interruptTurn` | `10 × generation + attempt`; `interruptTurn`'s `10 × generation + 9` ([Units](#units)) |
| `keys` | Both, when reading the activity's arguments or running the extractor throws, or it answers with a promise or anything but a plain object | `extractor_failed`; the line then carries no domain keys. The extractor doesn't run when the read of the attempt's ids fails, which `context` marks |
| `context` | Both, when a read of the attempt's `Context` fails | `read_failed`: its ids on both lines, its cancellation or beat record on the end line, are missing for that reason and not because they don't apply |
| `settled` | End | How the body settled: `returned` or `failed` |
| `cancellation` | End, once `cancellationSignal` has aborted | What the worker observed, below |
| `outcome` | End, `returned` | The kind of the result, unwrapping `resultActivity`'s `{ ok: true, value }` and `{ ok: false, error }`; absent when the result carries no kind |
| `failureType`, `retryable` | End, `failed` | The scrubbed `ApplicationFailure`'s type and whether it retries; `other` with no `retryable` for any other throw, such as a cancellation |
| `durationMs` | End | Since the start line |
| `beats`, `maxBeatGapMs` | End, heartbeating activities | The count of beats and the longest gap, between two consecutive beats or from the last beat to a call's settlement, which `heartbeating` records per attempt across all its calls |

The end line is the worker's observation. `cancellation` is one of `timed_out`, `worker_shutdown`, `reset`, `paused`, `cancelled`, `not_found`, the first of `Context.cancellationDetails`' flags set in that order (`timedOut`, `workerShutdown`, `reset`, `paused`, `cancelRequested`, `notFound`), or `unknown` when the abort carries none. A cancelled body can still return or throw something else, which `settled` records. A killed process writes no end line.

**No content.** A line holds ids, kinds, counts and durations: no argument but the keys above, no message text, name, address, tool argument or error text. `outcome` and `failureType` are recorded only when they match `^[a-z][a-z_]{0,63}$`; anything else reads `other`. The filter limits a value's shape, not its content: a result's `kind` and a failure's type are discriminants written in code, and the worker holds no closed list of every activity's, so a snake-case word an activity puts there is written as it is.

| Seen | Means | Check next |
|-|-|-|
| A start line with no end line, then the next attempt's start | The worker died (a crash, an OOM kill, a stop without graceful shutdown), or the attempt timed out and runs on beside its retry | The process's exit and restart; a later end line for the first attempt says it ran on |
| A start line with no end line and no retry | Still running, its event loop blocked, the worker dead with the attempts spent, or the workflow closed | The workflow's status and `turnStateQuery`; the server's pending activity, its attempt and `lastHeartbeatTime` |
| `cancellation: timed_out` | A heartbeat timeout, a start-to-close expiry, the SDK's local timeout, or a lost link to the server | `durationMs` against the activity's timeouts; `maxBeatGapMs` near half `heartbeatTimeout` points to event-loop stalls; the worker's connection errors |
| Two `llmIteration` start lines for one `turnId` and `iteration` at different leases | Another attempt of the iteration; each may have sent, and been billed for, its request | The first attempt's end line; the provider's usage for the turn |
| An end line after the next attempt's start line | The attempt outlived its timeout or cancellation; one that doesn't heartbeat may never learn the server's verdict | Its `durationMs` and `cancellation` |
| `failTurnAndArm` or `interruptTurn` settling `failed` attempt after attempt | A bug in the write, or a persistent database condition: an outage, a lock held on the conversation row, a statement past `statement_timeout` | The scrub interceptor's `activity failed` line for the error; the database's lock waits and running statements |
| `cancellation: cancelled` on `llmIteration`, then `interruptTurn` or `failTurnAndArm` | An interrupt, or an abandon | `interrupt_wake_id` and `failure_kind` on the turn |
| `worker_shutdown` | A deploy or restart stopped the attempt | Whether a retry started on the next process; none if the attempts were spent or the workflow closed |
| `not_found` | The server no longer knows the attempt: its workflow closed or reset, or the attempt was superseded | The workflow's status and history |
| No line for a held turn for minutes | Paused, waiting on a timer or a control, queued in its lane, between activities, or no worker polling | `turnStateQuery` and `laneStateQuery`; the worker's pollers |

## Tests

| Test | Tier | Red against |
|-|-|-|
| Every transition and CHECK of the turn tables and `reply_deliveries`, illegal ones and NULL outcomes through raw SQL | Unit, PGlite | The current schema |
| Admission replay of a terminal turn is `settled` | Unit | Today: `admitted` |
| Defer to a `paused` turn; every exit kind records the settlement wake for deferred rows | Unit | Today: Defer `stale`; `internal` Fail records none |
| `routeWake`: each row, first match winning, and its retry; `queue` never requests; under `interrupt` a scheduled trigger, a trigger no longer `pending`, a held `scheduled` turn and a second wake route as under `queue`, and a retry after the turn exited returns the recorded answer | Unit | — |
| The interrupt's rows: `requestInterrupt` stale on a held `scheduled` turn and on a second request; `findTurnByInterruptWake`; `releaseTurn` refused with a user row; `recordInterruptedFragment` refused with no request, under a smaller lease, at an earlier generation and on a terminal turn; `closeInterruptedTurnRows` over `open`, `awaiting_tools` and a stored fragment; Fail's close over `interrupted`; the settlement scan and the sweep reading `interrupted` as terminal | Unit, PGlite | The current schema and status lists: an interrupted turn's owed wake is never re-driven |
| `interruptTurn`: each arm, a replay of each returning the committed verdict, `terminal`, the rebuild loop, a turn with a user row and no `turn_inputs`, the closing row with a fragment, after tools and with no iteration, and no cooldown write | Unit, PGlite | — |
| `llmIteration` and the interrupt: a cancel with a request stores the streamed ledger and the head, one without stores nothing, one before any request stores no head; a smaller lease writes nothing; a late attempt on an interrupted turn returns `turn_failed`; a fence that meets the request sends no `stream_replay` | Unit, PGlite | — |
| `decide` and `decidePaused` with an interrupt, against abandon, `resume_now`, the timer and the deadline; `supersededByEnd`; abandon's answer for an `interrupted` turn | Unit | — |
| Leases: a smaller lease arriving late can't claim or write; a timeout's cancel writes nothing | Unit | — |
| `prepareTurn`: a prepared turn returns its stored decision with no provider call and no write, a completed one too, and one completed without inputs throws; a re-run after a lost attempt inserts no row twice, makes only the turn context's keyed insert and the inputs' write, skips transcription, loads under the stored summary and keeps the stored voice decision; an attempt that finds another's summary or inputs before its summarization call makes no call and counts nothing more; beside an attempt that prepared or failed the turn, a later refusal marks nothing and returns the stored decision, the frozen voice decision is the stored context's, a stale attempt writes no turn context or summary, counts and recalls nothing more and logs no failure for its stop, returns the stored decision once the turn completed, during its build or between its view and its freeze, a missing speech-to-text returns the prepared turn, and a rejection marked after the view loaded builds it again; a turn settled by the last build returns what the rows hold and one still unsettled throws; compaction logs an unrelated error it catches once the attempt is abandoned, and not its stop; each provider failure kind, from a count, the summarization model's resolution and the count after a summary, no speech-to-text as `auth`, its own failure line carrying only the kind, status and step, and an unrelated throw after a recorded failure surfacing; a `bad_request` on the first count marks the attachments rejected; no stream opened; a turn failed before or during preparation `turn_failed` | Unit, PGlite | — |
| `rebuildTurnView` reproduces `prepareTurn`'s request bytes and head: unchanged, a stored summary, a capped one, a recovered one, a cut with and without the marker, a cut through a summary, a re-run's view, a continued epoch, and the same view after a later turn and summary commit; a missing snapshot or turn context, and a rewrite under a continued epoch, throw | Unit, PGlite | Rows alone, without `viewRewrite` |
| `llmIteration`: re-entry per status; the in-memory loop's request bytes from rows; a smaller lease, a larger one before the request and during the stream, a turn failed before the request and during the stream; a cancellation; each provider failure kind, and a failure after another attempt stored the outcome; the call cap; the notice before the seal; a stream degrade; a stored head that no longer holds under `throw`; another attempt's outcome found by the fence while the stream opens and before a `stream_replay`; a stream key closing; a cancellation during a stream that finishes, before a write's transaction and before its `40001` re-run, and a provider error after it, each throwing only the reason; a throwing push propagating; a closed tool round returning `continue`; through a real `FallbackLlmProvider`, no second candidate once another attempt stores the outcome, and a candidate's own failure classified; a cancellation while the write's callback awaits the store; a dependency's error after a cancellation throwing the reason; no frame pushed after a cancellation; no notice handle, notice or seal after a cancellation at the commit, the handle or the notice; a NUL in streamed text, a tool input's value and a replayed response stored as U+FFFD, a later iteration's head over that response passing under `throw`; a NUL in colliding tool ids, colliding input keys, a tool name and thinking text refused into Class C's `stream_replay`, a refused replay degrading, and a throw from the rule not classified as a provider failure; a notice a handle failed to take sealing, its session short of an append; a cancellation during the stream's preparation sending no request | Unit, PGlite | — |
| The NUL rule over every frame and block kind; the value walk at 100,000 levels; with no `beforeRequest`, the first fallback candidate started at once | Unit | — |
| Control state from rows equals the in-memory loop's over one script | Unit | The in-memory loop |
| `toolCall`: re-entry, `once` reading `unknown`; `memory_retain` retried after a drain between its two attempts stages one row, and a late attempt after the settle stages none; `completeIteration` writing a lost position with no row `not_started`; `toolCall`'s key, signal and turn, a larger lease or a failed turn between its claim and its handler, a cancellation, a late attempt after a larger lease settled; `toolCall`'s cancellation before the settle's transaction and its re-run, a handler error after it, and the handler throw logged by class; `completeIteration`'s cards from the committed rows for calls that started or settled after its first read, Class D from the rows its write reads, a retry after the commit pushing them again, and a cancellation before its re-run, while its close waits on a lock, and between two cards; for both, a dependency's error after a cancellation throwing the reason; `toolCall`'s cancellation while the settle's callback awaits the store; a NUL in a handler's content, rejection and thrown message stored as U+FFFD | Unit | — |
| Freshness map per conversation; `write_file` equal bytes | Unit | Today's process-wide map; `not_read` |
| Coverage and the handle fence | Unit | — |
| Fail records the lapse wake: terminate after the commit, the wake comes | Integration | An emit after the write |
| Fail arms before release | Integration | Fail on a lane of its own |
| Terminate after `persistTurn`: the reconciler delivers once; an owner the server doesn't know is left alone | Integration | — |
| The reconciler re-records an `owed` settlement wake past 15 minutes and marks it `redriven`; a second scan after the relay deleted the first row adds nothing; Consume moves `redriven` to `consumed` and absorbs the copy | Integration | — |
| `sweepTurnRows` keeps an `owed` delivery of an open owner past retention and deletes one of a closed owner | Integration | — |
| `cogmo turn wake`: a null trigger, routed like a window wake; under `interrupt` it records no request, and in a cooldown no notice; no pending row records nothing | Unit | — |
| Fail racing a tool start, an iteration claim, a cancellation fragment, the cap row and the apology: each late write reads `stale`, through `40001` where its snapshot predates Fail | Integration, the real driver, as `keyed-insert.integration.test.ts` | Today's marker-only guard |
| A replayed `resumeTurn` and `interruptTurn` return their committed outcome | Unit | — |
| Pause, resume, the ceiling; `decide`'s precedence with two controls and the timer; a duplicate and a stale generation; a request or an update id outside the contract refused with nothing of it in history; a resume while `pauseTurn` runs resent and taken; `turnControlsQuery` | Integration, short periods | — |
| `/repair` on a paused turn records one `turn/resume.requested` per generation from the turn's row, and its activity resumes the turn; a stale generation is rejected; a send no worker answers ends `unreachable` at its deadline | Integration | Today: `/repair` clears only the cooldown |
| The pause notice per `user` window wake, and no lane signal for it | Integration | — |
| Interrupt at each phase: at admission and while paused before the user row, released; after `prepareTurn`; mid-stream, the fragment kept under `WAIT_CANCELLATION_COMPLETED`; during a tool group, the group finishing and later groups `not_started`; during `closing`, taken at the next iteration; during a degrade or `finishing`, completed and the deferred rows answered by the settlement wake; while paused, `resume_now` answered `superseded { by: "interrupt" }`; abandon with interrupt, `operator`; a request across continue-as-new; a stray signal cancelling nothing | Integration | — |
| The request and the signal reach a running turn; a signal to a closed id succeeds; the reconciler re-drives an interrupted turn's owed wake; a released turn's settlement wake admits its own and deferred rows | Integration | — |
| Worker death mid-stream and mid-tool | Integration | — |
| The lane report: died held, never admitted, `terminated` | Integration | — |
| No content in history across a turn with tools, a pause, an interrupt and a failure | Integration | — |
| Fail's outcomes are values: a terminal turn `settled`, a superseded key `superseded`, a missing conversation `conversation_not_found`, none thrown; `interruptTurn`'s `terminal` likewise | Unit | — |
| The exit's writes through a database outage: both retry past five attempts and commit once Postgres returns; `failTurnAndArm` arms the cooldown for an arming kind, and each `interruptTurn` arm (`interrupted`, `released`) leaves it unchanged and records its settlement | Integration, the real driver | Five attempts, then the lane report |
| An exit write blocked on the conversation row's lock: each attempt ends at `lock_timeout` and retries, and the write commits once the holder ends; a timed-out attempt running beside its retry commits once, the other reading its outcome back | Integration, the real driver | — |
| `finishStream(failed)` out of attempts before Fail, and `finishStream(stopped)` before `interruptTurn`: logged, and the write commits; a workflow cancellation there follows the native-cancel rule | Integration | — |
| **Heartbeat gap** (`agent/handle-message/heartbeat-gap.integration.test.ts`), three turns in three conversations on the file's worker, one per workload. The first's `prepareTurn` normalises an arrival of images of `MAX_INBOUND_FILE_BYTES`, up to `LARGEST_ATTACHMENT_BUDGET_BYTES`, through `normalizeImage` (sharp), and a text-like document of that size. The second's `llmIteration` at iteration 20, over earlier iterations of 64 tool results each, renders attachments of that size through `readBase64` (the synchronous base64 of each), streaming from llmock. The third's `toolCall` runs a wasm-tier skill through `runner.invoke` that calls `ctx` a fixed number of times and returns every answer; the parent side of `skills/worker-wasm/host.ts` parses its IPC frames and answers the calls on the same loop. The second turn's earlier iterations run live, and its last request waits for the other two attempts to start, so the three overlap, each through several timer firings. The cassette is synthetic: `count_tokens` is answered in the test, and attachments' base64 is stripped before a request reaches llmock. The test reads every attempt's `maxBeatGapMs`, fails on an attempt with no sample, prints the largest, and asserts the heartbeat rule | Integration | A timeout under the rule |
| `logActivityAttempts`: the start line's fields; the end line for each `settled` and each `cancellation`, the flags' precedence and `unknown`, over a fake `Context`; the keys only where an activity's arguments carry them, and `lease` for the leased four and `interruptTurn`; content planted in arguments, results and failure types reaching no field; `beats` and `maxBeatGapMs` from `heartbeating`, the last beat to settlement included | Unit | — |
| Attempt lines on the dev server: a heartbeating attempt the server times out has a retry that starts at the larger lease, and reports `cancellation: timed_out` when its details carry `timedOut`; an abandon's `llmIteration` reports `cancelled`; a worker shut down mid-attempt reports `worker_shutdown` | Integration | — |
| Replay histories: a plain turn, tools, a pause, an interrupt, a failure, routing | Unit, `replay.test.ts` | — |

## Build order

Each step lands on `next-major` with its tests, typechecks alone and leaves no dead export. Steps are train commits: tests only, never deployed, and a build between two of them hands nothing over ([orchestration-temporal.md → On the train](orchestration-temporal.md#on-the-train)), so no step has a drain. No release has shipped these workflows, so a step that changes one's commands re-records its replay history instead of patching ([temporal.md → Versioning](../.agents/rules/temporal.md#versioning)).

Steps 1 to 8 are built.

1. **Tool signal and keys.** `ToolCallContext.signal` and `turnId`, the handlers that honour the signal, the freshness map per conversation, `write_file` equal bytes, `start_pipeline` without a random key. On the Inngest path.
2. **Reply deliveries.** `reply_deliveries`; the Inngest `handle-message` writes the rows and delivers them in its steps.
3. **Turn schema.** The child tables, `turns.pauses` and the failure kinds the move writes, with their exhaustive arms; the store methods `@public` for step 5.
4. **Turn use cases** over rows, the loop split into pure functions, `heartbeating`'s interval and its per-attempt beat record; `@public` for step 5. `logActivityAttempts` on the worker, for every activity it runs.
5. **The move.** `route-wake` and `turn/wake`; `cogmo turn wake`; `turnWorkflow`, with the exit's writes non-cancellable and retried without limit; `turnAttemptKeys`; the heartbeat-gap test, which `TURN_HEARTBEAT_TIMEOUT` follows, the constant's comment stating the heartbeat rule; the lane reports and the reconciler; the owed events; admission replay by status; the settlement wake on every exit; `ToolSpec.retry` beside `durable`, `memory_retain` as `in_settle` with its `Service` scoped to the settle transaction, with a retry-class rule in temporal.md and reviewer item 4f; replay histories; `pipeline-run.integration.test.ts`'s assertion that a chat turn waits for a stage on the conversation key (`chatStart > draftEnd`, and its `inbound/ready` capture) is suspended, since the Temporal lane can't see an Inngest reservation. A pausing kind fails the turn with its kind until step 7. Deleted in the same PR: the Inngest `handle-message`, `reconcile-on-failure.ts`, `recover-conversation`, `conversation/errored`.
6. **Retention.** `turn-retention` over the rows. The generated objects' per-position keys and their sweep are a change of their own: `generate_image` and `send_document` write `generated/<uuid>` until it lands.
7. **Pauses**, landing as pauses, then controls.
   - **Pauses:** `paused` and the pause reasons with their arms, the widened Defer and Fail guards and the reconciler's held scan, `pauseTurn` and `resumeTurn`, `pausable`, the timer, the ceiling, `MAX_PAUSES` and continue-as-new at a resume, the pause notice and routing's `notify_paused`, and [liveness.md → Open turns](liveness.md#open-turns-confirmed)'s paused row.
   - **Controls:** `operator` with its arms and `DirectStatus.failureKind`, `turnControl`, `cogmo turn resume` and `abandon`, and `/repair`'s `turn/resume.requested` with `resume-paused-turn`.
8. **Interrupt.** `interrupted` on turns and iterations, `released`, `turns.interrupt_wake_id` with `uq_turns_interrupt_wake` and its CHECKs, with their arms; one `TERMINAL` map for the sweep and the settlement scan; the `interrupt_notice` tag; `turnControl`'s `interrupting` phase and `superseded { by: "interrupt" }`; `routeWake`'s request arm and the signal; `turnInterrupt`, its watcher on `llmIteration` and `decide` before each tool group; the fragment write; `interruptTurn` (non-cancellable, retried without limit) with `finishStream(stopped)`; boot accepts `TURN_BUSY_POLICY=interrupt`. Re-records `turn-tools` and adds the `turn-interrupted`, `turn-released` and `route-wake-interrupt` histories.

Between this series and the next, the train runs the turn on Temporal and the stage on Inngest, as [orchestration-temporal.md → Migration plan](orchestration-temporal.md#migration-plan-proposed) records for slice 6: the Inngest stage loop still picks the tools it runs in steps by `durable`, and an integration suite that runs a stage beside a turn in one conversation can't rely on their order.

### The stage series `[proposed]`

After the chat turn's series, from the [stage section](#pipeline-stage-runner-proposed):

1. **Pipeline ids.** `stage_index` and `origin_turn_id`; the stage, gate-pending and gate-resolved contracts, the waiter and the resolver, all producers and consumers together; the tap edge's two token forms and the claim-clearing migration; their histories re-recorded; `cogmo pipeline resume`. The Inngest stage runner reads the new stage event and waits on `response/ready` for the conversation of `origin_turn_id`.
2. **Stage deliveries.** The Inngest stage runner writes `reply_deliveries` rows and delivers them in its steps.
3. **The stage move.** `pipelineStageWorkflow` on `conversationTurnLane` with `stage_checkpoint` and its iteration and tool-result rows; its lane report; the stage re-arm; replay histories. `ToolSpec.durable` is deleted, with inngest.md's `ToolSpec.durable` policy; `pipeline-run.integration.test.ts`'s chat-waits-for-stage assertion is restored on the shared lane. Deleted in the same PR: the Inngest `pipeline-stage-runner`.

## Rejected

- **`memory_retain` as `once`:** a crash between the insert and the settle stages a duplicate memory.
- **A key on the `pending_memories` row:** the Observer's drain deletes the row after retaining it, so the key dedups only until the next drain, and a later retry is retained again under another Hindsight document id.
- **A 1-hour pause ceiling, then Fail:** the lapse wake's retry starts the turn from scratch, losing its progress through any longer outage.
- **An abandoned turn's own rows retried at once in its settlement wake:** an operator abandons a turn because retrying it isn't working. `cancelled` and `terminated` follow `operator`.
- **`/repair` leaving a paused turn alone:** it is the user's retry-now.
- **Interrupt authority by the window's membership:** it needs a record of what each window saw, to interrupt for a `user` row in a window a scheduled row closed; that reply waits as under `queue` instead.
- **At-most-once delivery** (the row `sending` before the send, a retry marking it `failed`): it loses a reply silently where at-least-once repeats it visibly.
- **The stage runner in slice 6's series:** its design would hold the chat turn's.
- **A stage turn as one activity with no stored rows:** a retry re-bills every iteration and repeats `once` effects that Inngest memoizes today.
- **Stage tool rows keyed by the call's digest alone:** every iteration re-bills, and a `once` call displaced from its position leaves its effect unreported.
- **The stage as a `turns` row** (`batch_source = 'pipeline'`): the same windows as stored iterations, and it touches admission, routing and the Observer.
