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
inbound_batch_status AS ENUM ('pending', 'claimed', 'answered', 'awaiting_input', 'legacy', 'exempt');
inbound_await_reason AS ENUM ('held', 'failed', 'cooldown');
inbound_messages.batch_status  inbound_batch_status NOT NULL   -- no default
inbound_messages.turn_id       UUID FK → turns                 -- set exactly in claimed, answered (CHECK)
inbound_messages.await_reason  inbound_await_reason            -- set exactly in awaiting_input (CHECK)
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
    claimed --> pending: fail (abandoned)
    claimed --> awaiting_input: fail (internal)
    pending --> awaiting_input: hold, park, fail (internal)
    awaiting_input --> pending: release
  }
  state "turn" as T {
    [*] --> open: admit
    open --> open: defer
    open --> completed: complete
    open --> failed: fail
  }
```

`answered`, `legacy`, `exempt`, `completed` and `failed` are terminal. An `awaiting_input` row waits for the user's next message, and only fresh user input releases it. Slice 6 adds `paused` ([Rollout](#rollout)) and `interrupted` ([Interrupt](#interrupt-slice-6-proposed)).

| Transition | By | Guard | Writes, in one transaction |
|-|-|-|-|
| — → `pending` / `exempt` | `persistInbound`, by `source` | The CHECK | The row |
| **Admit**: — → `open`; `pending` → `claimed` | The admission step | The [admission](#admission) decision. Then `UPDATE … WHERE id = ANY($ids) AND batch_status = 'pending'`. | The turn with `inbound_ids`, `batch_source`, the probed epoch, and as `deferred_ids` the authorised rows of the other source class; `turn_id` on each row |
| **Defer**: `open` → `open` | The admission step, for a wake that finds a turn open | `WHERE id = $1 AND status = 'open'` | The wake's authorised rows appended to `deferred_ids` |
| **Complete**: `open` → `completed`; `claimed` → `answered` | The persist step | `WHERE id = $1 AND status = 'open'`, then the rows `WHERE turn_id = $1 AND batch_status = 'claimed'` | The reply rows, `reply_message_id`, the cooldown cleared `WHERE` its `lastErroredAt` is the probed one, the wake |
| **Fail**: `open` → `failed`; `claimed` → `awaiting_input` (`internal`) or `pending` (`abandoned`) | `recover-conversation` for a reported run (`internal`); the [reconciler](#the-reconciler) for an owner that ended with no report (`abandoned`) | `WHERE execution_key = $1 AND status = 'open'` | `failure_kind`, `turn_id` to NULL on its rows. `internal`: its rows and the still-`pending` `user` rows among its `deferred_ids` to `awaiting_input` (`failed`), the cooldown armed. `abandoned`: the wake. |
| **Hold**: `pending` → `awaiting_input` (`held`) | Under `hold`: `hold-arrival`, an unlaned function on the row's `inbound/arrived`; and admission's Defer | The conversation write and an open `user` turn T, then `WHERE id = ANY($ids) AND batch_status = 'pending' AND source = 'user' AND id > T.id` | `batch_status`, `await_reason` |
| **Park**: `pending` → `awaiting_input` (`cooldown`) | Admission of a window wake whose trigger is a `user` row, at the cooldown step | `WHERE id = ANY($ids) AND batch_status = 'pending' AND source = 'user'` | `batch_status`, `await_reason`; the notice follows |
| **Release**: `awaiting_input` → `pending` | Admission of a window wake that authorises a `pending` `user` row | `WHERE conversation_id = $1 AND batch_status = 'awaiting_input'` | `await_reason` to NULL; the rows join the wake's authority |

Illegal: every other transition, including `pending` → `answered` and any out of a terminal state. Each is a `tx`-first store method returning `transitioned`, `stale` with the status found, or `not_found`, one use-case file each, matched with `.exhaustive()` ([state-machines.md](../.agents/rules/state-machines.md)). For Admit, Complete and Fail, a row count that differs from the ids named is an invariant violation and throws; Hold, Park and Release filter, and return the rows they moved.

**The conversation write.** Every admission whatever its outcome, and every Complete and Fail, begins with an `UPDATE` of its `conversations` row with a no-op SET of a non-key column, so the lock is `FOR NO KEY UPDATE` and an inbound insert's foreign-key check does not wait on it. Two of them overlapping conflict on that row: the later fails `40001`, and the transactor re-runs it on a snapshot that holds the other's commit. Every input of the decision is read after that write, inside the transaction: the turn by execution key, the last reply, the pending rows, the open turn, the cooldown. None comes from a step memoized earlier (`last-assistant` keeps its other readers, `admit-turn.ts:91-96`). The cooldown's own writers update the same row. An inbound's insert does not take the write: a row that commits during an admission stays `pending` and has its own arrival event.

**Lock order:** the `conversations` row, the `turns` row, then inbound rows in id order. The transactor retries `40001` and not a deadlock.

## Admission

One step, one transaction, explicit outcomes. "May this wake start a turn" is decided before "which rows it takes".

1. **Replay.** A `turns` row with this execution key: `admitted` with its recorded `inbound_ids` and probed epoch, whatever its rows hold since.
2. **Authority**: the rows this wake may admit.
   - A settlement wake names a settled turn: the still-`pending` rows among that turn's `deferred_ids`, and for an `abandoned` turn among its `inbound_ids` too, while the turn's `wake_consumed` is false. The admission sets `wake_consumed` in its transaction whatever its outcome, so the authority is used once: a duplicate finds it spent, even after a turn it admitted failed and released the rows.
   - A lapse wake (`origin: cooldown_lapse`, from slice 4): the rows [After a failure](#after-a-failure) names.
   - Any other wake (`origin` `window`: the router, the idle timer and `routeInbound`'s direct emit; `maxwait`): every pending chat row, after the time guards; and if one of them is a `user` row, fresh input, every `awaiting_input` row of the conversation too, moved by Release when the wake Defers or Admits (step 3 or 5), never when it meets the cooldown. No other wake reads `awaiting_input` rows. Residual: a row that commits during an open window, or a lower-id row committing late, can be taken before its own window fires; it is answered early, with its neighbours, and its own wake finds nothing. A trigger id bounds allocation order, not what a window saw, so bounding authority by it would not remove this and would leave a late row to a second wake. A maxwait wake whose own inbound is not `pending` is `stale`, since a maxwait timer fires with the inbound that started it while a newer inbound sits in its idle window (`src/agent/debounce/fire-debounce-timer.ts:39-42`).
   - No authorised row: `none`. A duplicate or late settlement wake ends here.
3. **Open owner.** A turn is open: Defer, `deferred`. Under `hold`, over a `user` turn, Defer first runs Hold, which takes the `user` rows sent after the turn's claim; Release follows only if a `pending` `user` row is left.
4. **Cooldown**, against the step's clock. Open: `cooldown`, no claim. A window wake whose trigger is a `user` row Parks its `pending` `user` rows and sends the notice: the user was told to try again, so only their next message admits them. Other rows stay `pending`.
5. **Admit** the authorised rows of the oldest one's source class (`user` or `scheduled`) as `batch_source`, recording an elapsed cooldown as the probed epoch. Authorised rows of the other class go to the turn's `deferred_ids` under every busy policy: the wake that qualified covers them. A batch is one class, so routing reads `batch_source` and the mixed-batch throw in `routingKindOf` (`src/agent/handle-message/inbound-batch.ts:50-61`) goes.

A skip writes no `turns` row; its lost result is decided again. A batch has no row cap: it is what one person sent while a turn or a cooldown ran, and compaction bounds the request.

**The wake.** Complete with `deferred_ids` not empty, and Fail as `abandoned`, record one owed `inbound/ready` (`origin: settlement`, the turn's id, event id `turn-settled-<turnId>`) in the settling transaction: the use case emits from within, for the turn and for the reconciler ([owed-events.md](owed-events.md)). A settlement wake admits at most one turn, whose own settlement wakes what it left; the chain ends when no authorised row is `pending`. An `internal` Fail records no wake, under every busy policy: its own rows and its deferred `user` rows go to `awaiting_input` for the user's next message, and from slice 4 the cooldown's lapse wakes its deferred `scheduled` ones ([After a failure](#after-a-failure)). `abandoned` is the exception because it arms no cooldown and nothing told the user: its wake admits the turn's own and deferred rows.

**The cooldown notice** is best-effort, one per window wake that reaches step 4 and whose trigger is a `user` row: one per user debounce batch, as [agent-resilience.md](agent-resilience.md#in-cooldown-reply-confirmed) has it. The predicate is read from the wake's trigger, not from the rows, so a wake a fire triggered sends none even when it authorises an older pending `user` row. Settlement and lapse wakes send none. Residuals: a repeat when the notify step's result is lost, and a lost notice when the send fails.

**A waiting row** is a `pending` or `claimed` chat inbound: something owes it a turn. An `awaiting_input` row is not one; it waits for the user. The idle check and the cutover re-arm read waiting rows.

### Hold

Under `hold`, a `user` row sent while a `user` turn is open is held: Hold moves it to `awaiting_input` when its arrival is processed, by `hold-arrival` (`inbound/arrived` reaches every committed row, [owed-events.md](owed-events.md)), or by a Defer that meets the turn first. "Sent while open" is `id > turns.id`, the claim's UUIDv7: a row allocated before the claim and committed after it (the late-commit strand) stays `pending` and is answered. The decision is recorded once, on the row, and never read from the last reply. A held row is released by the next window wake that authorises a `pending` `user` row, with everything else waiting. If the turn fails, Fail parks its rows with the held ones, and the same fresh input releases them all.

Residual: an arrival processed after the turn settled (a relayed `inbound/arrived`, or Hold racing Complete, which the conversation write orders) finds no open turn; the row stays `pending` and is answered as under `queue`.

## Busy policy

What happens to a chat inbound that commits while a turn holds its conversation. One setting, `TURN_BUSY_POLICY`, with closed values:

| Value | A `user` row that arrives while a `user` turn is open | Ships |
|-|-|-|
| `queue` (default) | Answered by the next turn once the open one settles: its wake runs behind the turn (the concurrency key, then the lane), or Defers to it and the settlement wakes it | First build |
| `hold` | Held for the user's next input: `awaiting_input` from its arrival, released with the next message the user sends | First build |
| `interrupt` | Asks the open turn to stop at its next safe point; the next turn answers it, with the stopped turn's progress in its history ([Interrupt](#interrupt-slice-6-proposed)) | Slice 6 |

The policy governs `user` rows over a `user` turn. Everything else queues under every value: a `scheduled` row, because a fire is not the user changing their mind and no input of theirs would release a held one; a `user` row behind a `scheduled` turn, because a batch is one class and a briefing is not superseded by chat; any row behind a pipeline stage, which holds the lane and is no turn.

It replaces debounce's resume policy (`DEBOUNCE_RESUME_POLICY`): `debounce` is `queue`, `await_input` is `hold`. `flush` has no counterpart and maps to `queue`: rows whose window fired during a turn are admitted as soon as it settles, by their queued wake or the settlement wake, and a row still inside its own window waits for it, which is what the window is for. The major removes `DEBOUNCE_RESUME_POLICY`; boot refuses it when set and names the replacement for each old value (`debounce` → `queue`, `await_input` → `hold`, `flush` → `queue`), so an operator who chose `await_input` is not moved to `queue` unnoticed. `interrupt` is a value from the first build, and boot refuses it until slice 6. Of the common double-texting strategies, `queue` is enqueue and `interrupt` is interrupt; reject (refuse the message) and rollback (discard the running turn and its input) have no place here, since a chat message can't be refused and the first message must not be lost.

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
      (msg2 held on arrival at t=5) → msg2's wake: nothing pending → none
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
t=30  T1 fails → failure notice; cooldown 60 s; msg1 → awaiting_input
      → msg2's wake meets the cooldown → in-cooldown reply ("try once more in ~1 minute"), msg2 parked;
        or, if it ran before the failure was recorded, msg2 was deferred to T1 and the Fail parks it
t=120 msg3 → its wake releases msg1 + msg2 → T2 claims all three → one reply
```

