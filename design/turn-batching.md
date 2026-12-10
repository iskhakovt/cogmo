# Turn Batching `[confirmed]`

Which inbound messages a chat turn consumes, which turn owns them, and what wakes the rest. The debounce paths are in [transport/debounce.md](transport/debounce.md), the turn's durability map in [crash-recovery.md](crash-recovery.md), the Observer's turn unit in [observation.md](observation.md). Paths are relative to `apps/server/`.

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

**Chosen: (a)**, as two records:

- **Inbound rows hold current ownership and settlement.**
- **A `turns` row per admitted turn holds the execution record**: the key, the status, the admitted ids (immutable) and the user and reply row ids. Slice 6 extends it ([turn-workflow.md → Storage](turn-workflow.md#storage)).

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
turn_failure_kind AS ENUM ('internal', 'abandoned', 'rows_deleted');
turn_batch_source AS ENUM ('user', 'scheduled');
turn_settlement_wake AS ENUM ('none', 'owed', 'consumed');
turns (
  id, created_at,
  execution_key          TEXT NOT NULL UNIQUE,
  conversation_id        UUID FK NOT NULL,
  status                 turn_status NOT NULL,
  batch_source           turn_batch_source NOT NULL, -- the class of every admitted row; never updated
  failure_kind           turn_failure_kind,       -- set exactly in failed (CHECK)
  inbound_ids            UUID[] NOT NULL,         -- cardinality > 0 (CHECK); never updated
  deferred_ids           UUID[] NOT NULL,         -- rows other wakes authorised while this turn was open; may be empty
  settlement_wake        turn_settlement_wake NOT NULL, -- owed exactly when a settlement wake was recorded (CHECK)
  probed_cooldown_epoch  TEXT,                    -- cooldown_state.lastErroredAt of the elapsed cooldown the turn probes
  user_message_id        UUID FK → messages,      -- NULL until the user row is written; set in completed (CHECK)
  reply_message_id       UUID FK → messages       -- set exactly in completed (CHECK)
)
UNIQUE INDEX uq_turns_open (conversation_id) WHERE status = 'open'
CHECK ((settlement_wake <> 'none') = ((status IN ('completed') AND cardinality(deferred_ids) > 0)
                                      OR (status IN ('failed') AND failure_kind = 'abandoned')))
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
  state "settlement wake" as W {
    [*] --> none: admit
    none --> owed: complete with deferred rows, or (slice 6) fail abandoned
    owed --> consumed: consume
    owed --> redriven: (slice 6) the reconciler's re-drive
    redriven --> consumed: consume
    none --> consumed: (slice 6) the settlement backfill, a failed turn with deferred rows
  }
```

`answered`, `legacy`, `exempt`, `completed`, `failed` and `consumed` are terminal; a terminal turn's `settlement_wake` is `none` or moves once, `owed` → `consumed`; from slice 6 it may pass through `redriven` on the way, and a pre-slice-6 failed row moves `none` → `consumed` once, in the backfill. Slice 6 adds `paused` ([Rollout](#rollout)) and `interrupted` ([Interrupt](#interrupt-slice-6-proposed)).

| Transition | By | Guard | Writes, in one transaction |
|-|-|-|-|
| — → `pending` / `exempt` | `persistInbound`, by `source` | The CHECK | The row |
| — → `legacy` | The [backfill](#backfill)'s data migration, once | The row's place against the greatest cursor | `batch_status`; no `turn_id` |
| **Admit**: — → `open`; `pending` → `claimed` | The admission step | The [admission](#admission) decision. Then `UPDATE … WHERE id = ANY($ids) AND batch_status = 'pending'`. | The turn with `inbound_ids`, `batch_source`, the probed epoch, `settlement_wake = 'none'`, and as `deferred_ids` the authorised rows of the other source class; `turn_id` on each row |
| **Defer**: `open` → `open` | The admission step, for a wake that finds a turn open; from slice 6 also `routeWake`, for a window wake that finds a turn held ([turn-workflow.md → Routing a wake](turn-workflow.md#routing-a-wake)) | `WHERE id = $1 AND status = 'open'`; from slice 6 `status IN ('open', 'paused')` | The wake's authorised rows appended to `deferred_ids` |
| **Complete**: `open` → `completed`; `claimed` → `answered` | The persist step | `WHERE id = $1 AND status = 'open'`, then the rows `WHERE turn_id = $1 AND batch_status = 'claimed'` | The reply rows, `reply_message_id`, the cooldown cleared `WHERE` its `lastErroredAt` is the probed one; when `deferred_ids` is not empty, the wake and `settlement_wake = 'owed'` |
| **Fail**: `open` → `failed`; `claimed` → `pending` | `recover-conversation` for a reported run (`internal`), which slice 6 replaces with the turn workflow's own Fail and the lane report ([turn-workflow.md](turn-workflow.md#failure-exit-and-cooldown-ordering)); `admitWake`'s replay for a turn whose rows are all deleted (`rows_deleted`); from slice 6, the [reconciler](#the-reconciler-proposed) for an owner that ended with no report (`abandoned`) | `WHERE execution_key = $1 AND status = 'open'`; from slice 6 `status IN ('open', 'paused')` | `failure_kind`, `turn_id` to NULL on its rows, the cooldown armed (`internal` only; slice 6's kinds per [turn-workflow.md → Storage](turn-workflow.md#turns-what-slice-6-adds)), the wake and `settlement_wake = 'owed'` (`abandoned` only; from slice 6 every Fail with `deferred_ids`, and `abandoned` and `released` always) |
| **Consume**: `settlement_wake` `owed` → `consumed` on a terminal turn | The admission step, for the settlement wake naming the turn, whatever the admission's outcome | `WHERE id = $1 AND settlement_wake = 'owed'`; from slice 6 `IN ('owed', 'redriven')` | `settlement_wake`; `status` is untouched |
| **Re-drive** (slice 6): `settlement_wake` `owed` → `redriven` | The [reconciler](#the-reconciler-proposed), for a wake no admission consumed | `WHERE id = $1 AND settlement_wake = 'owed'` | `settlement_wake`; the owed wake `turn-settled-<turnId>:redrive` |
| **Settlement backfill** (slice 6): `settlement_wake` `none` → `consumed` on a `failed` turn with deferred ids | Slice 6's migration, once, between dropping and adding `chk_turns_settlement_wake` ([turn-workflow.md → Storage](turn-workflow.md#turns-what-slice-6-adds)) | `status = 'failed' AND settlement_wake = 'none' AND cardinality(deferred_ids) > 0` | `settlement_wake` |

Illegal: every other transition, including `pending` → `answered`, any change of a terminal turn's `status`, and any write to a terminal turn but Consume, Re-drive and the backfill. Each is a `tx`-first store method returning `transitioned`, `stale` with the status found, or `not_found`, one use-case file each, matched with `.exhaustive()` ([state-machines.md](../.agents/rules/state-machines.md)). A write over named inbound ids whose row count differs from the named rows that still exist is an invariant violation and throws; a named row may be gone, since removing a channel or a reset deletes inbound rows whatever their status, and every transition and reader works on the rows that are left; a guarded turn write that matches no row is `stale` where the turn exists and `not_found` where it doesn't.

**The conversation write.** Every admission whatever its outcome, and every Complete and Fail, begins with an `UPDATE` of its `conversations` row with a no-op SET of a non-key column, so the lock is `FOR NO KEY UPDATE` and an inbound insert's foreign-key check does not wait on it. Two of them overlapping conflict on that row: the later fails `40001`, and the transactor re-runs it on a snapshot that holds the other's commit. Every input of the decision is read after that write, inside the transaction: the turn by execution key, the last reply, the pending rows, the open turn, the cooldown. None comes from a step memoized earlier (`last-assistant` keeps its other readers, `admit-turn.ts:91-96`). The cooldown's own writers update the same row. An inbound's insert does not take the write: a row that commits during an admission stays `pending` and has its own arrival event.

**Lock order:** the `conversations` row, the `turns` row, then inbound rows in id order. The transactor retries `40001` and not a deadlock.

## Admission

One step, one transaction, explicit outcomes. "May this wake start a turn" is decided before "which rows it takes".

1. **Replay.** A `turns` row with this execution key: while it holds the conversation, `admitted` with its recorded `inbound_ids` and probed epoch, whatever its rows hold since; once terminal, `settled`, claiming nothing, so a duplicate start after the namespace's retention can't revive it.
2. **Authority**: the rows this wake may admit.
   - A settlement wake names a settled turn: the still-`pending` rows among that turn's `deferred_ids`, and from slice 6 for an `abandoned` or `released` turn among its `inbound_ids` too, if Consume transitions. The admission runs Consume first in its transaction, whatever its outcome, so the authority is used once: a duplicate's Consume reads `stale` and the wake ends `none`, even after a turn it admitted failed and released the rows.
   - Any other wake (`origin` `window`, the debounce router's; from slice 4 `cooldown_lapse`, [After a failure](#after-a-failure)): every pending chat row, with no time guard. Residual: a row that commits during an open window, or a lower-id row committing late, can be taken before its own window fires; it is answered early, with its neighbours, and its own wake finds nothing.
   - No authorised row: `none`. A duplicate settlement wake ends here, as does a late one whose rows another wake took; a late first delivery whose rows are still `pending` goes on to step 3 like any wake.
3. **Open owner.** A turn holds the conversation (`open`, from slice 6 `paused`): Defer, `deferred`.
4. **Cooldown**, against the transaction's `now()` ([one clock](#after-a-failure)), for every wake. Open: `cooldown`, no claim; the rows stay `pending`.
5. **Admit** the authorised rows of the oldest one's source class (`user` or `scheduled`) as `batch_source`, recording an elapsed cooldown as the probed epoch. Authorised rows of the other class go to the turn's `deferred_ids`: the wake that qualified covers them. A batch is one class, so routing reads `batch_source` and the mixed-batch throw in `routingKindOf` (`src/agent/handle-message/inbound-batch.ts:50-61`) goes.

A skip writes no `turns` row; its lost result is decided again. A batch has no row cap: it is what one person sent while a turn or a cooldown ran, and compaction bounds the request.

**The wake.** Complete with `deferred_ids` not empty, and from slice 6 every exit with `deferred_ids` not empty and Fail as `abandoned` or `released` always, record one owed `inbound/ready` (`origin: settlement`, the turn's id, event id `turn-settled-<turnId>`) in the settling transaction: the use case emits from within, for the turn and for the reconciler ([owed-events.md](owed-events.md)). A settlement wake admits at most one turn, whose own settlement wakes what it left; the chain ends when no authorised row is `pending`. An `internal` Fail records no settlement wake before slice 6, and from slice 6, when `deferred_ids` is not empty, one that meets the cooldown and is spent: it arms the cooldown, and its rows, own and deferred, wait `pending` for the next window wake after the lapse: the next arrival, and from slice 4 the lapse wake for a streak's first failure ([After a failure](#after-a-failure)). `abandoned` arms no cooldown and nothing told the user: its wake authorises the turn's own and deferred rows at once.

**The cooldown notice** is best-effort, one per window wake that reaches step 4 and whose trigger is a `user` row: one per user debounce batch, as [agent-resilience.md](agent-resilience.md#in-cooldown-reply-confirmed) has it. The predicate is the wake's trigger, not the rows, so a wake a fire triggered sends none even when it authorises a pending `user` row. Settlement and lapse wakes send none. Residuals: a repeat when the notify step's result is lost, and a lost notice when the send fails.

**A waiting row** is a `pending` or `claimed` chat inbound. The idle check and the cutover re-arm read waiting rows.

## Busy policy

What happens to a chat inbound that commits while a turn holds its conversation. One setting, `TURN_BUSY_POLICY`, with closed values:

| Value | A `user` row that arrives while a `user` turn is open | Ships |
|-|-|-|
| `queue` (default) | Answered by the next turn once the open one settles: its wake runs behind the turn (the concurrency key), or Defers to it and the settlement wakes it; from slice 6 a window wake that finds a turn held Defers to it before the lane ([turn-workflow.md → Routing a wake](turn-workflow.md#routing-a-wake)) | First build |
| `interrupt` | Asks the open turn to stop at its next safe point; the next turn answers it, with the stopped turn's progress in its history ([Interrupt](#interrupt-slice-6-proposed)) | Slice 6; boot refuses it until then |

The policy governs `user` rows over a `user` turn. Everything else queues: a `scheduled` row, because a fire is not the user changing their mind; a `user` row behind a `scheduled` turn, because a batch is one class and a briefing is not superseded by chat; any row behind a pipeline stage, which holds the lane and is no turn.

It replaces debounce's resume policy. The major removes `DEBOUNCE_RESUME_POLICY`, and boot refuses it when set to a value (an empty one is unset, as for every setting), naming the outcome for each old value: `debounce` and `flush`, nothing to set (`flush`'s early re-admission is what the queued wake and the settlement wake do for every row whose window fired during the turn); `await_input`, no longer supported, and messages sent during a turn are answered after it. Of the common double-texting strategies, `queue` is enqueue and `interrupt` is interrupt; reject (refuse the message) and rollback (discard the running turn and its input) have no place here, since a chat message can't be refused and the first message must not be lost.

### Messages that arrive while a turn runs

A person sends msg1, then msg2 while msg1's turn runs; the debounce period is 2 s. Under `queue`, the default:

```
t=0   msg1 → window fires at t=2 → turn T1 claims msg1
t=5   msg2 → window fires at t=7 → its wake waits behind T1
t=30  T1 completes → reply to msg1 delivered
      → msg2's wake → turn T2 claims msg2
t=45  reply to msg2 delivered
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

If T1 fails, both policies end the same way:

```
t=30  T1 fails → failure notice; cooldown 60 s; msg1 pending again
      → msg2's wake meets the cooldown → in-cooldown reply ("try once more in ~1 minute"),
        or, if it ran before the failure was recorded, Defers to T1 and gets no notice
t=90  the lapse wake (slice 4), or another window wake after t=90 → T2 claims msg1 + msg2 → one reply
```

A message sent after t=90 joins that batch, or starts it. If T2 fails too, nothing wakes the rows automatically again: they wait for the next message or fire, after a cooldown of 120 s.

### After a failure

An `internal` Fail returns the turn's rows to `pending` and arms the cooldown; the user has the failure notice. Until the cooldown lapses, every wake meets it. After it, a window wake that reaches admission admits the pending chat rows of one source class, the failed ones included, and the other class follows on that turn's settlement wake. This narrows agent-resilience.md's pile-up rule ([In-cooldown reply](agent-resilience.md#in-cooldown-reply-confirmed)), under which the next `inbound/ready` of any origin loads the whole backlog by cursor. A failed message is therefore retried automatically by the next window wake, a message's or a fire's, once the cooldown lapses; a settlement wake that arrives first claims only its own turn's deferred rows ([the quiet-conversation residual](#after-a-failure)); and that turn probes the cooldown.

**What bounds automatic retries.** The cooldown starts at 60 s and doubles per consecutive failure to a cap of 3600 s, while `consecutiveFailures` grows without limit (`agent/cooldown.ts`, [agent-resilience.md](agent-resilience.md#cooldown-curve-confirmed)). So the cooldown bounds their rate, at one an hour, not their number. Retries driven by real wakes (a message, a fire) are bounded by those arrivals, as today. A lapse wake on every epoch would retry hourly with nobody writing, so **the lapse wake fires only for the first failure of a streak** (`consecutiveFailures = 1`): one automatic retry per streak, about a minute after the failure. If that retry fails, the rows wait for the next message or fire.

**The quiet-conversation residual**: `pending` rows with no wake coming wait for the next message or fire, and on a conversation with neither they stay unanswered. A wake outside a row's authority does not count: a delayed settlement wake that arrives first after a lapse claims only its turn's deferred rows, and another failed turn's released rows wait for the next window wake.

**The lapse wake** (slice 4). `recover-conversation` runs Fail inside its keyed cooldown write, which returns the epoch (`lastErroredAt`), `cooldownSeconds` and `consecutiveFailures`. The key is the `conversation/errored` id (`errored-<runId>`), stored as the blob's `writeKey` ([agent-resilience.md → Storage](agent-resilience.md#storage-confirmed)): a write whose key the blob holds returns the blob and advances nothing. A turn already settled writes nothing, returns no epoch and emits no trigger; a retry re-derives that from the terminal turn. The write's activity has `startToCloseTimeout` 30 s and `maximumAttempts` 5: the key makes a retry after the commit return what was recorded, so a worker crash between the commit and completion still reaches `conversation/cooldown/entered` and the lapse trigger. An attempt the server timed out runs on, since the activity does not heartbeat, and can reach the conversation write after a later report's write. The blob keeps the keys of the writes it absorbed since its last clear (`priorWriteKeys`, the newest three), so such an attempt finds its key there, writes nothing and returns `superseded`, which the workflow ends on with no emit. When `consecutiveFailures` is 1, its workflow emits `conversation/cooldown/lapse-armed` (`{ conversationId, writeKey, cooldownSeconds, maxChecks, minRecheckMs }`, event id `cooldown-lapse-armed-<writeKey>`) through the `emit` activity. It is not an owed event: the write's result is in the workflow's history, so a crash between the write and the emit resumes into the emit ([owed-events.md](owed-events.md)). Its own function does the waiting, so `recover-conversation`'s lane on the conversation is held only for the write:

```ts
defineFunction({
  id: "cooldown-lapse-wake",
  workflowType: "cooldownLapseWakeWorkflow",
  trigger: "conversation/cooldown/lapse-armed",
  concurrency: { scope: "cooldown-lapse", key: (d) => d.writeKey, limit: 1 },
});
```

The wake knows its epoch by the write that armed it, not by `lastErroredAt`, which two epochs can share after a clear and a clock step back; the timestamp governs only when the epoch lapses. The lane is keyed on the write, so it holds nothing of the conversation; it exists because a lane reports its job's failure and an unlaned run's failure goes unreported ([orchestration-temporal.md](orchestration-temporal.md)). The run's workflow id is the dispatcher's over the event id, started `REJECT_DUPLICATE`: one run per arming write within retention. No `cancelOn`, `debounce`, `cron` or `idempotency`, so none of `defineFunction`'s refusals applies, and the scope is the function's own. The workflow sleeps `cooldownSeconds` on a server timer, then runs `checkCooldownLapse`, a read of the conversation's cooldown against the database's `now()`:

| The cooldown | Result | The workflow |
|-|-|-|
| Its own epoch (the blob holds its `writeKey`), still open | `{ kind: "wait", remainingMs }` | Sleeps `max(remainingMs, minRecheckMs)` and checks again |
| Its own epoch, elapsed; or cleared (a success, `/repair`, `/model`, `/profile`) | `{ kind: "lapsed" }` | Emits `inbound/ready` with `origin: cooldown_lapse`, event id `cooldown-lapse-<writeKey>`, through the `emit` activity, and completes |
| Another write's epoch, or no conversation | `{ kind: "superseded" }` | Completes and emits nothing. A newer epoch at count 1 has its own lapse wake; above 1, the quiet-conversation residual. |

`checkCooldownLapse` has `startToCloseTimeout` 30 s and `maximumAttempts` 5; `emit` keeps the flow layer's unlimited attempts. The trigger carries the run's caps, `maxChecks` 5 and `minRecheckMs` 1 s (`COOLDOWN_LAPSE_CAPS`, `src/agent/cooldown.ts`), so a run keeps the values it was armed with. The workflow runs at most `maxChecks` checks, and any of them may return `lapsed`. A last check that returns `wait` throws a non-retryable `ApplicationFailure` of type `cooldown_lapse_unconfirmed`; a check out of attempts fails the workflow with its activity failure. Nothing catches either: the lane reports `flow/function.failed` with `reason: "failed"` and the failure's type where it carries one. No consumer maps it to a domain row, since the wake has none: the rows it would have woken stay `pending`, the quiet-conversation residual, and the [open-turn check](#rollout) shows them. `remainingMs` is measured on the database's clock, so a second `wait` takes that clock stepping back. The run's phase (`sleeping` on a timer, `checking`, or `waking` in the emit) and its check count are a discriminated union readable through `cooldownLapseStateQuery`.

**One clock.** Admission reads the cooldown against its transaction's `now()`, and the cooldown write stamps `lastErroredAt` with its own (`src/agent/turn/fail-turn.ts`), so arming, the check (`src/agent/conversation/check-cooldown-lapse.ts`) and admission share the database's clock; `isInCooldown(state, now)` (`src/agent/cooldown.ts`) is passed the database's time. `now()` is the transaction's start, and an admission the emit woke starts after the check committed, so it reads a time at or after the check's: a lapse wake never meets its own epoch open. The lapse wake is therefore an ordinary wake. Admission has no branch for it and sends it no notice, since it has no trigger row. `origin: cooldown_lapse` stays as the event's variant for a wake with neither a trigger row (`window`) nor a turn (`settlement`); no rule reads it.

**Idle timer.** Nothing here cancels the idle timer except an `inbound/arrived` above the last reply, as today. Such a row is pending, so the conversation is not idle until a turn answers it, and that turn's reply arms the next timer.

*Rejected:*

- *Failed messages wait for the user's next message*: it needs a held row state, its own transitions and a wake rule per class, and still strands a fire behind a failed turn on a quiet conversation.
- *A lapse wake on every epoch*: an hourly automatic retry with no end while the provider fails.
- *A delayed owed event* (a `not_before` on `owed_events`): new relay semantics in a `[confirmed]` table for one wake, where the workflow that writes the cooldown can hold a server timer.
- *The sleep inside `recover-conversation`*: its lane on the conversation would hold the next failure's cooldown write behind the sleep.
- *Admission reading a lapse wake's cooldown by its epoch*: the epoch must then ride every Defer on a turn column, and every settlement must read by it; one clock removes the early wake instead.

| Crash or race | State left | Why it is safe, or the residual |
|-|-|-|
| The cooldown write commits, its result is lost (a worker crash before the activity completes) | Cooldown armed once | The activity retries, up to five attempts, and the keyed write returns the same epoch and count, so the workflow goes on to its emits. |
| An attempt the server timed out runs on and reaches the conversation write after later reports' writes, for a run that failed before admission | Cooldown as the later writes left it | The attempt finds its key in `priorWriteKeys` and writes nothing. Residual: an attempt stalled across more than three later writes, or across a clear, which drops the keys, arms once more with no `conversation/cooldown/entered`. |
| Every attempt of a report's write times out uncommitted, its workflow fails, and one attempt still running commits after a later report's write, for a run that failed before admission | Cooldown advanced once more, under the late attempt's key | Residual: no key records a write that never committed. The late write emits nothing, and the later report's lapse check finds another key and ends `superseded`, so the pending rows wait for the conversation's next arrival. It needs every attempt to time out, one of them still running past its own timeout until a later report's write commits, and that report to be a streak's first, whose lapse check runs after the late commit. |
| A `/repair`, `/model` or `/profile` clears the blob, or a probe of the write's own epoch completes and clears it, between a run's committed write and that write's retry, for a run that failed before admission. No other failure's write can land there: the lane holds the conversation's next `recover-conversation` behind this run. A probe needs the epoch to lapse inside the window, which the 60 s base cooldown allows | Cooldown advanced twice | Residual: the blob no longer holds the key, and with no turn to read the retry arms again, a fresh epoch. The window is the gap between the lost attempt's commit and its retry's transaction: the attempt's 30 s timeout plus the retry's backoff. |
| The same rewrite, for a run whose turn the write failed | Turn `failed`, rows `pending`, no lapse trigger | Residual: the retry reads its turn `failed` and returns settled, so the trigger the first write owed is not emitted; the rows wait for the next arrival or fire, the quiet-conversation residual. Same window. |
| `recover-conversation` dies between the write and the trigger's emit | Cooldown armed, no trigger yet | The workflow resumes from its history into the emit. |
| The trigger's emit is retried, or the trigger delivered twice | One run per arming write | The event id dedups the emit, and the run's id rejects a second start, within retention; past it a second run emits the same wake id, an ordinary wake. |
| `recover-conversation` fails for good after the write, before the emit: the write committed and all five attempts failed | Cooldown armed, no trigger | Residual, reported by its own lane: no lapse wake; the quiet-conversation residual. |
| The lapse wake's workflow dies during a sleep, a deploy lands, or no worker runs across the lapse | Timer pending, or the job queued in its lane | The timer is the server's; the workflow starts or resumes, late, and checks. |
| The check's result is lost | Nothing written | The check is a read; its retry reads again. |
| The emit is retried, or the wake delivered twice | An ordinary wake | The event id dedups the emit within retention; a second delivery goes through Admission. |
| The wake meets an open turn | Its rows in that turn's `deferred_ids` | A Complete or an `abandoned` Fail records a settlement wake, which goes through Admission at a time after the check's. An `internal` Fail records none and arms a newer epoch: the next row. |
| A newer epoch is armed while the lapse wake runs or after it emitted (a failure reported late, or a probe failing) | Rows `pending` | Its count is 1 only if the older epoch was cleared first (`/repair`, `/model`, `/profile`, a probe's Complete): its own lapse wake, which goes through Admission. Above 1, the quiet-conversation residual. An older check that still sees the newer epoch armed reads `superseded`. |
| From slice 6, the turn the lapse wake admitted is abandoned | `failed`, rows `pending`, no cooldown armed | Its settlement wake goes through Admission. |
| The database's clock steps back | Rows `pending` | Residual: a lapse wake that reaches Admission's cooldown step can read its own epoch open; its rows then fall to the quiet-conversation residual. |
| The `maxChecks`th check returns `wait`, or a check fails every attempt | Workflow failed; no wake | Residual: the quiet-conversation residual. The lane reports `flow/function.failed`, or logs the failure if the report runs out of attempts. |
| A cooldown armed before the cutover | Rows `pending` | Residual: no trigger, so no lapse wake; the quiet-conversation residual. |

### Interrupt (slice 6) `[proposed]`

`interrupt` stops a running `user` turn so the next turn answers newer input. A running Inngest function can't be told to stop, so it executes from slice 6, when the turn is a workflow that can be signalled; its full state machine is reviewed with that slice. Decided here:

- **One owner throughout.** The stopped turn settles before the next one opens; nothing takes its rows while it runs.
- **Two stops.** Before the turn's user row exists, nothing was written or shown, so the turn releases its rows and the next turn admits them with the arrival. After it, the turn settles `interrupted` and keeps its progress: its rows are `answered`, and what it sent, received and streamed stays in the transcript, so the model sees what the user read and no tool effect repeats. *Rejected: releasing after the user row*, which would put the words in two user rows and repeat effects wherever the new batch moves a call's coordinates.
- **`scheduled` rows neither interrupt nor are interrupted.** A fire is not the user changing their mind, and a batch is one class.
- **The request is unlaned, and Postgres decides.** A function on the window's wake records the request on the open turn in one transaction behind the conversation write; the turn checks that record at its own durable points, and a signal only shortens the wait. A stopped turn does not touch the cooldown.
- **One request per wake.** The request and its target turn are recorded against the wake's event id, so a replay or a delayed retry returns the recorded answer and never targets a newer turn.

**What the first build reserves:** `interrupt` as a policy value boot refuses, `abandoned` in `turn_failure_kind` with its arm of the `settlement_wake` CHECK, `batch_source`, and the per-state CHECKs written as status lists. **What slice 6 alters** beyond new enum values (`interrupted` on turns and iterations): the CHECK lists widen; the owner index and the open-owner read cover `paused`; every reader of a terminal turn gains an `interrupted` arm (persist's re-run, Fail's stale match, the failure notice, reply routing, the rejected-attachment marks, the Observer); the settlement wake's authority covers a released turn's own rows. Defer's and Fail's guards widen to `paused`, Defer gains a caller before the lane, and admission's replay returns `settled` for a terminal turn ([turn-workflow.md → States](turn-workflow.md#states)).

**Slice 6 settles** the state machine, authority (the wake's trigger row), the tool-start marker (`turn_tool_results.status = 'started'`), the kept transcript, release, the closing copy, cancellation and the activity budgets in [turn-workflow.md → Busy policy and interrupt](turn-workflow.md#busy-policy-and-interrupt).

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
| `newestTrigger` (`src/agent/debounce/newest-trigger.ts`) | Unchanged. Its id is the wake's trigger, which the cooldown notice reads. |
| Observer | Completed turns, and from slice 6 interrupted ones, whose reply is the closing row. A failed turn's row is no unit: its words are observed in the completed turn that later holds its rows. The range-based Covered test applies only to rows that predate `turns`. |

Nothing writes or reads `messages.first_inbound_message_id` for a turn with a `turns` row.

## Failure modes

| Crash or race | State left | Why it is safe, or the residual |
|-|-|-|
| The admission transaction dies before its commit | Nothing | The retry decides afresh |
| It commits and the engine doesn't record it | Turn `open`, rows `claimed` | Replay returns the same ids and epoch, whatever arrived since |
| A skip's result is lost | At most a Defer, and a settlement wake spent | The retry goes through Admission again; what the first decision wrote stands, and appending the same ids twice changes nothing a wake reads |
| Two admissions at once, or an admission and a settlement, or a cooldown write | One serial order | The conversation write: `40001` on the later, which the transactor re-runs on inputs it re-reads: an admission goes through Admission again, a Complete or a cooldown write retries its own guarded transition |
| Between the claim and the reply: STT, a provider call or a keyed tool effect runs and its result is lost | Turn `open` | The step retries inside the same turn and batch. Re-billing and the per-tool windows are [crash-recovery.md](crash-recovery.md)'s. |
| `create-user-message` commits unrecorded | `user_message_id` set | The re-run inserts nothing |
| The persist transaction dies | No reply, no answer; the claim, the user row and what streamed remain | The retry persists |
| It commits unrecorded | `completed`, `answered` | The re-run returns the stored reply id |
| The run fails for good after the reply committed (delivery, `response/ready`) | `completed` | Fail reads `stale`: no cooldown, no "try again". Residual: batch targets undelivered and the idle timer unarmed. The settlement wake, if `deferred_ids` held any, was recorded with the reply; with none the turn owes no wake: its rows are `answered`, and any other `pending` row waits on its own arrival wake or, where a cooldown spent that, is the quiet-conversation residual. |
| The run fails for good before a reply | `failed`, rows `pending`, cooldown armed | One transaction, no settlement wake: its own and deferred rows wait for the next window wake after the lapse, the next arrival, and from slice 3 the re-arm ([After a failure](#after-a-failure)). A second report under the same event id, or the write re-run after its commit, returns the recorded epoch and count ([After a failure](#after-a-failure)); a report under another key reads `stale` and arms nothing. |
| The run fails before admission | No turn | `not_found` arms the cooldown; a re-run under the same key returns it as recorded. Residual: a report delayed past a later turn's completion arms one cooldown that nothing caused; it lapses or the next probe clears it, and the rows it holds back have the wakes [After a failure](#after-a-failure) lists. A settlement wake's own run that fails before admission (its memoized profile deleted, say) never runs Consume: the settled turn's wake stays `owed` and its deferred rows `pending` with no wake coming, the quiet-conversation residual until the next arrival. From slice 6 the reconciler records it again and marks it `redriven`, so once per turn; a re-drive lost too waits for the next arrival or `cogmo turn wake` ([turn-workflow.md → Stranded work and the reconciler](turn-workflow.md#stranded-work-and-the-reconciler)). |
| A turn's inbound rows are deleted (a channel removed, a reset) | The turn's row names ids with no row | Complete answers and Fail releases the rows that are left, and admission's replay returns them. A replay that finds none left fails the turn `rows_deleted` in its transaction, arming no cooldown and sending no notice, and is `none`. Residual before slice 6: the emptied turn's `deferred_ids` stay `pending` with no wake owed, since Defer spent their wakes and this Fail records none, until the next arrival: the quiet-conversation residual. From slice 6 this Fail records the settlement wake for them, as every exit does. A reply already produced persists, and reply routing finds no source session for the gone rows: it reaches the receive-all sessions, or no target. |
| The owner ends with no report, for instance: a run cancelled from Inngest's dashboard, whose `onFailure` does not fire and whose cancel the worker-death reconcile (`inngest/function.failed` only) does not see; a failed run whose `conversation/errored` emit fails in both `onFailure` and that reconcile; a report whose `recover-conversation` fails all five attempts before its cooldown write, which carries Fail, commits; a lost Inngest state store; a restored database | `open`, rows `claimed` | Before slice 6, residual: nothing fails the turn. Its rows stay `claimed`, every later wake Defers to it, and the conversation is answered no more. The open-turn check (Rollout item 5, tied to no slice) shows it once it ships. Accepted because the first build runs only on train builds, which are never released, and the major ships slice 6. From slice 6, the reconciler fails it `abandoned`, and its settlement wake goes through Admission. |
| An abandoned turn's handler is still alive | `failed`, rows released | It stops at its next status read. Residual: it can finish a stream or a tool effect after the release. |
| An obsolete probe completes after a newer cooldown was armed | Cooldown kept | The clear names its epoch |
| An inbound commits after the admission's snapshot | `pending` | Its own arrival event goes through Admission |
| The settlement wake is published twice, or its first delivery is late | `settlement_wake = 'consumed'` | A duplicate's Consume reads `stale`: `none`. A late first delivery goes through Admission. |
| `40001` three times in one step | As before the step | The step fails into the engine's retries |
| A later turn holds a failed turn's rows | A new turn, its own user row | Residual: a keyed tool effect of the failed turn repeats unless the call lands at the same coordinates with the same arguments |
| A delivery step's send succeeds and the engine doesn't record the step, or a later batch target throws after an earlier one received the reply | `completed`, the reply delivered to some targets | Residual, unchanged by this design: the step's retry sends again to every target, since `deliverBatch` sends to the batch targets in turn and `deliverUnstreamed` to every session it names (`src/agent/handle-message/deliver-reply.ts`, `src/transport/delivery-router.ts`), so a recipient can get the reply twice. |
| A build without the columns inserts inbound rows after the migration | Its inserts fail: `batch_status` is NOT NULL with no default | The deploy order prevents it: the last Inngest release stops before the major starts and migrates ([orchestration-temporal.md](orchestration-temporal.md)). Broken, those inbounds are refused at insert. |
| A run in flight across the deploy | The cutover table's states | None crosses it: the cutover is the drain ([Rollout](#rollout)). |

### The reconciler `[proposed]`

One, on the Temporal path, built and reviewed with slice 6: a Schedule that, every 5 minutes, reads the turns that hold the conversation (`open`, and slice 6's `paused`) and fails as `abandoned` each whose workflow the server does not know, or reports closed for more than 15 minutes, longer than the lane report's retry window ([turn-workflow.md → Stranded work and the reconciler](turn-workflow.md#stranded-work-and-the-reconciler)). Fail, the release and the wake are one transaction, and the wake admits the turn's own and deferred rows, since `abandoned` arms no cooldown; the turn's child rows are deleted after it and independently of retention, by a scan of terminal turns that still have child rows, so a crash between the two is picked up. The closure rule reads the workflow, not the turn's age, so a healthy long turn is never closed; an activity of a terminated workflow can still be running, which is the residual above. It also re-records a settlement wake no admission consumed, marking it `redriven` in the same transaction so it does so once per turn, and delivers the reply rows a closed turn workflow still owes (the same section).

The Inngest function has no reconciler: an unreported owner there leaves its conversation deferred, on train builds that are never released.

## Steps

`load-inbound` becomes the admission step and returns its outcome; `in-cooldown-reply` runs on a `cooldown` outcome that owes the [notice](#admission); `create-user-message`, `load-turn-transcript`, `llm-iter<N>` and `persist-new-messages` change as [What reads the turn](#what-reads-the-turn) says; `recover-conversation`'s `writeConversationCooldown` activity runs Fail. Every outcome comes from a memo or from committed rows, so a replay plans the same steps.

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
| Reply not committed | Rows `pending` | Re-armed within the cutover's bounds (the newest within an hour of the stop, and within 24 hours of the cutover) and answered by a new turn; what the old run streamed stands. A pending row outside the bounds waits for the conversation's next arrival. Accepted exceptions: a lower-id row that committed after a higher-id turn loaded, and that a second run took again after a reply on a lower cursor, is `legacy` when that run stopped before persisting, a hole; a re-armed row whose wake meets a cooldown armed before the cutover claims nothing and waits for the next arrival ([After a failure](#after-a-failure), the cooldown armed before the cutover). |
| Reply committed, the step recorded or not | Rows `legacy` | Not answered again. An interrupted delivery is not resumed; the transcript holds the reply. |

No `turns` row is open after the migration, so the re-arm needs no release.

1. **This design, on the Inngest function, ahead of slice 3**: schema, backfill, the store transitions and use cases with Fail as `internal` and `rows_deleted` only (the `abandoned` Fail and its settlement wake come with slice 6's reconciler), admission (reading the cooldown against the database's `now()`), `inbound/ready` gaining an optional `origin` (`window`, `maxwait`, `settlement` with the turn's id; an event without one reads as `window`), the readers above, and the busy policy with `queue`: `TURN_BUSY_POLICY` in the env schema with `interrupt` reserved and refused, boot refusing a set `DEBOUNCE_RESUME_POLICY` with each old value's replacement, the `flush` emit deleted. The use cases are engine-neutral; the step wrappers are what slice 6 replaces. Landing it with slice 6 would put the fix behind that slice's design review and build slices 3 and 4 on the cursor. It rewrites, in the same PR:
   - debounce.md, crash-recovery.md, observation.md, agent-resilience.md, transport/overview.md, transport/response-routing.md, data-model.md, deploy.md's `DEBOUNCE_RESUME_POLICY` row, and the `agent/store/` row of store-pattern.md;
   - owed-events.md: the build tag dropped from the settlement wake's inventory and guard rows, `inbound/arrived`'s guard and Order without the cursor's `stale`;
   - orchestration-temporal.md: "Batch ownership stays where it is", the user row keyed on conversation and last inbound and shared across turns (with the `todo.md` entry), the `superseded` status and reason, `failTurn` releasing its rows, the sweeper keeping `turns` rows, and the cutover's "Inbounds past the batch cursor".
2. **Slice 3** writes its re-arm query over waiting rows and deletes `origin: maxwait` and its guard with the legacy timers.
3. **Slice 4** moves `recover-conversation` with Fail inside its keyed cooldown write, and adds the lapse wake ([After a failure](#after-a-failure)): `lastErroredAt` stamped with the database's `now()`, `conversation/cooldown/lapse-armed` emitted at count 1, the `cooldown-lapse-wake` function with `checkCooldownLapse` and its loop, and `origin: cooldown_lapse` in `inbound/ready`'s schema. Admission and `turns` are unchanged.
4. **Slice 6** adds `paused`, its reasons and kinds and its child tables to `turns`, with `workflow_id` as `execution_key`. Its review settles what this design leaves to it: `paused` holds the conversation as `open` does (the unique index and the open-owner read cover both, and a paused turn keeps its claim); Fail runs in `failTurn` and `report-turn-failure`, arming the cooldown before the lane releases; the reconciler; a window wake that finds a turn held Defers to it in `routeWake`, before the lane ([turn-workflow.md → Routing a wake](turn-workflow.md#routing-a-wake)). It adds `interrupt` ([Interrupt](#interrupt-slice-6-proposed)), settling that section's list, and lifts boot's refusal of the value; under that policy it answers that review's "whether a newer inbound supersedes a paused turn".
5. **An open-turn check** in [liveness.md](liveness.md), before the train merges to `main`: the oldest waiting row created after the cutover with no open turn outside cooldown, and the oldest `open` turn. Rows the backfill left `pending` are outside it: nothing answers them unprompted, and they would hold the check at warn for good.

## Testing

Integration tier, real Postgres with two connections:

- **Late-commit strand.** A inserts an inbound and stays open; B inserts and commits; a turn admits and completes on B's row; A commits; the next admission takes A's row. Written against `getUnbatchedInbound`, the red is the row never returned. Variants: two sessions, a boundary drain, a scheduled fire, a `pipeline` row excluded.
- **The conversation write**, each pair in both orders: two admissions (one turn, one `deferred`); a Defer and a Complete or Fail (the Defer lands first and the wake rule covers it, or the admission re-decides against no open turn); an admission and a cooldown write (the admission decides on the cooldown it re-reads). Each asserts the `40001` retry, and that the retry reads the last reply inside the transaction.

Unit tier, PGlite and `@inngest/test`:

- **Overlap.** A failed run's retry and a newer wake over a shared inbound: the wake defers and one answer is persisted per inbound. Red: both replies written in the window before the newer turn's user row commits.
- **Admission replay** after a lost result, with an inbound arrived since and with the turn failed since: the same ids.
- **Settlement wake.** Deferred rows are admitted after a Complete and, from slice 6, after an `abandoned` or `released` Fail, whose own rows return to `pending` and are woken too. An `internal` Fail records no wake, and from slice 6 one that meets the cooldown. A row that arrived after the deferral is left for its own window. A duplicate wake is `none`, also after the turn it admitted failed and released the rows. A wake that meets a cooldown is spent. A late first delivery with its rows still `pending` Defers to a second open turn, or admits when none is open. A second source class still drains after a Complete.
- **Failure after the reply committed:** no cooldown, no notice, rows `answered`.
- **Wake authority.** A window wake with a lower-id pending row: admitted. A row committed during an open window is taken early, and its own wake then finds nothing.
- **After a failure.** An `internal` Fail returns its rows and deferred rows to `pending`; a wake during the cooldown claims nothing, and one a `user` row triggered sends one notice; the first window wake after the lapse, a fire's included, admits every pending chat row as one batch per class; a settlement wake that arrives first admits only its turn's deferred rows, and the other failed rows stay `pending`.
- **Busy policy config.** Boot refuses a set `DEBOUNCE_RESUME_POLICY` with the outcome for each of `debounce`, `flush` and `await_input`, and refuses `TURN_BUSY_POLICY=interrupt` before slice 6.
- **Lapse wake** (slice 4):
  - **Trigger.** `conversation/cooldown/lapse-armed` is emitted at count 1 and not at 2; a retried `recover-conversation` emits it once, under the same id.
  - **One run per arming write.** A duplicate trigger starts no second workflow; two epochs of one conversation run at once, neither queued behind the other or behind `recover-conversation`; two epochs with one `lastErroredAt` each wake.
  - **The check.** `wait` with the remainder while its epoch is open on the database's clock, then `lapsed`; `lapsed` on a cleared cooldown; `superseded` on a newer epoch, with no emit.
  - **Giving up.** A `wait` at the `maxChecks`th check, and a check out of attempts, fail the workflow, and the lane reports `flow/function.failed` with `reason: "failed"` and type `cooldown_lapse_unconfirmed` for the first.
  - **The wake.** It admits every pending chat row and sends no notice; delivered twice, the second claims only rows still `pending`; it meets an open turn and defers, and that turn's Complete wakes the rows, as from slice 6 does its `abandoned` Fail (a failure reported late, after another turn opened); from slice 6, the turn it admitted is abandoned and its settlement wake admits again.
  - **Newer epochs.** `/repair` then E2 at count 1 while a turn is open: E1's check is `superseded` and E2's wake admits. A probe that fails after `/repair` cleared its epoch starts a streak at count 1 with its own lapse wake. Three failures in a row produce exactly one lapse-driven retry.
  - **Red**, against the first build: a failed row stays `pending` past the lapse on a quiet conversation.
- **Cooldown notice.** A wake triggered by a `user` row in cooldown sends one; a fire's wake that authorises an older pending `user` row sends none; settlement and lapse wakes send none.
- **Interrupt** is tested with slice 6, against the state machine its review settles.
- **Cooldown.** A wake in cooldown claims nothing and leaves the rows `pending`. A probe clears its own epoch and leaves a newer one. Admission reads the cooldown against the database's `now()`: red against `new Date()`, a wake inside the cooldown with the process clock set past its lapse is admitted.
- **Sources.** A user and a scheduled row pending under one wake: two turns, the second from the first's Complete, each routed by its class; after an `internal` Fail both wait for the next window wake after the lapse.
- **Readers.** Routing, the transcript row and the rejected-attachment marks for a batch below the last cursor and for two turn rows on one cursor; the idle check with a pending row.
- **Transitions and CHECKs**, illegal ones and a count mismatch through raw SQL; `settlement_wake` `owed` on an open turn, on a Complete with no deferred rows and on an `internal` Fail, all refused by the CHECK; Consume on a `consumed` turn reads `stale`.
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
- **Abandonment** (slice 6): a reconciler tick of a few minutes; no failed-attempt history, with `turns` rows kept past slice 6's sweep. Before it, an owner that ends with no report holds its conversation, accepted on unreleased train builds ([Failure modes](#failure-modes)).
- **`await_input` is dropped** in the major. A message sent while the agent is answering is answered right after, never held until the person writes again.
- **Failed messages retry on the next window wake after the cooldown lapses**, a message's or a fire's, narrowing agent-resilience.md's pile-up rule to window wakes. Slice 4 adds the lapse wake, which needs no new arrival: one per failure streak ([After a failure](#after-a-failure)). A retry that fails too waits for the next message or fire, at most one an hour.
- **The lapse wake fires on every first failure of a streak**, whatever the failed turn left pending.
- **The open-turn check gates the major** and reads only rows created after the cutover ([Rollout](#rollout) item 5).
- **A row the quiet-conversation residual leaves waiting has one operator action**: a message to its conversation. Slice 3's re-arm covers the rows inside its bounds.
- **The keyed cooldown write on a turn already `completed`** writes nothing, returns no epoch and emits no lapse trigger: its outcome is a function of the terminal turn, so a retry re-derives it. The key is stored only with an armed blob, as its `writeKey`.
- **`queue` is the default busy policy.** A second message mid-turn is answered after the first reply.
- **Interrupt's outline is adopted** ([Interrupt](#interrupt-slice-6-proposed)): one owner; release before the user row, keep progress after it; `scheduled` rows neither interrupt nor are interrupted; an unlaned request recorded per wake, Postgres deciding. Its full state machine is reviewed with slice 6.
