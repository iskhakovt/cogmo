# Turn Batching `[proposed]`

Which inbound messages a chat turn consumes, which turn owns them, and what wakes the rest. Admission's time guards and the debounce paths are in [transport/debounce.md](transport/debounce.md), the turn's durability map in [crash-recovery.md](crash-recovery.md), the Observer's turn unit in [observation.md](observation.md). Paths are relative to `apps/server/`.

## Problem

A turn's batch is a range of ids. The last chat reply records `messages.last_inbound_message_id`, and `load-inbound` reads every non-`pipeline` inbound of the conversation with `id > cursor` (`src/agent/handle-message/admit-turn.ts:136-144`, `src/transport/store/index.ts:808-831`). Ids are UUIDv7 generated at INSERT: they order by allocation, and rows become visible in commit order.

- **The late-commit strand.** An inbound that allocated a lower id and commits after a turn's `load-inbound` is below the cursor once that turn persists, and no later turn reads it. No writer prevents it: `sessions.emit` takes a `FOR SHARE` lock on its session, which conflicts with a close and not with another emit (`src/transport/namespaces/sessions.ts:160-181`, `src/transport/store/index.ts:710-724`); `dispatchScheduledFire` and `resolveBoundary` take none on the conversation (`src/agent/scheduling/dispatch-fire.ts:49-104`, `src/transport/boundary/resolve-boundary.ts:80-175`).
- **Ownership is inferred.** Whether another reply owns a turn's inbounds is read from ranges and content: the pre-iteration check asks `isCursorAnswered` and `isCursorRebatched`; the persist transaction asks `findLastAssistantMessageByInbound` with `jsonb` equality and `isCursorRebatched`, which reads `first_inbound_message_id` (`src/agent/handle-message/is-turn-superseded.ts:28-37`, `persist-turn.ts:110-132`, `src/agent/store/transcript.ts:504-560`). They are predicate reads under REPEATABLE READ, with the residuals of [crash-recovery.md](crash-recovery.md#late-replies-confirmed) → Late replies, and a batch sharing one inbound with another under a different cursor passes both.
- **Other readers assume the range**: reply routing (`getSourceSessions`, `src/transport/store/index.ts:923-950`), the turn row lookup by cursor (`src/agent/store/transcript.ts:418-438`), the rejected-attachment marks (`src/agent/handle-message/mark-rejected-attachments.ts:76-81`), the idle check (`src/agent/conversation/check-conversation-idle.ts:37`).

## Options

| | Late-commit strand | Overlapping batches | Cost |
|-|-|-|-|
| **(a) Explicit membership**: each inbound carries its status and owner | Fixed: a late row is `pending` whatever its id | Fixed: a row has one owner, decided by row conflicts | Schema, a backfill, mutable `inbound_messages` rows |
| (b) Every writer locks the `conversations` row before its insert, so id order is commit order | Fixed while the database clock never steps back | Unchanged | No schema; membership stays inferred |
| (c) Read below the oldest in-flight transaction (`pg_snapshot_xmin`) | Only with the cursor moved to transaction-id space: a writer takes its xid before it allocates its inbound's id | Unchanged | Any long transaction in the cluster delays every turn |
| (d) Keep the cursor, sweep for orphans | Not fixable: a stranded row inside an answered range looks batched | Unchanged | — |

**Recommendation: (a)**, as two records:

- **Inbound rows hold current ownership and settlement.**
- **A `turns` row per admitted turn holds the execution record**: the key, the status, the admitted ids (immutable) and the user and reply row ids. It is the row [orchestration-temporal.md](orchestration-temporal.md#turn-proposed) plans for slice 6, in the shape that slice extends.

*Rejected: rows only* (status and an owner key on the inbound, no `turns` row). A release erases which rows a run admitted, so an admission step re-run after its commit can return a second membership, and nothing records the reply a run committed. The `turns` row costs one table and one insert per turn.

**One open turn per conversation.** A wake that finds a turn open defers its rows to it, and the turn's completion wakes them. *Rejected: takeover* (a turn bringing a new inbound takes the open turn's rows): it fences only the old turn's persist, while an iteration under way streams to the end and dispatches its tool calls. A single owner is what the Temporal lane enforces. New input reaches a running turn only through the [busy policy](#busy-policy): under `interrupt` it asks the turn to stop at a safe point, and the turn settles before the next one opens. Its cost: an inbound that arrives while a turn retries waits for that turn, and an owner that ends with no report must be reconciled.

## Units