Nothing answers msg1 and msg2 until the user writes again, as [agent-resilience.md](agent-resilience.md#in-cooldown-reply-confirmed) has it: the user was told, and an automatic retry would spend tokens on a failure nobody is watching. A scheduled fire is not left so ([After a failure](#after-a-failure)).

### After a failure

An `internal` Fail releases the turn's rows and arms the cooldown, and the user has the failure notice. The rows waiting on the conversation then split by class:

- **`awaiting_input`**: the failed turn's own rows, `user` and `scheduled` alike, its deferred `user` rows, and the `user` rows whose wake met the cooldown. The user's next message releases them; nothing else does.
- **`pending` `scheduled` rows**, deferred to the failed turn or arriving during the cooldown, are woken when the cooldown lapses. A fire is never retried by the cooldown its own failure armed, and two failing fires can't take turns across epochs: each is `awaiting_input` once its turn fails. Residual: on a quiet conversation a failed fire waits until the user writes.

**The lapse wake.** From slice 4, `recover-conversation` runs Fail inside its keyed cooldown write, which returns the epoch (`lastErroredAt`) and the lapse time. The workflow sleeps until the lapse, then runs a local activity, `lapseRemaining`, that reads the conversation's cooldown against the same clock admission uses: `remaining` with a duration re-arms the sleep, `superseded` (a newer epoch) ends the workflow, and `lapsed` or `cleared` lets it emit. A check out of attempts is caught as its designed failure channel and the workflow emits anyway: admission is the authority on the cooldown. It emits `inbound/ready` with `origin: cooldown_lapse` and the epoch, under event id `cooldown-lapse-<conversationId>-<epoch>`, through the `emit` activity.

Admission authorises, for a lapse wake, the conversation's `pending` `scheduled` rows, while the cooldown is cleared or still holds the wake's epoch; a newer epoch makes it `none`, since that epoch's own lapse wake covers the same rows. A cleared cooldown is accepted because a user probe that completes before the wake runs clears it, and so does `/repair`, `/model` or `/profile`; the wake still owns the scheduled rows the clearing turn never held. Authority is consumed on the rows, not on the wake: admission claims them in its transaction, and a duplicate finds them `claimed`, `answered`, or `awaiting_input` after a failure. There is no turn row on which to keep a flag like `wake_consumed`, and none is needed: a duplicate after the cooldown cleared can admit scheduled rows committed since, which is harmless, since they are `pending` and their own window wake would admit them. A lapse wake sends no in-cooldown reply, and the turn it admits probes the cooldown as any turn does.

*Rejected:*

- *Waiting for the next window wake*: a fire that lands in a cooldown, or behind a failed user turn, waits until the user writes, which can be hours.
- *The lapse wakes every row deferred to the failed turn*: a deferred `user` row would be answered without the failed turn's own rows, which stay pending for the user, so the reply to msg2 would not know msg1; admitting those too is the automatic retry the cooldown exists to prevent.
- *Excluding only the failed turn's own rows*: fires A and B would be retried in turn across epochs, each failure's lapse admitting the other.
- *A delayed owed event* (a `not_before` on `owed_events`): new relay semantics in a `[confirmed]` table for one wake, where the workflow that writes the cooldown can hold a server timer.

| Crash or race | State left | Why it is safe, or the residual |
|-|-|-|
| `recover-conversation` dies during the sleep, or a deploy lands | Timer pending | The timer is the server's; the workflow resumes and checks again. |
| The cooldown write commits, its result is lost | Cooldown armed once | The keyed write returns the same epoch on retry. |
| The server's timer fires before cogmo's clock sees the lapse | `remaining` | The workflow sleeps the remainder; admission never meets its own epoch still open. |
| The emit is retried, or the wake delivered twice | Rows `claimed`, `answered`, or `awaiting_input` | The rows carry the consumption; a newer epoch makes it `none`. |
| A user probe completes and clears the cooldown before the wake | Cooldown cleared | The wake admits the eligible scheduled rows. |
| The wake meets an open turn | `deferred` | Its rows join that turn's `deferred_ids` and settle with it; if that turn fails `internal`, deferred `scheduled` rows stay `pending` and that epoch's lapse wakes them. |
| Two scheduled fires fail in alternation | Both `awaiting_input` | Neither is woken again automatically; both wait for the user's next message. |
| Admission's clock is behind `lapseRemaining`'s | `cooldown`, nothing claimed, no notice | Residual: needs a clock stepping back; the rows wait for the next window wake. |
| `lapseRemaining` out of attempts (a database outage) | The wake emitted unchecked | An early wake meets the cooldown as `cooldown`, claims nothing and sends nothing. Residual: the rows wait for the next window wake. |
| A cooldown armed before the cutover | `pending` | Residual: no lapse wake; the next window wake admits them. |

### Interrupt (slice 6) `[proposed]`

`interrupt` stops a running `user` turn so the next turn answers newer input. A running Inngest function can't be told to stop, so it executes from slice 6, when the turn is a workflow that can be signalled; its full state machine is reviewed with that slice. Decided here:

- **One owner throughout.** The stopped turn settles before the next one opens; nothing takes its rows while it runs.
- **Two stops.** Before the turn's user row exists, nothing was written or shown, so the turn releases its rows and the next turn admits them with the arrival. After it, the turn settles `interrupted` and keeps its progress: its rows are `answered`, and what it sent, received and streamed stays in the transcript, so the model sees what the user read and no tool effect repeats. *Rejected: releasing after the user row*, which would put the words in two user rows and repeat effects wherever the new batch moves a call's coordinates.
- **`scheduled` rows neither interrupt nor are interrupted.** A fire is not the user changing their mind, and a batch is one class.
- **The request is unlaned, and Postgres decides.** A function on the window's wake records the request on the open turn in one transaction behind the conversation write; the turn checks that record at its own durable points, and a signal only shortens the wait. A stopped turn does not touch the cooldown.
- **One request per wake.** The request and its target turn are recorded against the wake's event id, so a replay or a delayed retry returns the recorded answer and never targets a newer turn.

**What the first build reserves:** `interrupt` as a policy value boot refuses, `batch_source`, and the per-state CHECKs written as status lists. **What slice 6 alters** beyond new enum values (`interrupted` on turns and iterations): the CHECK lists widen; the owner index and the open-owner read cover `paused`; every reader of a terminal turn gains an `interrupted` arm (persist's re-run, the failure notice, reply routing, the rejected-attachment marks, the Observer); the settlement wake's authority covers a released turn's own rows. No first-build transition's guard or writes change.

**Slice 6 must settle:**

1. **Interrupt authority from window membership.** A record of which rows a window saw when it fired. A trigger id bounds allocation order, not membership, so without it a lower-id row committing late could let a scheduled row's wake stop a user turn.
2. **A durable tool-start marker**, written before the handler runs, so a call retried after an interrupt is never recorded as not started when its effect committed.
3. **The kept transcript**: exactly the blocks sent and received, a repair's synthetic messages included; one result per tool call, adjacent to its group, a synthetic error only for a call the marker proves never started; then one row with the streamed fragment and the closing text. Append-only storage does not by itself keep the provider prefix byte-identical across a compaction; the contract must say what the next turn's request is.
4. **Release**: the reply checks that keep a released turn from persisting, the settlement wake's authority over its own rows, and the Defer and Fail guards once `paused` exists.
5. The closing copy, cancellation inside the activities, and the activity budgets.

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
| Idle check, cutover re-arm | Waiting rows. `awaiting_input` rows don't count: a conversation where only they remain is idle, and the re-arm leaves them for the user. |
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
| The run fails for good before a reply | `failed`, its rows and deferred `user` rows `awaiting_input`, cooldown armed | One transaction, no wake: they wait for the user's next message; deferred `scheduled` rows stay `pending` for the lapse wake ([After a failure](#after-a-failure)). A second report, or `write-cooldown` re-run after its commit, reads `stale` and arms nothing. |
| The run fails before admission | No turn | `not_found` arms the cooldown; a re-run can advance it twice until slice 4 keys that write. Residual: a report delayed past a later turn's completion arms one cooldown that nothing caused; it lapses or the next probe clears it. |
| The owner ends with no report, or its report's consumer fails | `open`, every wake deferred | The reconciler. Until it runs the conversation waits; the open-turn check shows it. |
| An abandoned turn's handler is still alive | `failed`, rows released | It stops at its next status read. Residual: it can finish a stream or a tool effect after the release. |
| An obsolete probe completes after a newer cooldown was armed | Cooldown kept | The clear names its epoch |
| An inbound commits after the admission's snapshot | `pending` | Its arrival event wakes it; deferred, it is in the open turn's `deferred_ids` |
| Hold commits, its result lost | `awaiting_input` | The re-run moves nothing. |
| Hold and Complete race | One serial order | The conversation write: Hold first holds the row; Complete first leaves no open turn, and the row stays `pending` and is answered ([Hold](#hold) residual). |
| Park commits, the step's result lost | Rows `awaiting_input` | Re-decided: nothing `pending` is left, so `none`, and no second notice. |
| Release and Admit, or Release and Defer | One transaction | Either both commit or neither; a re-run finds the rows `claimed` or deferred. |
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
| Above it, or no chat reply | `pending`, including a row `await_input` held at the stop: the re-arm may answer it |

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

1. **This design, on the Inngest function, ahead of slice 3**: schema, backfill, the store transitions and use cases, admission, the readers above, `awaiting_input` with Hold, Park and Release, `hold-arrival`, and the busy policy with `queue` and `hold`: `TURN_BUSY_POLICY` in the env schema with `interrupt` reserved and refused, boot refusing a set `DEBOUNCE_RESUME_POLICY` with each old value's replacement, the `flush` emit deleted. The use cases are engine-neutral; the step wrappers are what slice 6 replaces. Landing it with slice 6 would put the fix behind that slice's design review and build slices 3 and 4 on the cursor. It rewrites, in the same PR:
   - debounce.md, crash-recovery.md, observation.md, agent-resilience.md, transport/overview.md, transport/response-routing.md, data-model.md, deploy.md's `DEBOUNCE_RESUME_POLICY` row, and the `agent/store/` row of store-pattern.md;
   - owed-events.md: the inventory and guard rows for the settlement wake to `[confirmed]`, `inbound/arrived`'s guard and Order without the cursor's `stale`, with `hold-arrival` as a consumer whose guard is Hold's conditional UPDATE;
   - orchestration-temporal.md: "Batch ownership stays where it is", the user row keyed on conversation and last inbound and shared across turns (with the `todo.md` entry), the `superseded` status and reason, `failTurn` releasing its rows, the sweeper keeping `turns` rows, and the cutover's "Inbounds past the batch cursor".
2. **Slice 3** writes its re-arm query over waiting rows and deletes `origin: maxwait` and its guard with the legacy timers.
3. **Slice 4** moves `recover-conversation` with Fail inside its keyed cooldown write, and adds the lapse wake ([After a failure](#after-a-failure)): the sleep, `lapseRemaining` and the emit, `origin: cooldown_lapse` in `inbound/ready`'s schema, its admission branch.
4. **Slice 6** adds `paused`, its reasons and kinds and its child tables to `turns`, with `workflow_id` as `execution_key`. Its review settles what this design leaves to it: `paused` holds the conversation as `open` does (the unique index and the open-owner read cover both, and a paused turn keeps its claim); Fail runs in `failTurn` and `report-turn-failure`, arming the cooldown before the lane releases; the reconciler. The lane leaves `deferred` reachable only behind an unreconciled owner. It adds `interrupt` ([Interrupt](#interrupt-slice-6-proposed)), settling that section's list, and lifts boot's refusal of the value; under that policy it answers that review's "whether a newer inbound supersedes a paused turn".
5. **An open-turn check** in [liveness.md](liveness.md): the oldest waiting row with no open turn outside cooldown, and the oldest `open` turn.

## Testing

Integration tier, real Postgres with two connections:

- **Late-commit strand.** A inserts an inbound and stays open; B inserts and commits; a turn admits and completes on B's row; A commits; the next admission takes A's row. Written against `getUnbatchedInbound`, the red is the row never returned. Variants: two sessions, a boundary drain, a scheduled fire, a `pipeline` row excluded.
- **The conversation write**, each pair in both orders: two admissions (one turn, one `deferred`); a Defer and a Complete or Fail (the Defer lands first and the wake rule covers it, or the admission re-decides against no open turn); an admission and a cooldown write (the admission decides on the cooldown it re-reads). Each asserts the `40001` retry, and that the retry reads the last reply inside the transaction.

Unit tier, PGlite and `@inngest/test`:

- **Overlap.** A failed run's retry and a newer wake over a shared inbound: the wake defers and one answer is persisted per inbound. Red: both replies written in the window before the newer turn's user row commits.
- **Admission replay** after a lost result, with an inbound arrived since and with the turn failed since: the same ids.
- **Settlement wake.** Deferred rows are admitted after a Complete and after an `abandoned` Fail, whose own rows return to `pending` and are woken too. An `internal` Fail records no wake. A row that arrived after the deferral is left for its own window. A duplicate wake is `none`, also after the turn it admitted failed and released the rows. A wake that meets a cooldown is spent. A second source class still drains after a Complete.
- **Failure after the reply committed:** no cooldown, no notice, rows `answered`.
- **Wake authority.** A maxwait wake for an answered inbound during another's idle window: `stale`, in and out of cooldown. A window wake with a lower-id pending row: admitted, under `hold` too. A row committed during an open window is taken early, and its own wake then finds nothing.
- **Hold.** Under `hold`: a `user` row sent during a `user` turn is `awaiting_input` (`held`) from its arrival, and from a Defer when `hold-arrival` has not run; it is released by the next wake authorising a `pending` `user` row, never by a fire's, settlement or lapse wake; a late-commit row allocated before the claim stays `pending` and is answered; a `user` row sent during a `scheduled` turn is answered after it, and a scheduled reply between U1's turn and its release doesn't release it (red against `admit-turn.ts`'s guard for both); an arrival processed after the turn settled is answered.
- **Failure parking.** After an `internal` Fail: its rows and deferred `user` rows are `awaiting_input` (`failed`), deferred `scheduled` rows `pending`; a fire's window wake after the lapse admits only `scheduled` rows (red: today it re-batches the failed user rows); a `user`-triggered wake in cooldown Parks its rows and sends one notice; the user's next message after the lapse releases everything as one batch, `scheduled` first.
- **Busy policy config.** Boot refuses a set `DEBOUNCE_RESUME_POLICY`, naming the replacement for each of `debounce`, `await_input` and `flush`, and refuses `TURN_BUSY_POLICY=interrupt` before slice 6.
- **Lapse wake** (slice 4). A scheduled row deferred behind a failed user turn, and one that arrived during the cooldown, are admitted at the lapse; the failed turn's rows stay `awaiting_input`. Fires A and B each failing once are never woken again automatically. A user probe that clears the cooldown first: the wake still admits the scheduled rows. An early timer re-arms on `remaining`; `lapseRemaining` out of attempts emits anyway, and an early wake is `cooldown`; a newer epoch is `none`; a duplicate after the admitted turn failed admits nothing. Red, against the first build: the scheduled row stays `pending` past the lapse.
- **Cooldown notice.** A wake triggered by a `user` row in cooldown sends one; a fire's wake that authorises an older pending `user` row sends none; settlement and lapse wakes send none.
- **Interrupt** is tested with slice 6, against the state machine its review settles.
- **Cooldown.** A wake in cooldown claims nothing; a fire's wake leaves the rows `pending`. A probe clears its own epoch and leaves a newer one.
- **Sources.** A user and a scheduled row pending under one wake: two turns, the second from the first's Complete, each routed by its class; after an `internal` Fail the failed class is `awaiting_input` and a deferred `scheduled` row waits for the lapse.
- **Readers.** Routing, the transcript row and the rejected-attachment marks for a batch below the last cursor and for two turn rows on one cursor; the idle check and the re-arm with an `awaiting_input` row and a waiting row.
- **Transitions and CHECKs**, illegal ones (an `awaiting_input` row with a `turn_id` or no `await_reason`) and a count mismatch through raw SQL.
- **Backfill**: both fixtures, and the persist states at the stop.
- **Identity.** The run id the failure reconcile reports is the one `handle-message` admitted under.

## Decisions

- **A `turns` row** holds each turn's execution record, beside the rows' ownership.
- **One open turn per conversation.** New input reaches a running turn only through the [busy policy](#busy-policy).
- **On the train**, with the cutover as its drain.
- **One source class per batch**, replacing the mixed-batch slice of Turn Authority (`todo.md`): a fire and a user message get consecutive turns.
- **No cooldown and no "try again" for a failure after the reply committed**, changing that rule of agent-resilience.md.
- **Cutover loss accepted**: `legacy` holes, pending rows outside the re-arm bounds, replies whose delivery the stop interrupted.
- **Cooldown notice**: one per window wake a `user` row triggered that meets the cooldown, as agent-resilience.md has it, best-effort, no ledger. Settlement and lapse wakes send none.
- **Abandonment**: a reconciler tick of a few minutes; no failed-attempt history, with `turns` rows kept past slice 6's sweep.

## Open questions

1. **The default busy policy at the major.** Recommendation: `queue`. `interrupt` discards the stream in flight and bills its tokens, and a person adding a detail mid-turn is served by the next turn; an operator who wants it sets it.
2. **Dropping `flush`** with no replacement, and boot refusing `DEBOUNCE_RESUME_POLICY`. Recommendation: both; `flush` saves at most one debounce period per leftover row.
3. **The interrupt outline's decisions**: one owner; release before the user row, keep progress after it; `scheduled` rows neither interrupt nor are interrupted; an unlaned request recorded per wake, Postgres deciding. Recommendation: adopt, with the full state machine reviewed in slice 6 ([Interrupt](#interrupt-slice-6-proposed)).
4. **`awaiting_input` and the lapse wake**: a failed turn's rows, user and scheduled, and the user rows that met the cooldown wait for the user's next message; the lapse wakes only `pending` scheduled rows, so a failed fire on a quiet conversation waits until the user writes. Recommendation: adopt ([After a failure](#after-a-failure)).
