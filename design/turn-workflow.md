# The Turn on Temporal `[proposed]`

Slice 6 of [orchestration-temporal.md](orchestration-temporal.md#migration-plan-proposed): `handle-message` and `pipeline-stage-runner` as Temporal workflows. Batching, admission, the cooldown and the busy policy are [turn-batching.md](turn-batching.md)'s; the loop's repairs and degrades are [agent-resilience.md](agent-resilience.md)'s; the byte-stable prefix is [prompt-caching.md](prompt-caching.md)'s. This doc says how the turn runs on Temporal and what it stores. Paths are under `apps/server/src/`.

**History holds ids, kinds, counts and statuses only.** No message text, model output, tool argument or result, memory content, path from user content or error text reaches a workflow argument, an activity argument or result, a signal, an update, a query result, an emitted event or a failure detail. Content lives in Postgres and object storage and is loaded by id. Failures pass through `scrubActivityFailures` ([orchestration-temporal.md → Errors](orchestration-temporal.md#errors)).

## Temporal behaviour relied on

| Claim | Source |
|-|-|
| An activity learns of cancellation only by heartbeating; the SDK throttles heartbeats to 80% of `heartbeatTimeout`; `cancellationSignal` is an `AbortSignal` | [activity.Context](https://typescript.temporal.io/api/classes/activity.Context), [Detecting activity failures](https://docs.temporal.io/encyclopedia/detecting-activity-failures) |
| A timed-out attempt keeps running on its worker until it sees cancellation, and its retry can run beside it | [Detecting activity failures](https://docs.temporal.io/encyclopedia/detecting-activity-failures) |
| Without a heartbeat timeout a dead worker shows only at `startToCloseTimeout`; set the heartbeat timeout 2–3× the interval | [Long-running activity](https://docs.temporal.io/design-patterns/long-running-activity) |
| `TRY_CANCEL` is the default activity cancellation type; `WAIT_CANCELLATION_COMPLETED` holds the call until the activity acknowledges | [Cancellation](https://docs.temporal.io/develop/typescript/cancellation) |
| Retry defaults: 1 s initial, coefficient 2, max 100× initial, unlimited attempts | [Retry policies](https://docs.temporal.io/encyclopedia/retry-policies) |
| A local activity is at-least-once and reruns if the workflow task fails before its marker; it can't heartbeat; it should finish in seconds; signals wait for it | [Local activities](https://docs.temporal.io/local-activity) |
| Payloads: 2 MB error, 512 KB warning; 4 MB per gRPC message and per history transaction | [Self-hosted defaults](https://docs.temporal.io/self-hosted-guide/defaults), [Blob size limit](https://docs.temporal.io/troubleshooting/blob-size-limit-error) |
| History: warning at 10,240 events or 10 MB, termination at 51,200 or 50 MB; `continueAsNewSuggested`, `historyLength`, `historySize` | [Self-hosted defaults](https://docs.temporal.io/self-hosted-guide/defaults), [WorkflowInfo](https://typescript.temporal.io/api/interfaces/workflow.WorkflowInfo) |
| Wait for handlers before continue-as-new; never continue as new in a handler | [Continue-as-new](https://docs.temporal.io/develop/typescript/continue-as-new) |
| A child that continues as new is one execution to its parent | [Child workflows](https://docs.temporal.io/child-workflows) |
| Query handlers don't mutate; update validators are synchronous and reject by throwing; 10 in-flight and 2,000 total updates per run; 2,000 pending activities per run, 500 recommended | [Message passing](https://docs.temporal.io/develop/typescript/message-passing), [Self-hosted defaults](https://docs.temporal.io/self-hosted-guide/defaults) |
| `patched()` and `deprecatePatch()`; `runReplayHistory` and `runReplayHistories` | [Versioning](https://docs.temporal.io/develop/typescript/versioning), [Testing](https://docs.temporal.io/develop/typescript/testing-suite) |
| Activities may run more than once and should be idempotent | [Activity definition](https://docs.temporal.io/activity-definition) |

## Units

| Unit | Durable id | Storage |
|-|-|-|
| A turn | `turns.execution_key`, the turn workflow's id: the lane job id, `handle-message:<inbound/ready event id>`, hashed as the dispatcher hashes it ([Surface](orchestration-temporal.md#surface)) | `turns`, one row |
| A turn's frozen inputs | `turn_id` | `turn_inputs`, one row |
| An iteration | `(turn_id, iteration)`: the workflow's loop counter, replayed from history and carried across continue-as-new | `turn_iterations` |
| A tool call | `(turn_id, iteration, position)`: the call's index among the iteration's `tool_use` blocks | `turn_tool_results` |
| An interrupt request | The requesting wake's `inbound/ready` event id | `turns.interrupt_wake_id` |
| A delivery of the reply to a session | `(reply_message_id, session_id)` | The `deliverToSession` activity's completion in the turn's history |

A turn of rows a failed turn released is a new turn, with its own rows and user row ([turn-batching.md → What reads the turn](turn-batching.md#what-reads-the-turn)).

## Storage

All in `agent/store/` (`schema/turns.ts`). Every table has `id` (UUIDv7) and `created_at`.

### `turns`: what slice 6 adds

```sql
turn_status            += 'paused', 'interrupted'
turn_failure_kind      += 'bad_request', 'auth', 'billing', 'provider_unavailable', 'timed_out',
                          'cancelled', 'terminated', 'released', 'operator'
turn_pause_reason AS ENUM ('auth', 'billing', 'provider_unavailable', 'timed_out');

turns.pause_reason      turn_pause_reason   -- set exactly in paused (CHECK)
turns.interrupt_wake_id TEXT                -- the wake that asked the turn to stop; set once; never cleared
UNIQUE INDEX uq_turns_interrupt_wake (interrupt_wake_id) WHERE interrupt_wake_id IS NOT NULL
UNIQUE INDEX uq_turns_open (conversation_id) WHERE status IN ('open', 'paused')     -- widened
CHECK (interrupt_wake_id IS NULL OR batch_source = 'user')
CHECK ((status IN ('completed', 'interrupted')) = (reply_message_id IS NOT NULL))  -- chk_turns_reply widened
CHECK (status NOT IN ('completed', 'interrupted') OR user_message_id IS NOT NULL)  -- chk_turns_user_message widened
CHECK (failure_kind IS DISTINCT FROM 'released' OR user_message_id IS NULL)
CHECK ((settlement_wake <> 'none') =
       ((status IN ('completed', 'interrupted') OR (status IN ('failed') AND failure_kind = 'released'))
          AND cardinality(deferred_ids) > 0
        OR (status IN ('failed') AND failure_kind = 'abandoned')))              -- chk_turns_settlement_wake widened
```

`execution_key` keeps its name and holds the workflow id. `created_at` is the claim's time and the pause clock's origin. The new enum values are added in one migration and the widened CHECKs in the next ([architecture-rules.md](../.agents/rules/architecture-rules.md): an `ADD VALUE` used in the same transaction fails), generated in two `pnpm db:generate` passes.

| Failure kind | Arms the cooldown | Settlement wake | Written by |
|-|-|-|-|
| `internal`, `bad_request` | Yes | None | The workflow's Fail; the lane's report |
| `auth`, `billing`, `provider_unavailable`, `timed_out` | Yes | None | The workflow at the pause ceiling |
| `abandoned` | No | Own and deferred rows | The [reconciler](#the-lane-report-and-the-reconciler) |
| `cancelled`, `terminated` | No | None: rows wait for the next arrival | The lane's report |
| `released` | No | Deferred rows, if any | The [interrupt](#busy-policy-and-interrupt) before the user row |
| `operator` | No | None | An operator's [abandon](#operator-controls) |
| `rows_deleted` | No | None | Admission replay, unchanged |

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
| `status` | `turn_iteration_status` NOT NULL: `open`, `awaiting_tools`, `completed`, `degraded`, `interrupted`, `failed` | |
| `outcome` | JSONB, `TurnIterationOutcomeSchema` | Variant `drained` in `awaiting_tools` and `completed`: content blocks (tool inputs canonical), stop reason, model, usage, `repaired`, the `emitted` ledger, the request head, reported transformations, the post-stream verdict (`tools`, `final`, `truncated`, `continue`) and the synthetic messages a repair added. Variant `partial` in `degraded` and `interrupted`: the `emitted` ledger and the head, if a request was sent. NULL in `open`; in `failed`, whatever it held (CHECK per status) |
| `degrade_reason` | `turn_degrade_reason` (`empty_end_turn`, `stream_truncation`, `refusal`, `context_overflow`, `max_tokens`, `stuck_loop`, `stuck_loop_cumulative`, `iteration_cap`) | Set exactly in `degraded` (CHECK) |
| `apology` | text | Set only in `degraded`, once, by `degradedReply` (`WHERE apology IS NULL`) |

Immutable but for its transitions and the one `apology` write. INDEX on `turn_id` is the unique key's prefix.

### `turn_tool_results`

| Column | Type | |
|-|-|-|
| `turn_id`, `iteration` | FK `(turn_id, iteration)` → `turn_iterations`, NOT NULL | |
| `position` | integer NOT NULL, `CHECK (position >= 0)` | UNIQUE `(turn_id, iteration, position)` |
| `tool_use_id`, `tool_name` | text NOT NULL | From the stored content, for pairing and Class D |
| `status` | `turn_tool_result_status` NOT NULL: `started`, `settled`, `synthetic` | |
| `outcome` | JSONB, `TurnToolOutcomeSchema`: `{ kind: "ok", content } \| { kind: "rejected", message } \| { kind: "error", message }` for `settled`; `{ content }` for `synthetic` | NULL exactly in `started` (CHECK) |
| `synthetic_reason` | `turn_tool_synthetic_reason`: `volume_nudge`, `cut_off`, `unknown_tool`, `not_started` | Set exactly in `synthetic` (CHECK) |

The `started` row is the durable tool-start marker: written before the handler runs, so a call whose effect may have committed is never recorded as not started. `synthetic` rows are calls no handler ran.

**Retention.** A Schedule sweeper deletes the three child tables' rows of every terminal turn older than the namespace's retention, and of a turn the [reconciler](#the-lane-report-and-the-reconciler) failed. `turns` rows are kept: once a batch's rows are released, the row is the only record of its membership.

## States

### Turn

```mermaid
stateDiagram-v2
  [*] --> open: admit
  open --> paused: a pausing kind
  paused --> open: resume (timer or operator)
  open --> completed: reply persisted
  open --> interrupted: interrupt after the user row
  paused --> interrupted: interrupt after the user row
  open --> failed: terminal kind, ceiling, released, reported, abandoned, operator
  paused --> failed: ceiling, released, reported, abandoned, operator
```

| From | To | By | Guard | Writes, one transaction behind the conversation write |
|-|-|-|-|-|
| — | `open` | `admitTurn` | [Admission](turn-batching.md#admission), keyed on `execution_key` | As turn-batching's Admit |
| `open` | `paused` | `pauseTurn` | `WHERE id AND status = 'open'` | `pause_reason` |
| `paused` | `open` | `resumeTurn` | `WHERE id AND status = 'paused'` | `pause_reason = NULL` |
| `open` | `completed` | `persistTurn` | turn-batching's Complete | As Complete; the cooldown cleared only where its `lastErroredAt` is `probed_cooldown_epoch` |
| `open`, `paused` | `interrupted` | `interruptTurn` | `WHERE id AND status IN ('open','paused') AND interrupt_wake_id IS NOT NULL AND user_message_id IS NOT NULL` | The kept transcript's rows; `reply_message_id`; rows `answered`; settlement wake as Complete. No cooldown read or write |
| `open`, `paused` | `failed` | `failTurn` (`turn/fail-turn.ts`, generalised over the kind) | `WHERE execution_key AND status IN ('open','paused')` | `failure_kind`; `pause_reason = NULL`; the rows back to `pending`; `open` and `awaiting_tools` iterations to `failed`; per the kind table, the keyed cooldown write or the settlement wake |

Illegal: every other transition, and any write to a terminal turn but Consume. `released` is a `failed` written by `interruptTurn` when `user_message_id` is NULL.

### Iteration

```mermaid
stateDiagram-v2
  [*] --> open: llmIteration starts
  open --> awaiting_tools: outcome, calls owed
  open --> completed: outcome, none owed
  open --> degraded: degrade verdict
  open --> interrupted: cancelled by an interrupt
  awaiting_tools --> completed: every position has a row
  awaiting_tools --> degraded: stuck loop
  open --> failed: the turn failed
  awaiting_tools --> failed: the turn failed
```

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `open` | `llmIteration(n)` | Keyed insert on `(turn_id, n)`; the turn `open`; iteration `n-1` `completed` | Row |
| `open` | `awaiting_tools` / `completed` | `llmIteration(n)` | `WHERE status = 'open'` | `outcome`; for `awaiting_tools`, the `synthetic` rows of intercepted positions (`volume_nudge`, `cut_off`, `unknown_tool`) |
| `open` | `degraded` | `llmIteration(n)` | `WHERE status = 'open'` | `degrade_reason`, `outcome` (`partial`) |
| — | `degraded` | `degradedReply` at the iteration cap | Keyed insert on `(turn_id, n+1)`, `n` the cap | `degrade_reason = 'iteration_cap'` |
| `open` | `interrupted` | `llmIteration(n)`, on cancellation with the turn's `interrupt_wake_id` set | `WHERE status = 'open'` | `outcome` (`partial`): what streamed |
| `awaiting_tools` | `completed` | `completeIteration(n)` | `WHERE status = 'awaiting_tools'` | For each position the workflow reports lost, `started` → `settled` (`error`, "the tool's run was lost"); then every position has a non-`started` row |
| `awaiting_tools` | `degraded` | `completeIteration(n)` | Class D trips | `degrade_reason` (`stuck_loop`, `stuck_loop_cumulative`) |
| `degraded` | `degraded` | `degradedReply` | `WHERE apology IS NULL` | `apology` |
| `open`, `awaiting_tools` | `failed` | The turn's Fail | In Fail's transaction | — |

`interruptTurn` also moves an `awaiting_tools` iteration whose started calls have all settled to `completed`, writing `synthetic` `not_started` rows for the positions with none.

### Tool call

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `started` | `toolCall` | Keyed insert on the position; the iteration `awaiting_tools` | Row |
| — | `synthetic` | `llmIteration`, `interruptTurn` | Keyed insert | `outcome`, `synthetic_reason` |
| `started` | `settled` | `toolCall` after the handler; `completeIteration` for a lost call | `WHERE status = 'started'` | `outcome` |

Each transition is a `tx`-first store method returning `transitioned`, `stale` with the status found, or `not_found`, one use-case file per activity ([state-machines.md](../.agents/rules/state-machines.md)).

## The workflow

`turnWorkflow` in `agent/handle-message.workflow.ts`, declared:

```ts
defineFunction({
  id: "handle-message",
  trigger: "inbound/ready",
  workflowType: "turnWorkflow",
  concurrency: conversationTurnLane, // { scope: "conversation-turn", key: conversationId, limit: 1 }
});
```

**Input:** the `inbound/ready` event, and after a continue-as-new `carried: { turnId, nextIteration, deadline, pauses, admittedFirstInboundId }`: ids and counters only.

**Phases**, readable through `turnStateQuery`:

```ts
type TurnPhase =
  | { kind: "admitting" }
  | { kind: "preparing"; turnId: string }
  | { kind: "model"; turnId: string; iteration: number }
  | { kind: "tools"; turnId: string; iteration: number; running: number; settled: number }
  | { kind: "paused"; turnId: string; iteration: number; reason: PauseReason; resumeAt: number; pauses: number }
  | { kind: "interrupting"; turnId: string }
  | { kind: "finishing"; turnId: string; step: "stream" | "persist" | "deliver" | "announce" }
  | { kind: "failing"; turnId: string | null; failureKind: TurnFailureKind }
  | { kind: "done"; outcome: "skipped" | "completed" | "interrupted" | "failed" };
```

**Messages.** Signal `turnInterrupt` (no payload): sets a flag the main loop reads. Update `turnControl` with `{ action: "resume_now" | "abandon" }`: its validator rejects `resume_now` outside `paused` and anything in `finishing` or `done`; the handler sets the request and waits for the phase to leave its current kind, so the CLI reads the result. Both handlers are synchronous in what they change ([temporal.md → State and messages](../.agents/rules/temporal.md#state-and-messages)).

**Shape:**

```
admitted = carried ?? admitTurn(event)
  none | deferred          → done (skipped)
  cooldown, notify          → notifyInCooldown; done (skipped)
deadline = carried?.deadline ?? admitted.createdAt + PAUSE_CEILING
pausable(prepareTurn)
for n in nextIteration..MAX_ITERATIONS:          // 20
  maybeContinueAsNew(n)                         // iteration boundary only
  if interruptFlag and confirmed → interrupt
  verdict = pausable(cancellable(llmIteration(n)))
    turn_failed            → done (failed)
    interrupted            → interrupt
    tools(calls)           → runCalls(calls); c = completeIteration(n, lost)
                             c.continue → next n; c.degrade → degradedReply; break
    continue               → next n
    final | truncated      → break
    degrade                → degradedReply; break
cap reached                → degradedReply(iteration_cap)
finishStream → persistTurn → emit(cooldown cleared, degraded) → resolveReplyTargets
→ deliverToSession × targets not streamed → deliverVoice → announceReply → done (completed)
```

- `pausable(f)` runs `f`; a pausing kind out of attempts runs [the pause](#pauses); a terminal kind runs [Fail](#failure-exit-and-cooldown-ordering).
- `runCalls` walks the call plan in order, running consecutive `parallelSafe` calls as one `Promise.allSettled` of `toolCall`s, at most 50 at a time; an activity out of attempts reports its position as lost.
- `confirmed` is the local activity `loadTurnFlags`: the signal only shortens the wait, Postgres decides.

**Continue-as-new.** At an iteration boundary, nothing running, handlers finished, when `continueAsNewSuggested` or `historyLength` passes 8,000. The carried input is under 1 KB. The workflow id, and so `execution_key`, survives it, and the lane sees one execution.

**History bound.** An activity costs three events and a workflow task three. A turn of 20 iterations with `k` calls each costs about `20 × (k + 2) × 4 + 50` events: 4,000 at `k = 48`. Pauses add at most 30 timers and resumes. A larger turn continues as new at the boundary. Payloads: the call plan is a position, a flag and a kind per call, so a thousand calls fit under 40 KB; every other argument and result is a handful of ids.

**No workflow timeout** ([Detecting workflow failures](https://docs.temporal.io/encyclopedia/detecting-workflow-failures) advises against them); the pause ceiling and activity timeouts bound the run.

## Activities

Each is a use-case file under `agent/handle-message/` registered through `createTurnActivities(deps)` and `resultActivity`. *Local* activities are reads under a second that change nothing, so a rerun before their marker is recorded is harmless and their lack of heartbeats costs nothing ([Local activities](https://docs.temporal.io/local-activity)); everything that writes, streams or calls a provider is a regular activity.

| Activity | Args → result | Kind, timeouts | Attempts | Idempotent on | Error dispositions |
|-|-|-|-|-|-|
| `admitTurn` | conversation, execution key, wake → `admitted { turnId, createdAt }` \| `none` \| `deferred` \| `cooldown { notify }` | Regular, 30 s | 5 | `execution_key` (Admission's replay) | `conversation_not_found`: outcome, ends `skipped` |
| `notifyInCooldown` | conversation → — | Regular, 30 s | 3 | None; best-effort, swallows send failures | — |
| `prepareTurn` | turn → `{ voice: boolean }` | Regular, heartbeat 30 s, start-to-close 10 min | 3 | The user row (`user_message_id`), the summary, snapshot and turn-context rows, `turn_inputs` | `provider_unavailable`, `timed_out`: retryable then pausing; `auth`, `billing`: non-retryable, pausing; `bad_request`: non-retryable, terminal |
| `llmIteration` | turn, n → verdict: `tools { calls }` \| `continue` \| `final` \| `truncated` \| `degrade` \| `interrupted` \| `turn_failed` | Regular, heartbeat 30 s, start-to-close 15 min | 3 | `(turn_id, n)`: a stored outcome returns without a provider call | As `prepareTurn` |
| `toolCall` | turn, n, position → `ok` \| `rejected` \| `error` | Regular, heartbeat 30 s, start-to-close 15 min | 2 | The position's row; the tool's own key ([Tools](#tools-under-activities)) | Handler failures are results; a throw out of the activity is a bug |
| `completeIteration` | turn, n, lost positions → `continue` \| `degrade { reason }` | Regular, 1 min | 5 | The guarded transition | — |
| `degradedReply` | turn, reason → — | Regular, heartbeat 30 s, 5 min | 3 | `apology` set once; synthesis skipped when set | Synthesis falls back to fixed text inside |
| `finishStream` | turn → `{ streamedSessionIds }` | Regular, 2 min | 3 | Read-and-close of the in-process handle | — |
| `persistTurn` | turn → `persisted { replyMessageId, clearedCooldownEpoch }` \| `turn_failed` | Regular, 30 s | 5 | Complete's replay | — |
| `resolveReplyTargets` | turn → session ids | **Local**, 5 s | 3 | Read | — |
| `deliverToSession` | turn, session → `delivered` \| `skipped` | Regular, 2 min | 5 | The completion in history; residual in [Failure modes](#failure-modes) | Transport 5xx/429 retryable; a refusal returns `skipped` |
| `deliverVoice` | turn → `delivered` \| `skipped` | Regular, 2 min | 3 | Its completion | As today's `voice-delivery` |
| `announceReply` | turn → `announced` \| `unannounced` | Regular, 30 s | 5 | Event id `response-ready-<replyMessageId>` | Never fails the turn |
| `loadTurnFlags` | turn → `{ status, interruptRequested }` | **Local**, 5 s | 3 | Read | — |
| `pauseTurn` | turn, reason, first → — | Regular, 30 s | 5 | Guarded transition; the notice only when `first` | — |
| `resumeTurn` | turn → — | Regular, 30 s | 5 | Guarded transition | — |
| `failTurnAndArm` | conversation, execution key, kind, write key → `armed {…}` \| `settled` \| `superseded` | Regular, 30 s | 5 | The keyed cooldown write ([turn-batching.md → The lapse wake](turn-batching.md#after-a-failure)) | `conversation_not_found`: outcome |
| `notifyTurnFailure` | turn or execution key, refusal `{ status, iteration }` → — | Regular, 30 s | 3 | Best-effort; marks refused attachments | — |
| `interruptTurn` | turn → `interrupted` \| `released` | Regular, 2 min | 5 | Guarded transitions; keyed closing rows | — |
| `emit` | events → — | The flow layer's | Unlimited | Event ids | Contract errors non-retryable |

"Heartbeat 30 s" is the `heartbeatTimeout`; such an activity runs its work inside `heartbeating` (`src/temporal/heartbeat.ts`), which heartbeats on a timer, and passes its `cancellationSignal` to the provider, the handler or the transport. Every activity rebuilds what it needs from rows: the provider through `resolveProvider`, the scoped `Service`, the frozen tool table, the transcript under the pins, the delivery handle by stream key. Attempts follow `retries: 2` on today's function; `llmIteration`'s three are today's three.

**`llmIteration(n)`.** First statement: the turn's status and `interrupt_wake_id`; `failed` returns `turn_failed`, a set request returns `interrupted` before any provider call. It then loads the turn view under the pins, iterations `1..n-1` and their tool results, replays the loop's control state from them (repair budgets, volume-cluster counts, the `streamed` ledger, the head chain), checks the rebuilt prefix against the stored heads ([prompt-caching.md → Head check](prompt-caching.md#head-check-confirmed)), streams the request and classifies it as `runLlmIteration` and `classifyPostStream` do (`agent/loop.ts`), and stores the outcome. A truncated reply's notice is pushed inside the same activity. The loop code splits along these lines into pure functions over rows; `runStreamingAgentLoop` stays for callers without rows.

**`completeIteration(n)`** settles lost calls, pushes the iteration's `tool_result` cards, and runs Class D over the stored calls and results.

### Pauses

A pausing kind out of attempts (`auth`, `billing` at once; `provider_unavailable`, `timed_out` after three) runs `pauseTurn`, then sleeps one minute doubling to one hour, clamped to `deadline`. The sleep races the `turnControl` update and `turnInterrupt`. Then:

| Wake | Does |
|-|-|
| Timer, before `deadline` | `resumeTurn`, then the paused activity again |
| `resume_now` | The same, now; `deadline` unchanged |
| `deadline` reached | `failTurnAndArm` with the pause reason |
| `abandon` | `failTurnAndArm` with `operator` |
| An interrupt, confirmed | `interruptTurn`: a paused turn is at a safe point |

**The pause clock is wall-clock age**: `deadline` is `turns.created_at` plus `PAUSE_CEILING` (24 h), fixed at admission and carried across continue-as-new. It bounds how late a reply can arrive, which is what a person waiting notices; cumulative paused time would not, since the running stretches between pauses add to it. `created_at` is the database's clock and the comparison is the workflow's, so a skew between the two moves the ceiling by the skew.

The first pause sends one notice through `notifyConversation` ("I can't reach the model right now; I'll answer when it's back"). A `pauseTurn` retried after its commit may send it twice.

### What a paused turn blocks

- **The lane.** A paused turn keeps its conversation's lane and its claim: queued wakes and same-conversation stages wait, and `uq_turns_open` covers `paused`. No later turn starts before the paused one settles, so no failure's cooldown can be outrun.
- **The in-cooldown reply moves ahead of the lane.** `inbound-while-busy`, an unlaned function on `inbound/ready` ([Interrupt](#busy-policy-and-interrupt)), reads the conversation's held turn behind the conversation write. For a `window` wake whose trigger row is `user` and a turn `paused`, it sends the pause notice, one per such wake, as the cooldown notice is one per window wake ([turn-batching.md → Admission](turn-batching.md#admission)). Settlement and lapse wakes send none.
- **A newer inbound supersedes a paused turn only under `interrupt`.** Under `queue` it waits and is answered by the next turn. Under `interrupt` the paused turn stops at once.
- **The operator** can resume now or abandon ([Operator controls](#operator-controls)).

### Operator controls

`cogmo turn resume <conversation-id>` and `cogmo turn abandon <conversation-id>` (`cli/turn.ts`) read the conversation's held turn (`open` or `paused`), send `turnControl` to its `execution_key`, and print the update's result: `resumed`, `abandoned`, `not_paused`, or `not_running` when the workflow is closed or unknown (the [reconciler](#the-lane-report-and-the-reconciler)'s case). Abandon cancels running activities (`TRY_CANCEL`), then runs `failTurnAndArm` with `operator`: rows `pending`, no cooldown, no wake, and the failure notice.

## Failure exit and cooldown ordering

On a terminal kind or the ceiling, the workflow runs, in order: `failTurnAndArm(writeKey: "turn-failed:<execution_key>")`; when `armed`, `emit` of `conversation/cooldown/entered` and, at `consecutiveFailures = 1`, `conversation/cooldown/lapse-armed` (ids from the write key, as `recover-conversation.workflow.ts` builds them); `notifyTurnFailure`; then it returns `{ status: "failed", kind }` without throwing, so the lane reports nothing.

- **The cooldown is armed before the lane releases**: all of it runs inside the job the lane holds.
- **A turn clears only the cooldown it probed**: Complete clears `WHERE lastErroredAt = probed_cooldown_epoch` (`agent/turn/complete-turn.ts`), and a pause arms nothing.
- **A workflow that dies before its own Fail** leaves the turn `open` or `paused`. The lane reports `flow/function.failed`; until the report runs, every queued wake Defers to the held turn, so nothing is admitted before the cooldown.
- `conversation/errored` and `recover-conversation` are deleted: their write moves into the turn workflow and the lane report, which run the same `failTurn`.

## Streaming and delivery

**Stream key.** `RoutingContext.runId` becomes `streamKey`, the turn's `execution_key`. Every activity that pushes calls `deliveryRouter.prepare` with it and gets the process's open handle for it, or a new one. Cogmo runs one worker, so every activity runs where the adapters live ([orchestration-temporal.md → Open questions](orchestration-temporal.md#open-questions-and-residuals)).

**Whole streams.** A handle is *whole* when it was opened by `llmIteration(1)` about to call the provider; a handle opened anywhere else (a later iteration, a retry that returned a stored outcome, `degradedReply`, `finishStream`) is a resumed one, which means the process changed mid-turn and the user holds a head in one message and a tail in another. A retried activity in the same process reopens the same handle and re-streams its iteration as edits, as today ([crash-recovery.md → Streaming dedup](crash-recovery.md#streaming-dedup-across-the-same-process)).

**Final delivery** is per session and recoverable by reply id: `finishStream` returns the sessions whose whole stream finished; `resolveReplyTargets` returns the turn's routing targets (`inbound_ids` sessions, receive-all overlay, broadcast for `scheduled`); `deliverToSession` runs for every target not in the first set: batch sessions get the text and the turn's generated media, streaming sessions whose stream failed or broke get the text through their adapter's batch `deliver`. It loads the reply from `turns.reply_message_id` and the turn's rows. Each session's delivery completes once in history, so a crash re-runs only the session in flight.

**What a retry re-sends.** A completed activity never runs again. A retried `llmIteration` before its outcome commits re-streams its iteration; after, it returns the stored outcome and pushes nothing. A retried `completeIteration` or `degradedReply` may push its cards or apology twice. A retried `deliverToSession` may send its session the reply twice.

## Tools under activities

Every call is an activity: `ToolSpec.durable` is retired, and with it the bare-body re-execution it guarded. `toolCall` reads its row first: `settled` or `synthetic` returns it; none inserts `started`; `started` (an attempt died mid-handler) runs the handler again with the same key. It builds the turn's `Service`, binds the live handler to the frozen table, runs it with `ToolCallContext { idempotencyKey, signal }`, and writes `settled`.

**The idempotency key** stays `<first inbound id>:i<n>:p<position>:<digest>` (`agent/loop.ts` `toolCallKey`), so a turn re-admitting a failed turn's rows dedups a call that lands at the same coordinates with the same arguments ([turn-batching.md → Failure modes](turn-batching.md#failure-modes)).

**Cancellation.** `ToolCallContext` gains `signal: AbortSignal`, the activity's `cancellationSignal`, delivered by the heartbeat. It fires on an operator abandon; an interrupt does not cancel a running call. A handler that ignores it runs on beside its retry when the server times the attempt out, so each irreversible effect carries a key:

| Tool | Effect | Honours `signal` | Downstream key |
|-|-|-|-|
| `delegate_coding` | Task, sandbox, PR | Yes, before admission | `coding_tasks.idempotency_key` (exists) |
| `schedule_task` | Recurring fire | Yes, before the insert | `scheduled_tasks.idempotency_key` (exists) |
| `start_pipeline` | Run, conversation | Yes, before the insert | `pipeline_runs.idempotency_key`; the `randomUUID()` fallback goes (a key always exists) |
| Skill tools | Arbitrary | Passed to `runner.invoke` | `skill_runs` recovery point (exists) |
| `register_skill` | Deploy | Passed to `runner.register` | `no_op` on an unchanged tip (exists) |
| `generate_image` | Billed generation, upload | Passed to the provider call | **New:** the object path `generated/<sha256(key)>`; a call whose object exists returns it without generating |
| `send_document` | Upload | Passed to the upload | **New:** the same deterministic path, so a retry overwrites one object |
| `write_file` | Object write | Passed to S3 | Idempotent; **new:** a write whose current bytes equal its content succeeds without the freshness gate |
| `edit_file` | Object edit | Passed to S3 | Not keyable: a retry after the edit committed finds no match and the model re-reads |
| `core_memory_update`, `activate_pipeline`, `remove_task` | Converging writes | No | Idempotent |
| `memory_retain` | `pending_memories` insert | No | **None:** an unkeyed insert (`agent/store/pending-memories.ts`). A duplicate costs one Observer pass before Hindsight's consolidation ([Open question 1](#open-questions-for-the-owner)) |
| `define_pipeline` | Billed compile, inert version | Passed to the compile | None: a stray inert version |
| `web_search`, `web_answer`, `fetch_url`, `memory_recall`, `memory_reflect`, `subagent__*` | Billed reads | Passed to `fetch` and `LlmProvider.chat` (`ChatOptions.signal`) | None to attach; the row records one result |
| MCP tools | Unknown | Passed to the SDK request options | None: the MCP contract has no key slot |
| `read_file`, `list_files`, `list_tasks`, `list_pipelines`, `core_memory_read`, `get_current_time` | Reads | `read_file`, `list_files` | — |

### Per-process state a restart loses

| State | Where | A worker restart mid-turn |
|-|-|-|
| File-freshness map | `agent/files.ts` `readState`, one per process (`boot/storage.ts`), keyed by path across every conversation | Emptied: a later `edit_file`, or `write_file` over an existing file, gets `not_read` and the model re-reads. **Scoped per conversation** in this slice (keyed `conversationId:path`), since the gate's meaning is "read in this conversation" |
| Delivery handles and sent-media sets | `transport/adapters/telegram/adapter.ts` `#activeStreams`, `#sentMedia`; `transport/adapters/web/index.ts` `#active`, `#finished` | The stream resumes in a new message, and final delivery sends the session the whole reply ([Streaming and delivery](#streaming-and-delivery)). Residual: media the lost handle had not sent are missing from that session, since redelivery to a streaming session sends text |
| MCP connection pool | `mcp/client/pool.ts` | Reconnects; a stateful server's session is lost; an in-flight call's outcome is unknown and its retry runs it again |
| Skill workers | `skills/worker-container/pool.ts`, `skills/worker-wasm/pyodide-worker.ts` | The run dies; the keyed retry resumes from its recovery point or reports it lost |
| LLM resolver memo, image adapter cache | `llm/resolver.ts`, `agent/image-tools-loader.ts` | Rebuilt; a routing change since the turn froze its model can resolve another provider, as on any activity |
| Attachment render memo | `agent/attachments/attachment-reader.ts` | Re-downloads |
| Parse memo | `agent/tools.ts` `defineTool` | Recomputed |

## Busy policy and interrupt

`TURN_BUSY_POLICY` ([turn-batching.md → Busy policy](turn-batching.md#busy-policy)) is read by `inbound-while-busy`:

```ts
defineFunction({ id: "inbound-while-busy", trigger: "inbound/ready", workflowType: "inboundWhileBusyWorkflow" });
```

Unlaned: its run id is `inbound-while-busy:<event id>`, `REJECT_DUPLICATE`. It runs one activity, `checkHeldTurn` (30 s, 5 attempts), one transaction behind the conversation write, for a `window` wake only:

| The held turn | The wake's trigger row | Policy | Writes | Then |
|-|-|-|-|-|
| A turn whose `interrupt_wake_id` is this wake | — | — | — | The recorded answer: `requested` with its execution key |
| `open` or `paused`, `batch_source = 'user'`, no request | `user`, still `pending` | `interrupt` | `interrupt_wake_id = <event id>` `WHERE status IN ('open','paused') AND interrupt_wake_id IS NULL` | `signalTurn` activity: `turnInterrupt` to the execution key; not-found is success |
| `paused` | `user` | `queue`, or a request already recorded | — | The pause notice |
| Anything else | — | — | — | Nothing |

**Interrupt authority is the wake's trigger row**: a `user` row still `pending`, so not in the held turn. A scheduled trigger never interrupts, and no window-membership record is needed. Residual: a window whose newest arrival is a scheduled row hands on that row, and a `user` row in the same window does not interrupt.

```mermaid
stateDiagram-v2
  [*] --> none
  none --> requested: checkHeldTurn writes interrupt_wake_id
  requested --> confirmed: loadTurnFlags at a safe point
  confirmed --> released: no user row
  confirmed --> interrupted: user row
  requested --> ignored: the turn reached finishing first
```

**Safe points:** the start of an iteration; the end of a tool group; the pause sleep; and a running `llmIteration`, which the workflow cancels with `WAIT_CANCELLATION_COMPLETED` so the activity aborts the provider stream and stores what streamed before the workflow goes on. A running tool group is never cancelled: its calls finish. Once `finishStream` begins the request is ignored and the turn completes; the wake queued behind it answers the new row.

**`interruptTurn`**, one transaction behind the conversation write:

- **No user row:** Fail as `released`: rows `pending`; a settlement wake only for deferred rows. The wake queued in the lane admits them with its own row.
- **User row:** the kept transcript, then `interrupted`. The kept transcript is the turn's completed iterations as `persistTurn` writes them; for an `awaiting_tools` iteration, every call's result row, with `synthetic` `not_started` for a position with none (the `started` marker proves the rest ran); for an `interrupted` iteration, one assistant row with the streamed fragment, then one closing row ("Stopped to read your new message."), harness-tagged. Rows `answered`. The next turn's request is the stored transcript under its own pins, as after any completed turn; these rows are ordinary rows, so the prefix holds or breaks exactly as after any turn ([prompt-caching.md → Append-only Transcript](prompt-caching.md#append-only-transcript-confirmed)).

A stopped turn reads and writes no cooldown. Readers of a terminal turn gain an `interrupted` arm: persist's re-run (`already_completed` with the reply), the failure notice (none), reply routing, the rejected-attachment marks (none), and the Observer, which reads `interrupted` like `completed`.

## The lane report and the reconciler

`reconcile-on-failure.ts` and `handle-message`'s `onFailure` are deleted. `report-turn-failure` becomes a Temporal function on `flow/function.failed` (`concurrency: { scope: "turn-report", key: conversationId, limit: 1 }`), acting on `handle-message` jobs only:

| Report `reason` | Turn found | Kind | Does |
|-|-|-|-|
| `failed` (its type if known, else `internal`), `timed_out`, `lane_error` | `open`/`paused`, or none | The type, or `internal` | `failTurnAndArm` keyed on the report's id `failed:<jobId>`, its emits, `notifyTurnFailure` |
| `cancelled`, `terminated` | `open`/`paused` | `cancelled`, `terminated` | `failTurn`; no cooldown, no notice |
| any | terminal | — | Logs only |

The **reconciler** stays, per [turn-batching.md → The reconciler](turn-batching.md#the-reconciler-proposed), for owners with no report (a terminated lane, a lost report): a Schedule every 5 minutes reads held turns and fails `abandoned` each whose workflow is unknown, or closed for more than 15 minutes, longer than the report's retry window.

## `pipeline-stage-runner`

`pipelineStageWorkflow` in `agent/pipeline/stage-runner.workflow.ts`, on the same lane (`conversationTurnLane`, keyed by the run's conversation), triggered by `pipeline/stage.due`:

| Step | Activity | Kind, timeouts, attempts |
|-|-|-|
| Load the run | `loadStageRun` → status, cursor, stage kind, conversation | Local, 5 s, 3 |
| The origin wait | `readOriginTurn`: whether the origin conversation holds a turn created before the run, polled every 2 s for at most 30 s; the timeout proceeds | Local, 5 s, 3 |
| Gate | `parkAtGate`, then `emit` `pipeline/gate.pending` | Regular, 30 s, 5 |
| Agentic stage | `runAgenticStage` (`agent/pipeline/run-agentic-stage.ts`) with an in-process step runner | Regular, heartbeat 30 s, start-to-close 60 min, 3 |
| Advance | `advanceStage`/`completeRun`, then `emit` the next `pipeline/stage.due` | Regular, 30 s, 5 |
| Failure | `failRunAt` (`stage_error`), notice | Regular, 30 s, 5 |

The stage's turn is one activity. Its prompt row is keyed on `(run, stage, iteration)` and its tool calls on that row's id, so a retry reuses both and keyed tools dedup; a retry re-bills the stage's iterations and re-streams them. A stage failure that the workflow catches (the activity out of attempts) fails the run; a lane report for `pipeline-stage-runner` does the same through `report-stage-failure`.

**Stage re-arm** ([Cutover](orchestration-temporal.md#cutover-proposed)): every `running` run gets `pipeline/stage.due` with its normal id: a stage can run twice safely by the keys above.

## Cutover and deploys

Retiring `durable` changes the frozen tool table, so each conversation opens one `configuration` epoch at its next turn ([crash-recovery.md → Tool durability policy](crash-recovery.md#tool-durability-policy)). No `turns` row is open after the cutover's migration ([turn-batching.md → Rollout](turn-batching.md#rollout)), so no turn crosses engines; the inbound re-arm answers what Inngest held. Within the major, a deploy replays open turn workflows on the new code: a change to the commands the workflow issues goes behind `patched()`; the row schemas (`FrozenTurnInputsSchema`, `TurnIterationOutcomeSchema`, `TurnToolOutcomeSchema`) and every activity's arguments and results change additively ([temporal.md → Versioning](../.agents/rules/temporal.md#versioning)).

## Failure modes

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| `admitTurn` commits, result lost | Turn `open`, rows `claimed` | Replay by `execution_key` returns it |
| `prepareTurn` dies after the user row, before `turn_inputs` | User row, no inputs | The retry finds the row and freezes afresh; nothing used the first freeze. STT before the user row's commit is re-billed |
| `prepareTurn` dies after the summary row | Summary stored | The retry skips the summarization |
| Inside `llmIteration`, before the outcome commits | Iteration `open` | Re-sent and re-billed; re-streamed as edits in the same process, into a new message in another |
| After the outcome commits, before Temporal records it | `awaiting_tools`/`completed`/`degraded` | The retry returns the stored verdict, no provider call |
| Between `toolCall`'s `started` row and the handler's effect | `started` | The retry runs the handler again with the same key |
| Between the effect and the `settled` write | `started` | The retry runs it again: keyed tools return their row; the per-tool table above names the rest |
| A worker death mid-tool | `started`, the attempt timed out by heartbeat in 30 s | One retry; out of attempts, `completeIteration` settles it as a lost `error` and the model sees it |
| A worker death mid-stream | Iteration `open` | Retried after the heartbeat timeout; the stream resumes in a new message and final delivery reaches the session |
| An attempt timed out by the server still running | Two runs of one handler or stream | The heartbeat delivers cancellation; a handler that ignores it is the key table's case. Two streams of one iteration race the outcome write: the first wins, the loser reads `stale` and returns the stored outcome |
| Between `completeIteration`'s pushes and its commit | `awaiting_tools` | The retry pushes the cards again |
| An activity out of attempts with a pausing kind | `paused` | Lane held, one notice, resumed on the timer |
| The same, terminal, or the ceiling | `failed`, cooldown armed, rows `pending` | One transaction; the lapse wake retries a streak's first failure |
| `failTurnAndArm` commits, result lost | `failed` | The keyed write returns the recorded blob; the emits follow |
| The workflow dies (bug, termination) before its Fail | Held turn | The lane report fails it; queued wakes Defer meanwhile; a terminated lane leaves it to the reconciler |
| The workflow dies before admission | No turn | The report arms the cooldown (`not_found`). Residual: a wake admitted between the release and the report is not held back |
| `pauseTurn` retried after its commit | `paused` | Residual: the notice sent twice |
| A paused turn across a restart or deploy | `paused`, its timer on the server | Resumes when a worker is back; `deadline` is carried, so downtime can't stretch the ceiling |
| `finishStream` in a new process | Handle resumed, not whole | Its sessions are not in `streamedSessionIds`: `deliverToSession` sends them the reply |
| `persistTurn` commits, result lost | `completed` | The retry returns the reply id |
| `deliverToSession` sends, then dies before Temporal records it | Reply sent | Residual: that session gets the reply twice |
| A delivery activity out of attempts | `completed` | The workflow logs and goes on to announce; the turn stays completed; the transcript holds the reply |
| `announceReply` unconfirmed | `completed` | As [orchestration-temporal.md → Event fan-out](orchestration-temporal.md#event-fan-out): no idle timer armed |
| A deploy mid-turn | Rows as written | `patched()` and additive schemas |
| Two wakes at once | One turn | The lane runs them in order; the second is `deferred` or admits after the first settles |
| An interrupt request during `admitting`/`preparing` | Request on the turn | Confirmed at the first safe point: `released` before the user row, `interrupted` after |
| An interrupt during `model` | Iteration `interrupted` | The cancelled activity stores the fragment before the workflow goes on |
| An interrupt during `tools` | Calls running | They finish; the turn stops at the group's end |
| An interrupt during `finishing` | Ignored | The turn completes; the queued wake answers the new row |
| `interruptTurn` commits, result lost | `interrupted` or `failed` (`released`) | The retry reads the terminal status and returns it |
| A cancel (operator abandon) at any phase | `failed` (`operator`) | Running activities get cancellation by heartbeat; a handler ignoring it is the key table's case |
| An abandoned turn's activity still running | `failed`, rows released | Its next status read stops it; residual: a stream or effect it finishes after the release |
| History near its limit | Continued as new | At an iteration boundary; within one iteration the bound above holds |

**Cost bounds.** One `llmIteration` run: 3 attempts × 2 (the stream and its `stream_replay`). One turn: 20 iterations × 6, plus `prepareTurn` and `degradedReply` × 3. A paused turn: one more run of the paused activity per resume, at most 30 in 24 hours.

## Tests

| Test | Tier | Red against |
|-|-|-|
| Every transition and CHECK of the four tables, illegal ones through raw SQL; the widened `uq_turns_open` refuses a second held turn | Unit, PGlite | The current schema |
| `llmIteration` re-entry per status: stored outcome, no provider call; `turn_failed`; `interrupted` before the call | Unit | — |
| Control state from rows: budgets, volume nudge, Class D, the head chain equal the in-memory loop's over the same script | Unit | The in-memory loop as oracle |
| `toolCall` re-entry: `started` re-runs with the same key, `settled` returns the row | Unit | — |
| `generate_image` and `send_document` deterministic paths; `write_file` equal-bytes retry | Unit | Today's handlers: a second image, a second object, `not_read` |
| Freshness map per conversation | Unit | Today's process-wide map: a read in conversation A lets B edit |
| Delivery: a resumed handle is not whole; per-session redelivery | Unit | — |
| Fail arms before release: a queued wake behind a failing turn meets the cooldown | Integration | `recover-conversation` on its own lane: the wake admits first |
| A probe clears only its epoch | Unit | — |
| Pause: a provider 503 three times pauses, one notice; the timer resumes and the turn completes with no second user row and no repeated tool call; the ceiling fails with the reason and arms | Integration, short periods | — |
| `resume_now`, `abandon` and their refusals | Integration | — |
| The busy notice during a pause; none for scheduled, settlement or lapse wakes | Integration | — |
| Interrupt at each phase per the failure table; a scheduled trigger doesn't interrupt; one request per wake on redelivery | Integration | — |
| Worker death mid-stream and mid-tool (a worker stopped and restarted) | Integration | — |
| The lane report for a turn that died open, for one never admitted, for `terminated` | Integration | — |
| Continue-as-new at an iteration boundary keeps the turn id and resumes at `nextIteration` | Integration | — |
| No content in history: a turn with tools, a pause and a failure; every payload in `fetchHistory()` parses as ids and kinds | Integration | — |
| Replay histories: a plain turn, a turn with tools, a pause and resume, an interrupt, a failure, a stage | Unit, `replay.test.ts` | — |
| Stage: origin poll, gate, agentic stage, advance; a retried stage reuses its prompt row and keys | Integration | — |
| Turn-level suites move from `handle-message.replay.test.ts` and `@inngest/test` to activities over fake deps and integration over the dev server | — | — |

## Build order

Each lands on `next-major` with its tests.

1. **Schema.** The enum values, then the widened CHECKs and the new tables (two migrations); store methods and transitions; no caller.
2. **Tools.** `ToolCallContext.signal` and the handlers that honour it; deterministic generated paths; `write_file` equal-bytes; the freshness map per conversation; `start_pipeline` without a random key. On the Inngest path.
3. **Delivery.** `streamKey`, whole handles, `deliverToSession`. On the Inngest path, used by `redeliver-unstreamed`.
4. **Use cases over rows.** `prepareTurn`, `llmIteration`, `toolCall`, `completeIteration`, `degradedReply`, `persistTurn`, `interruptTurn` as use-case files, with the loop split into pure functions; unit-tested, not wired.
5. **The move.** `turnWorkflow` and `pipelineStageWorkflow` together (they share the lane), `report-turn-failure` and `report-stage-failure` on the lane report; delete the Inngest functions, `reconcile-on-failure.ts`, `recover-conversation`, `conversation/errored`; the stage re-arm; replay histories. Pausing kinds fail as `internal` here.
6. **Pauses.** `paused`, the ceiling, `inbound-while-busy` with the notice only, `turnControl` and `cogmo turn`.
7. **Reconciler.** The Schedule and the `abandoned` Fail with its settlement wake.
8. **Interrupt.** `checkHeldTurn`'s request arm, `turnInterrupt`, `interruptTurn`; boot accepts `TURN_BUSY_POLICY=interrupt`.

## Entry criteria, settled

| Criterion | Where |
|-|-|
| Effects outside the fence | [Tools under activities](#tools-under-activities) |
| Final-reply delivery | [Streaming and delivery](#streaming-and-delivery) |
| Local activities | [Activities](#activities): `resolveReplyTargets`, `loadTurnFlags`, `loadStageRun`, `readOriginTurn` |
| What a paused turn blocks | [What a paused turn blocks](#what-a-paused-turn-blocks), [Operator controls](#operator-controls) |
| Cooldown ordering | [Failure exit and cooldown ordering](#failure-exit-and-cooldown-ordering) |
| The pause clock | [Pauses](#pauses) |
| The tables | [Storage](#storage) |
| Per-process state | [Per-process state a restart loses](#per-process-state-a-restart-loses) |

## Open questions for the owner

1. **`memory_retain`'s key.** (a) Add `pending_memories.idempotency_key` (nullable, unique where set), a schema change outside the approved tables; a retry finds its row. (b) Accept a duplicate staged memory per crash in the window, which costs one Observer pass and is consolidated by Hindsight. *Recommend (a)*: one column, and the tool is then keyed like every other irreversible effect.
2. **The pause ceiling.** A paused turn holds the conversation until it resumes or the ceiling. (a) 24 h, as planned: progress kept through a long outage, the user told once and on each new message. (b) 1 h, then Fail and the cooldown, whose lapse wake retries once from scratch. *Recommend (a)*, with `cogmo turn abandon` as the operator's way out.
3. **Abandon's outcome.** (a) Rows `pending`, the failure notice, no wake: answered at the next message. (b) Rows `pending` and a settlement wake: retried at once. *Recommend (a)*: an operator abandons a turn because retrying it isn't working.
4. **`/repair` on a paused turn.** Whether the user's `/repair` also sends `resume_now`. *Recommend yes*: it is the user's retry-now, at the cost of the command path reaching Temporal.
5. **The stage turn's granularity.** (a) One activity, as above: a worker death re-runs the stage's iterations. (b) The stage on the turn tables with its own `turns` row (`batch_source = 'pipeline'`), which touches admission, routing and the Observer. *Recommend (a)* for slice 6.
6. **Interrupt authority.** By the wake's trigger row, as above, or a record of the window's membership so a user row in a window that a scheduled row closed also interrupts. *Recommend the trigger row*: the residual is a reply that waits as under `queue`.