- **A chat inbound's batching.** Durable id `inbound_messages.id`.
- **A turn**: one admitted execution. Durable id `turns.execution_key`: `inngest:<runId>` (stable across a run's retries, and what both failure reporters carry, `src/agent/handle-message.ts:167-175`, `src/agent/reconcile-on-failure.ts:101-154`), or the turn workflow's id. Its bounds are `inbound_ids`, written once.

`messages.last_inbound_message_id` stays the batch's greatest id and the turn's name for everything keyed on it ([observation.md](observation.md#the-unit-proposed)). It is never read as a boundary. Each inbound is answered once, so completed turns have distinct cursors; a failed turn and its successor can share one.

## Schema

```sql
-- transport/store/
inbound_batch_status AS ENUM ('pending', 'claimed', 'answered', 'legacy', 'exempt');
inbound_messages.batch_status  inbound_batch_status NOT NULL   -- no default
inbound_messages.turn_id       UUID FK → turns                 -- set exactly in claimed, answered (CHECK)
CHECK ((source = 'pipeline') = (batch_status = 'exempt'))
INDEX idx_inbound_pending (conversation_id, id) WHERE batch_status = 'pending'

-- agent/store/
turn_status       AS ENUM ('open', 'completed', 'failed');
turn_failure_kind AS ENUM ('internal', 'abandoned');
turn_batch_source AS ENUM ('user', 'scheduled');
turns (
  id, created_at,
  execution_key          TEXT NOT NULL UNIQUE,
  conversation_id        UUID FK NOT NULL,
  status                 turn_status NOT NULL,
  batch_source           turn_batch_source NOT NULL, -- the class of every admitted row; never updated
  failure_kind           turn_failure_kind,       -- set exactly in failed (CHECK)
  inbound_ids            UUID[] NOT NULL,         -- cardinality > 0 (CHECK); never updated
  deferred_ids           UUID[] NOT NULL,         -- rows other wakes authorised while this turn was open; may be empty
  wake_consumed          BOOLEAN NOT NULL,        -- an admission has processed this turn's settlement wake
  probed_cooldown_epoch  TEXT,                    -- cooldown_state.lastErroredAt of the elapsed cooldown the turn probes
  user_message_id        UUID FK → messages,      -- NULL until the user row is written; set in completed (CHECK)
  reply_message_id       UUID FK → messages       -- set exactly in completed (CHECK)
)
UNIQUE INDEX uq_turns_open (conversation_id) WHERE status = 'open'
```

The per-state fields are columns, not a JSONB variant: two are foreign keys and `failure_kind` is queried. Each per-state CHECK names its states as a list (`(status IN ('completed')) = (reply_message_id IS NOT NULL)`), so a state a later slice adds widens a list and rewrites no other clause. The id arrays hold nothing a schema would validate. `batch_source` is the turn's class, which reply routing and the busy policy read. `turns.created_at` is the claim's time. `turns` rows are kept: they are the only record of a batch's membership once its rows are released. The unique index is an invariant the conversation write upholds, not what decides.

## States

```mermaid
stateDiagram-v2
  state "inbound" as I {
    [*] --> pending: user or scheduled inbound
    [*] --> exempt: pipeline inbound
    [*] --> legacy: backfill
    pending --> claimed: admit
    claimed --> answered: complete
    claimed --> pending: fail
  }
  state "turn" as T {
    [*] --> open: admit
    open --> open: defer
    open --> completed: complete
    open --> failed: fail
  }
```

`answered`, `legacy`, `exempt`, `completed` and `failed` are terminal. Slice 6 adds `paused` ([Rollout](#rollout)) and `interrupted` ([Interrupt](#interrupt-slice-6)).

| Transition | By | Guard | Writes, in one transaction |
|-|-|-|-|
| — → `pending` / `exempt` | `persistInbound`, by `source` | The CHECK | The row |
| **Admit**: — → `open`; `pending` → `claimed` | The admission step | The [admission](#admission) decision. Then `UPDATE … WHERE id = ANY($ids) AND batch_status = 'pending'`. | The turn with `inbound_ids`, `batch_source`, the probed epoch, and as `deferred_ids` the authorised rows of the other source class; `turn_id` on each row |
| **Defer**: `open` → `open` | The admission step, for a wake that finds a turn open | `WHERE id = $1 AND status = 'open'` | The wake's authorised rows appended to `deferred_ids` |
| **Complete**: `open` → `completed`; `claimed` → `answered` | The persist step | `WHERE id = $1 AND status = 'open'`, then the rows `WHERE turn_id = $1 AND batch_status = 'claimed'` | The reply rows, `reply_message_id`, the cooldown cleared `WHERE` its `lastErroredAt` is the probed one, the wake |
| **Fail**: `open` → `failed`; `claimed` → `pending` | `recover-conversation` for a reported run (`internal`); the [reconciler](#the-reconciler) for an owner that ended with no report (`abandoned`) | `WHERE execution_key = $1 AND status = 'open'` | `failure_kind`, `turn_id` to NULL on its rows, the cooldown armed (`internal` only), the wake (`abandoned` only) |

Illegal: every other transition, including `pending` → `answered` and any out of a terminal state. Each is a `tx`-first store method returning `transitioned`, `stale` with the status found, or `not_found`, one use-case file each, matched with `.exhaustive()` ([state-machines.md](../.agents/rules/state-machines.md)). A row count that differs from the ids named is an invariant violation and throws.

**The conversation write.** Every admission whatever its outcome, and every Complete and Fail, begins with an `UPDATE` of its `conversations` row with a no-op SET of a non-key column, so the lock is `FOR NO KEY UPDATE` and an inbound insert's foreign-key check does not wait on it. Two of them overlapping conflict on that row: the later fails `40001`, and the transactor re-runs it on a snapshot that holds the other's commit. Every input of the decision is read after that write, inside the transaction: the turn by execution key, the last reply, the pending rows, the open turn, the cooldown. None comes from a step memoized earlier (`last-assistant` keeps its other readers, `admit-turn.ts:91-96`). The cooldown's own writers update the same row. An inbound's insert does not take the write: a row that commits during an admission stays `pending` and has its own arrival event.

**Lock order:** the `conversations` row, the `turns` row, then inbound rows in id order. The transactor retries `40001` and not a deadlock.

## Admission

One step, one transaction, explicit outcomes. "May this wake start a turn" is decided before "which rows it takes".

1. **Replay.** A `turns` row with this execution key: `admitted` with its recorded `inbound_ids` and probed epoch, whatever its rows hold since.
2. **Authority**: the rows this wake may admit.
   - A settlement wake names a settled turn: the still-`pending` rows among that turn's `deferred_ids`, and for an `abandoned` turn among its `inbound_ids` too, while the turn's `wake_consumed` is false. The admission sets `wake_consumed` in its transaction whatever its outcome, so the authority is used once: a duplicate finds it spent, even after a turn it admitted failed and released the rows. It never admits a row still inside its own debounce window.
   - A lapse wake (`origin: cooldown_lapse`, from slice 4): the rows [After a failure](#after-a-failure) names.
   - Any other wake (`origin` `window`: the router, the idle timer and `routeInbound`'s direct emit; `maxwait`): every pending chat row, after the time guards. A maxwait wake whose own inbound is not `pending` is `stale`, since a maxwait timer fires with the inbound that started it while a newer inbound sits in its idle window (`src/agent/debounce/fire-debounce-timer.ts:39-42`). Then, under `hold`, a `user` row older than the last reply is authorised only by a wake whose trigger is a newer `user` row (`admit-turn.ts:127-134` compares the trigger alone); `scheduled` rows are never held.
   - No authorised row: `none`. A duplicate or late settlement wake ends here.
3. **Open owner.** A turn is open: Defer, `deferred`. Under `hold` Defer appends no `user` row: a user row that arrives while the agent is busy is held for the next input, whether that turn completes or fails.
4. **Cooldown**, against the step's clock. Open: `cooldown`, no claim; the rows stay `pending`.
5. **Admit** the authorised rows of the oldest one's source class (`user` or `scheduled`) as `batch_source`, recording an elapsed cooldown as the probed epoch. Authorised rows of the other class go to the turn's `deferred_ids` under every busy policy: the wake that qualified covers them. A batch is one class, so routing reads `batch_source` and the mixed-batch throw in `routingKindOf` (`src/agent/handle-message/inbound-batch.ts:50-61`) goes.

A skip writes no `turns` row; its lost result is decided again. A batch has no row cap: it is what one person sent while a turn or a cooldown ran, and compaction bounds the request.

**The wake.** Complete with `deferred_ids` not empty, and Fail as `abandoned`, record one owed `inbound/ready` (`origin: settlement`, the turn's id, event id `turn-settled-<turnId>`) in the settling transaction: the use case emits from within, for the turn and for the reconciler ([owed-events.md](owed-events.md)). A settlement wake admits at most one turn, whose own settlement wakes what it left; the chain ends when no authorised row is `pending`. An `internal` Fail records no wake, under every busy policy: it arms the cooldown, so its deferred `user` rows wait with its own for the user's next message, and from slice 4 the cooldown's lapse wakes the `scheduled` ones ([After a failure](#after-a-failure)). `abandoned` is the exception because it arms no cooldown and nothing told the user: its wake admits the turn's own and deferred rows.

**The cooldown notice** is best-effort, one per wake that reaches step 4. Residuals: a repeat when the notify step's result is lost, and a lost notice when the send fails.

**A waiting row** is a `pending` or `claimed` chat inbound that the busy policy does not hold: under `hold`, a `user` row older than the last reply is held until a window wake admits it with the rest. The idle check and the cutover re-arm read waiting rows.

## Busy policy

What happens to a chat inbound that commits while a turn holds its conversation. One setting, `TURN_BUSY_POLICY`, with closed values:

| Value | A `user` row that arrives while a `user` turn is open | Ships |
|-|-|-|
| `queue` (default) | Answered by the next turn once the open one settles: its wake runs behind the turn (the concurrency key, then the lane), or Defers to it and the settlement wakes it | First build |
| `hold` | Held for the user's next input: once the turn has replied, it is admitted only with a `user` row newer than that reply | First build |
| `interrupt` | Asks the open turn to stop at its next safe point; the next turn answers it, with the stopped turn's progress in its history ([Interrupt](#interrupt-slice-6)) | Slice 6 |

The policy governs `user` rows over a `user` turn. Everything else queues under every value: a `scheduled` row, because a fire is not the user changing their mind and no input of theirs would release a held one; a `user` row behind a `scheduled` turn, because a batch is one class and a briefing is not superseded by chat; any row behind a pipeline stage, which holds the lane and is no turn.

It replaces debounce's resume policy (`DEBOUNCE_RESUME_POLICY`): `debounce` is `queue`, `await_input` is `hold`. `flush` has no counterpart: rows whose window fired during a turn are admitted as soon as it settles, by their queued wake or the settlement wake, and a row still inside its own window waits for it, which is what the window is for. The major removes `DEBOUNCE_RESUME_POLICY`, and boot refuses it when set, naming the value it maps to, so an operator who chose `await_input` is not moved to `queue` unnoticed. Of the common double-texting strategies, `queue` is enqueue and `interrupt` is interrupt; reject (refuse the message) and rollback (discard the running turn and its input) have no place here, since a chat message can't be refused and the first message must not be lost.

### Messages that arrive while a turn runs

A person sends msg1, then msg2 while msg1's turn runs; the debounce period is 2 s. Under `queue`, the default:

```
t=0   msg1 → window fires at t=2 → turn T1 claims msg1
t=5   msg2 → window fires at t=7 → its wake waits behind T1
t=30  T1 completes → reply to msg1 delivered
      → msg2's wake → turn T2 claims msg2
t=45  reply to msg2 delivered
```

Under `hold`:

```
t=30  T1 completes → reply to msg1 delivered
      → msg2's wake: msg2 is older than the reply → held, no turn
t=60  msg3 → window fires at t=62 → T2 claims msg2 + msg3 → one reply to both
```

Under `interrupt`, from slice 6:

```
t=7   msg2's window fires → T1 asked to stop
      → at T1's next safe point: its stream cut where it stands, a running tool call let finish
      → T1 interrupted; what it did and streamed stays in the transcript
      → T2 claims msg2, with msg1 and T1's partial work in its history
t=20  one reply, written for msg1 and msg2
```

A T1 that persists its reply before reaching a safe point completes, and msg2 goes as under `queue`.

If T1 fails, every policy ends the same way:

```
t=30  T1 fails → failure notice; cooldown 60 s; msg1 pending again
      → msg2's wake meets the cooldown → in-cooldown reply ("try once more in ~1 minute"),
        or, if it ran before the failure was recorded, Defers to T1 and gets no notice
t=120 msg3 → T2 claims msg1 + msg2 + msg3 → one reply to all three
```

Nothing answers msg1 and msg2 until the user writes again, as [agent-resilience.md](agent-resilience.md#in-cooldown-reply-confirmed) has it: the user was told, and an automatic retry would spend tokens on a failure nobody is watching. A scheduled fire is not left so ([After a failure](#after-a-failure)).

### After a failure

An `internal` Fail releases the turn's rows and arms the cooldown, and the user has the failure notice. The rows waiting on the conversation then split by class:

- **`user` rows**, the failed turn's own, those deferred to it and those arriving during the cooldown, wait for the user's next message, which the in-cooldown reply asks for.
- **`scheduled` rows** are woken when the cooldown lapses. From slice 4, `recover-conversation` runs Fail inside its keyed cooldown write, which returns the epoch (`lastErroredAt`), the lapse time and the failed turn's id or null (`not_found`); the workflow then sleeps until the lapse plus 1 s and emits `inbound/ready` with `origin: cooldown_lapse`, the epoch and that turn id, under event id `cooldown-lapse-<conversationId>-<epoch>`, through the `emit` activity.

A lapse wake authorises the conversation's pending `scheduled` rows less the named turn's `inbound_ids`, while the conversation's `cooldown_state.lastErroredAt` is the wake's epoch; otherwise `none`. A cooldown cleared since means a turn has run; a newer one has its own lapse wake. It sends no in-cooldown reply, and the turn it admits probes the cooldown as any turn does. A failed fire's own rows are excluded so that a fire whose turn keeps failing is not retried at every lapse of the cooldown its failure doubles; they wait for the user's next message with the user rows. Each scheduled row gets at most one automatic attempt per cooldown it did not cause.

*Rejected:*

- *Waiting for the next window wake*: a fire that lands in a cooldown, or behind a failed user turn, waits until the user writes, which can be hours.
- *The lapse wakes every row deferred to the failed turn*: a deferred `user` row would be answered without the failed turn's own rows, which stay pending for the user, so the reply to msg2 would not know msg1; admitting those too is the automatic retry the cooldown exists to prevent.
- *A delayed owed event* (a `not_before` on `owed_events`): new relay semantics in a `[confirmed]` table for one wake, where the workflow that writes the cooldown can hold a server timer.

| Crash or race | State left | Why it is safe, or the residual |
|-|-|-|
| `recover-conversation` dies during the sleep, or a deploy lands | Timer pending | The timer is the server's; the workflow resumes and emits. |
| The cooldown write commits, its result is lost | Cooldown armed once | The keyed write returns the same epoch on retry. |
| The emit is retried, or the wake delivered twice | One wake, or a second | Ids, then the epoch guard: once a turn admitted the rows they are not `pending`; once it completed the cooldown is cleared; once it failed the epoch is newer. |
| The wake meets an open turn | `deferred` | Its rows join that turn's `deferred_ids` and settle with it, under the same rule. |
| The wake arrives before admission's clock sees the lapse | `cooldown`, nothing claimed | Residual: clock skew past the 1 s margin leaves the rows for the next wake. |
| A cooldown cleared by `/repair`, `/model` or `/profile` | `pending` | Residual: no wake; the next window wake admits them. |
| A cooldown armed before the cutover | `pending` | Residual: no lapse wake; as above. |

### Interrupt (slice 6)

`interrupt` stops a running turn so the next one answers newer input. A running Inngest function can't be told to stop, so it executes from slice 6, when the turn is a workflow that can be signalled. The first build ships what makes it additive: `batch_source`, Defer appending to `deferred_ids`, the per-state CHECKs as status lists, each iteration's read of its turn's status, and the policy's closed values. Slice 6 adds the rest, none of it changing a shipped transition:

```sql
turn_status           + 'interrupted'
turn_iteration_status + 'interrupted'
turns.interrupted_by  UUID FK → inbound_messages  -- the user row whose wake first asked; set in interrupted (CHECK), and
                                                  -- possibly in completed or failed, where the request lost the race
-- user_message_id and reply_message_id: set in completed, interrupted
```

**Requesting.** A function `turn-interrupt`, registered only under `interrupt`, takes `inbound/ready` of origin `window` and runs outside the conversation lane, so it runs while a turn holds it. Its activity `requestTurnInterrupt` is one transaction opening with the conversation write, and returns:

| Outcome | When | Writes |
|-|-|-|
| `no_turn` | No turn `open` or `paused`, a pipeline stage's included | — ; the arrival's own wake admits it |
| `not_eligible` | The open turn is `scheduled`, or the wake authorises no pending `user` row | — |
| `requested` | Otherwise, `interrupted_by` null | The authorised `user` rows appended to `deferred_ids`; `interrupted_by` set |
| `already_requested` | Otherwise, `interrupted_by` set | The rows appended; the first request stands |

On `requested` or `already_requested` the function signals `interrupt` to the turn's workflow (its `execution_key`); a closed workflow ignores it.

**Stopping.** The signal handler sets a flag. Safe points: before each `llmIteration`, before each tool group, and a pause's sleep. The flag also cancels the `llmIteration` in flight, whose activity aborts the provider stream on `cancellationSignal()` and records what it streamed as the iteration's fragment. A running tool group finishes: its effects may be irreversible mid-way. Admission through `prepareTurnContext` runs to its end, so the user row and the frozen inputs exist at any stop. The signal only hurries the stop: `llmIteration` reads `status` and `interrupted_by` as its first statement, so a lost signal stops the turn at its next iteration ([temporal.md](../.agents/rules/temporal.md) → A cancellable function decides from domain state).

| Transition | By | Guard | Writes, in one transaction |
|-|-|-|-|
| **Request**: `open`/`paused` → same | `requestTurnInterrupt` | The conversation write, then `WHERE id = $1 AND status IN ('open', 'paused')` | `deferred_ids` appended; `interrupted_by` where null |
| **Interrupt**: `open`/`paused` → `interrupted`; `claimed` → `answered` | `interruptTurn`, at a safe point | The conversation write, then `WHERE id = $1 AND status IN ('open', 'paused') AND interrupted_by IS NOT NULL` | What the turn leaves, below; open iterations to `interrupted`; `reply_message_id`; the settlement wake |

What the stopped turn leaves:

| Committed | Becomes |
|-|-|
| The user row | Kept; its rows `answered` |
| Completed iterations and their tool results | Transcript rows, in order |
| Tool calls planned and not run | An `is_error` result each ("not run: the user sent a new message"); the next turn may call again |
| Tool calls that ran | Their result rows; their effects stand |
| The aborted iteration's fragment | An assistant text block; the user has it on screen |
| — | A closing assistant row with fixed text naming the interruption, the turn's `reply_message_id` |
| The stream | Closed with what it holds. No `response/ready`, no delivery, no idle timer: the next turn's reply follows. |
| The cooldown | Untouched: an interrupted probe proves nothing, and the next turn probes |

*Rejected: release and re-admit* (the stopped turn's rows go back to `pending` and the next turn takes them with the arrival). The words would sit in two user rows, the model would not see what the user already read, and tool effects would repeat wherever the new batch moves a call's coordinates. Keeping progress is the interrupt strategy proper; releasing is rollback that keeps the input.

| Crash or race | State left | Why it is safe, or the residual |
|-|-|-|
| `requestTurnInterrupt` commits, its result lost | `interrupted_by` set | The retry reads `already_requested` and signals again. |
| The signal is lost, or arrives between activities | Flag unset | `llmIteration`'s first read stops the turn. Residual: a stream or tool group in flight runs to its end first. |
| The turn persists its reply before a safe point | `completed`, `interrupted_by` set | Complete's guard is `status = 'open'`, so it wins; the arrival is in `deferred_ids`, and the settlement wakes it. |
| Requested twice, or by two bursts | One `interrupted_by` | Both bursts' rows are deferred; the next turn takes them together. |
| A burst arrives after the next turn opened | Request on that turn | Each turn keeps its progress; the chain ends when the user stops writing. |
| The turn fails while stopping: a terminal kind, or `interruptTurn` out of attempts | `failed` | Fail's guard admits a requested turn. Failure notice and cooldown; the deferred arrival waits as [After a failure](#after-a-failure) says. |
| The owner dies after the request | `open`, `interrupted_by` set | The reconciler fails it `abandoned`; its wake admits the turn's own and deferred rows, the arrival among them, as one turn. |
| `interruptTurn` commits unrecorded | `interrupted` | The retry reads `stale` with `interrupted`: done. |
| The process dies during the abort, before the fragment is recorded | Iteration `interrupted` without it | Residual: the user read text the model never sees, as a stop under [crash-recovery.md](crash-recovery.md#late-replies-confirmed) leaves. |
| The turn is `paused` | `paused` | The sleep is a safe point: it stops at once. The next turn may pause on the same outage. |
| A request races the turn's admission | One serial order | The conversation write: the request sees the turn open, or `no_turn` and the arrival's wake is admitted after it. |
| A `scheduled` arrival, or a `user` arrival over a `scheduled` turn | — | Never a request: it queues. |

## What reads the turn

| Reader | Reads |
|-|-|
| Each iteration's check, and persist | The turn's status. `open` continues; `failed` (abandoned while its run lived) stops the run (`src/agent/loop.ts:1081-1095`). The range and content checks are deleted, and `superseded` with them. |
| Persist re-run after its commit | `completed` with `reply_message_id`: `persisted`, nothing written |
| `create-user-message` | Inserts the user row and sets `user_message_id` in one transaction; a re-run finds it set. One user row per execution. |
| `load-turn-transcript` | The row `user_message_id` names |
| Reply routing | The sessions of `inbound_ids`, with the live session filters, the receive-all overlay and the scheduled broadcast unchanged |
| `mark-rejected-attachments` (`src/agent/handle-message/mark-rejected-attachments.ts:76-81`) | The user rows after the last reply up to the failed turn's `user_message_id` by row id, not by cursor |
| Tool-retry token (`src/agent/loop.ts:355-371`) | Unchanged: the batch's first inbound, the iteration and position, and the request digest. It names a retry, not an effect; nothing dedups across memberships. |
| Failure notice (`report-turn-failure`) | No "try again" for a turn already `completed` |
| Idle check, cutover re-arm | Waiting rows |
| `newestTrigger` (`src/agent/debounce/newest-trigger.ts`) | Unchanged. Its id feeds only the `hold` guard. |
| Observer | Completed turns, and from slice 6 interrupted ones, whose reply is the closing row. A failed turn's row is no unit: its words are observed in the completed turn that later holds its rows. The range-based Covered test applies only to rows that predate `turns`. |

Nothing writes or reads `messages.first_inbound_message_id` for a turn with a `turns` row.

## Failure modes

| Crash or race | State left | Why it is safe, or the residual |
|-|-|-|
| The admission transaction dies before its commit | Nothing | The retry decides afresh |
| It commits and the engine doesn't record it | Turn `open`, rows `claimed` | Replay returns the same ids and epoch, whatever arrived since |
| A skip's result is lost | At most a Defer | Decided again; appending the same ids twice changes nothing a wake reads |
| Two admissions at once, or an admission and a settlement, or a cooldown write | One serial order | The conversation write: `40001` on the later, which re-reads every input. A Defer lands before the settlement, whose [wake rule](#admission) covers it, or re-decides against no open turn. |
| Between the claim and the reply: STT, a provider call or a keyed tool effect runs and its result is lost | Turn `open` | The step retries inside the same turn and batch. Re-billing and the per-tool windows are [crash-recovery.md](crash-recovery.md)'s. |
| `create-user-message` commits unrecorded | `user_message_id` set | The re-run inserts nothing |
| The persist transaction dies | No reply, no answer; the claim, the user row and what streamed remain | The retry persists |
| It commits unrecorded | `completed`, `answered` | The re-run returns the stored reply id |
| The run fails for good after the reply committed (delivery, `response/ready`) | `completed` | Fail reads `stale`: no cooldown, no "try again". Residual: batch targets undelivered and the idle timer unarmed. The wake was recorded with the reply. |
| The run fails for good before a reply | `failed`, rows `pending`, cooldown armed | One transaction, no wake: `user` rows deferred to the turn wait with its own for the user's next message, `scheduled` ones for the lapse wake ([After a failure](#after-a-failure)). A second report, or `write-cooldown` re-run after its commit, reads `stale` and arms nothing. |
| The run fails before admission | No turn | `not_found` arms the cooldown; a re-run can advance it twice until slice 4 keys that write. Residual: a report delayed past a later turn's completion arms one cooldown that nothing caused; it lapses or the next probe clears it. |
| The owner ends with no report, or its report's consumer fails | `open`, every wake deferred | The reconciler. Until it runs the conversation waits; the open-turn check shows it. |
| An abandoned turn's handler is still alive | `failed`, rows released | It stops at its next status read. Residual: it can finish a stream or a tool effect after the release. |
| An obsolete probe completes after a newer cooldown was armed | Cooldown kept | The clear names its epoch |
| An inbound commits after the admission's snapshot | `pending` | Its arrival event wakes it; deferred, it is in the open turn's `deferred_ids` |
| The settlement wake is published twice, or after newer turns | `wake_consumed` | The first admission spent it: `none` |
| `40001` three times in one step | As before the step | The step fails into the engine's retries |
| A later turn holds a failed turn's rows | A new turn, its own user row | Residual: a keyed tool effect of the failed turn repeats unless the call lands at the same coordinates with the same arguments |

### The reconciler

One, on the Temporal path, in slice 6: a Schedule that, every few minutes, reads the turns that hold the conversation (`open`, and slice 6's `paused`) and fails as `abandoned` each whose workflow the server reports closed or does not know. Fail, the release and the wake are one transaction, and the wake admits the turn's own and deferred rows, since `abandoned` arms no cooldown; the turn's child rows are deleted after it and independently of retention, by a scan of terminal turns that still have child rows, so a crash between the two is picked up. The closure rule reads the workflow, not the turn's age, so a healthy long turn is never closed; an activity of a terminated workflow can still be running, which is the residual above.

The Inngest function has no reconciler: an unreported owner there leaves its conversation deferred, on train builds that are never released.

## Steps

`load-inbound` becomes the admission step and returns its outcome; `in-cooldown-reply` is unchanged; `create-user-message`, `load-turn-transcript`, `llm-iter<N>` and `persist-new-messages` change as [What reads the turn](#what-reads-the-turn) says; `write-cooldown` runs Fail. Every outcome comes from a memo or from committed rows, so a replay plans the same steps.

## Backfill

Two `pnpm db:generate` passes with a `--custom` data migration between: the columns nullable, the fill, then NOT NULL and the CHECKs.

| Row | Becomes |
|-|-|
| `source = 'pipeline'` | `exempt` |
| At or below the greatest cursor of its conversation's chat assistant rows | `legacy` |
| Above it, or no chat reply | `pending` |

`legacy` says the classification was inferred from the cursor, with no turn on record. Two fixtures pin its ambiguity:

- **A hole.** A row allocated before a batched one and committed after its turn loaded: `legacy`, never answered. Ranges cannot tell it from a batched row.
- **Reply order against cursor order.** An overlap left the newest reply on a smaller cursor than an older reply's. The greatest cursor, not the newest reply's, keeps the higher answered inbound from being answered again.

## Rollout

**The cutover is the drain.** The change lands on the train, where no commit is deployed until the major ([orchestration-temporal.md](orchestration-temporal.md#on-the-train)), so no build admits by claims over runs that admitted by cursor, and the design carries no code for them. The major's first boot stops Inngest's work, migrates and re-arms from Postgres ([Cutover](orchestration-temporal.md#cutover-proposed)):

| At the stop | After the backfill | Then |
|-|-|-|
| Reply not committed | Rows `pending` | Re-armed within the cutover's bounds (the newest within an hour of the stop, and within 24 hours of the cutover) and answered by a new turn; what the old run streamed stands. A pending row outside the bounds waits for the conversation's next arrival. |
| Reply committed, the step recorded or not | Rows `legacy` | Not answered again. An interrupted delivery is not resumed; the transcript holds the reply. |

No `turns` row is open after the migration, so the re-arm needs no release.

1. **This design, on the Inngest function, ahead of slice 3**: schema, backfill, the store transitions and use cases, admission, the readers above, and the busy policy with `queue` and `hold`: `TURN_BUSY_POLICY` in the env schema, boot refusing a set `DEBOUNCE_RESUME_POLICY`, the `flush` emit deleted. The use cases are engine-neutral; the step wrappers are what slice 6 replaces. Landing it with slice 6 would put the fix behind that slice's design review and build slices 3 and 4 on the cursor. It rewrites, in the same PR:
   - debounce.md, crash-recovery.md, observation.md, agent-resilience.md, transport/overview.md, transport/response-routing.md, data-model.md, deploy.md's `DEBOUNCE_RESUME_POLICY` row, and the `agent/store/` row of store-pattern.md;
   - owed-events.md: the inventory and guard rows for the settlement wake to `[confirmed]`, `inbound/arrived`'s guard and Order without the cursor's `stale`;
   - orchestration-temporal.md: "Batch ownership stays where it is", the user row keyed on conversation and last inbound and shared across turns (with the `todo.md` entry), the `superseded` status and reason, `failTurn` releasing its rows, the sweeper keeping `turns` rows, and the cutover's "Inbounds past the batch cursor".
2. **Slice 3** writes its re-arm query over waiting rows and deletes `origin: maxwait` and its guard with the legacy timers.
3. **Slice 4** moves `recover-conversation` with Fail inside its keyed cooldown write, and adds the lapse wake ([After a failure](#after-a-failure)): the sleep and emit, `origin: cooldown_lapse` in `inbound/ready`'s schema, its admission branch.
4. **Slice 6** adds `paused`, its reasons and kinds and its child tables to `turns`, with `workflow_id` as `execution_key`. Its review settles what this design leaves to it: `paused` holds the conversation as `open` does (the unique index and the open-owner read cover both, and a paused turn keeps its claim); Fail runs in `failTurn` and `report-turn-failure`, arming the cooldown before the lane releases; the reconciler. The lane leaves `deferred` reachable only behind an unreconciled owner. It adds `interrupt` ([Interrupt](#interrupt-slice-6)), which answers that review's "whether a newer inbound supersedes a paused turn" under that policy.
5. **An open-turn check** in [liveness.md](liveness.md): the oldest waiting row with no open turn outside cooldown, and the oldest `open` turn.

## Testing

Integration tier, real Postgres with two connections:

- **Late-commit strand.** A inserts an inbound and stays open; B inserts and commits; a turn admits and completes on B's row; A commits; the next admission takes A's row. Written against `getUnbatchedInbound`, the red is the row never returned. Variants: two sessions, a boundary drain, a scheduled fire, a `pipeline` row excluded.
- **The conversation write**, each pair in both orders: two admissions (one turn, one `deferred`); a Defer and a Complete or Fail (the Defer lands first and the wake rule covers it, or the admission re-decides against no open turn); an admission and a cooldown write (the admission decides on the cooldown it re-reads). Each asserts the `40001` retry, and that the retry reads the last reply inside the transaction.

Unit tier, PGlite and `@inngest/test`:

- **Overlap.** A failed run's retry and a newer wake over a shared inbound: the wake defers and one answer is persisted per inbound. Red: both replies written in the window before the newer turn's user row commits.
- **Admission replay** after a lost result, with an inbound arrived since and with the turn failed since: the same ids.
- **Settlement wake.** Deferred rows are admitted after a Complete and after an `abandoned` Fail; an `internal` Fail records no wake and they stay `pending` until the next window wake, which admits them with the failed turn's, under each busy policy. A row that arrived after the deferral is left for its own window. A duplicate wake is `none`, also after the turn it admitted failed and released the rows. A wake that meets a cooldown is spent. Under `hold` Defer appends no `user` row, while a `scheduled` row and a second source class still drain after a Complete. An `abandoned` turn's own rows are woken.
- **Failure after the reply committed:** no cooldown, no notice, rows `answered`.
- **Wake authority.** A maxwait wake for an answered inbound during another's idle window: `stale`, in and out of cooldown. A window wake with a lower-id pending row: admitted, under `hold` too. Under `hold`, a held `user` row is not released by a `scheduled` row's wake, and a `scheduled` row arriving during a turn is admitted after it.
- **Busy policy config.** Boot refuses a set `DEBOUNCE_RESUME_POLICY` and names the mapped value; `TURN_BUSY_POLICY` accepts the closed values only.
- **Lapse wake** (slice 4). A scheduled row deferred behind a failed user turn, and one that arrived during the cooldown, are admitted at the lapse, and the failed turn's `user` rows stay `pending`. A failed scheduled turn's own rows are not. A wake whose epoch was cleared or replaced is `none`; one that meets an open turn defers; a duplicate after the admitted turn failed is `none`. Red, against the first build: the scheduled row stays `pending` past the lapse.
- **Interrupt** (slice 6, integration tier against the dev server). Each `requestTurnInterrupt` outcome; a turn stopped mid-stream, between iterations, between tool groups and while paused, leaving the rows and the transcript in the table above with valid tool-use pairing; a lost signal stopping the turn at its next iteration; Complete winning a race; Fail and the reconciler on a requested turn; a `scheduled` arrival and a `user` arrival over a `scheduled` turn never requesting.
- **Cooldown.** A wake in cooldown claims nothing and leaves the rows `pending`. A probe clears its own epoch and leaves a newer one.
- **Sources.** A user and a scheduled row pending under one wake: two turns, the second from the first's Complete, each routed by its class; after an `internal` Fail the second waits for the next window wake.
- **Readers.** Routing, the transcript row and the rejected-attachment marks for a batch below the last cursor and for two turn rows on one cursor; the idle check with a held and an unheld waiting row.
- **Transitions and CHECKs**, illegal ones and a count mismatch through raw SQL.
- **Backfill**: both fixtures, and the persist states at the stop.
- **Identity.** The run id the failure reconcile reports is the one `handle-message` admitted under.

## Decisions

- **A `turns` row** holds each turn's execution record, beside the rows' ownership.
- **One open turn per conversation.** New input reaches a running turn only through the [busy policy](#busy-policy).
- **On the train**, with the cutover as its drain.
- **One source class per batch**, replacing the mixed-batch slice of Turn Authority (`todo.md`): a fire and a user message get consecutive turns.
- **No cooldown and no "try again" for a failure after the reply committed**, changing that rule of agent-resilience.md.
- **Cutover loss accepted**: `legacy` holes, pending rows outside the re-arm bounds, replies whose delivery the stop interrupted.
- **Cooldown notice**: one per wake that reaches the cooldown step, as agent-resilience.md has it, best-effort, no ledger. A lapse wake sends none.
- **Abandonment**: a reconciler tick of a few minutes; no failed-attempt history, with `turns` rows kept past slice 6's sweep.

## Open questions

1. **The default busy policy at the major.** Recommendation: `queue`. `interrupt` discards the stream in flight and bills its tokens, and a person adding a detail mid-turn is served by the next turn; an operator who wants it sets it.
2. **Dropping `flush`** with no replacement, and boot refusing `DEBOUNCE_RESUME_POLICY`. Recommendation: both; `flush` saves at most one debounce period per leftover row.
3. **`interrupt` keeps the stopped turn's progress** in the transcript rather than releasing its rows for the next turn. Recommendation: keep it ([Interrupt](#interrupt-slice-6)).
4. **The lapse wake for `scheduled` rows only**, the failed turn's own excluded. Recommendation: adopt ([After a failure](#after-a-failure)).
