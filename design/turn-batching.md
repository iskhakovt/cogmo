# Turn Batching `[confirmed]`

Which inbound messages a chat turn consumes, which turn owns them, and what wakes the rest. The debounce paths are in [transport/debounce.md](transport/debounce.md), the turn's durability, pauses and failure kinds in [turn-workflow.md](turn-workflow.md), the Observer's turn unit in [observation.md](observation.md). Paths are relative to `apps/server/src/`.

## Why membership is explicit

Each inbound row carries its status and its owner, and one `turns` row per admitted turn records what it admitted. A batch held as a range of ids, a cursor on the last reply with everything above it read as the next turn's, loses rows: ids are UUIDv7 allocated at INSERT, and rows become visible in commit order. An inbound that allocated a lower id and commits after a turn read its batch would sit below the cursor for good, and no writer prevents that, since a session's emit locks only its session.

| Alternative | Why not |
|-|-|
| Every writer locks the `conversations` row before its insert | Holds only while the database clock never steps back, and membership stays inferred |
| Read below the oldest in-flight transaction (`pg_snapshot_xmin`) | Any long transaction in the cluster delays every turn |
| Keep the cursor and sweep for orphans | A stranded row inside an answered range looks answered |
| Status on the inbounds only, with no `turns` row | A release erases which rows a run admitted, so a re-run admission can return another membership, and nothing records the reply a run committed |
| Takeover: a turn with a new inbound takes the open turn's rows | It fences only the old turn's persist; an iteration under way streams on and dispatches its tool calls |

**One open turn per conversation.** A wake that finds a turn held defers its rows to it, and the turn's settlement wakes them. New input reaches a running turn only through the [busy policy](#busy-policy). The cost: an inbound that arrives while a turn retries waits for that turn, and an owner that ends with no report must be reconciled.

## Units

- **A chat inbound's batching.** Durable id `inbound_messages.id`.
- **A turn**: one admitted execution. Durable id `turns.execution_key`, the turn workflow's id, which the lane report and the reconciler carry. Its bounds are `inbound_ids`, written once.

`messages.last_inbound_message_id` is the batch's greatest id and the turn's name for everything keyed on it ([observation.md](observation.md#the-unit-proposed)). It is never read as a boundary. Completed turns have distinct cursors, since each inbound is answered once; a failed turn and its successor can share one. Nothing writes or reads `messages.first_inbound_message_id` for a turn with a `turns` row.

## Schema

In `transport/store/schema.ts` and `agent/store/schema/turns.ts`, which hold the CHECKs. [turn-workflow.md → `turns`](turn-workflow.md#turns-what-slice-6-adds) has the pause and interrupt columns and the failure kinds.

| Column | |
|-|-|
| `inbound_messages.batch_status` | pgEnum: `pending`, `claimed`, `answered`, `legacy`, `exempt`. No default, so a writer has to choose. `exempt` exactly for `source = 'pipeline'` (CHECK) |
| `inbound_messages.turn_id` | The owner; set exactly in `claimed` and `answered` (CHECK) |
| `turns.execution_key` | Unique |
| `turns.status` | pgEnum: `open`, `paused`, `completed`, `interrupted`, `failed` |
| `turns.batch_source` | pgEnum: `user`, `scheduled`, `pipeline`; the class of every own row, never updated. Routing, the busy policy, the cooldown, the failure notice, the tools' authority, the Observer and the cache intent read it |
| `turns.inbound_ids` | The admitted rows; never empty, never updated |
| `turns.deferred_ids` | Rows other wakes were authorised to admit while this turn was held; may be empty |
| `turns.settlement_wake` | pgEnum: `none`, `owed`, `redriven`, `consumed` |
| `turns.probed_cooldown_epoch` | `cooldown_state.lastErroredAt` of the elapsed cooldown the turn probes |
| `turns.user_message_id` | NULL until the user row is written; set in `completed` and `interrupted` |
| `turns.reply_message_id` | Set exactly in `completed` and `interrupted` |
| `turns.failure_kind` | Set exactly in `failed` |

- **`chk_turns_settlement_wake`:** `settlement_wake` is not `none` exactly on a terminal turn with deferred rows, or one that failed `abandoned` or `released`.
- **`uq_turns_open`** allows one held (`open` or `paused`) turn per conversation. It is an invariant the conversation write upholds, not what decides.
- **Per-state fields are columns, not a JSONB variant:** two are foreign keys and `failure_kind` is queried. Each CHECK names its states as a list, so a new state widens a list and rewrites no other clause.
- **`turns` rows are kept:** they are the only record of a batch's membership once its rows are released.

## States

```mermaid
stateDiagram-v2
  state "inbound" as I {
    [*] --> pending: user or scheduled inbound
    [*] --> exempt: pipeline inbound
    [*] --> legacy: backfill
    pending --> claimed: admit
    claimed --> answered: complete, interrupt
    claimed --> pending: fail, release
  }
  state "settlement wake" as W {
    [*] --> none: admit
    none --> owed: any exit with deferred rows, fail abandoned or released
    owed --> consumed: consume
    owed --> redriven: the reconciler's re-drive
    redriven --> consumed: consume
  }
```

`answered`, `legacy`, `exempt` and `consumed` are terminal. The turn's own states and its pause, resume, interrupt and release are in [turn-workflow.md → Turn](turn-workflow.md#turn). "Held" is `open` or `paused`.

| Transition | By | Guard | Writes, in one transaction |
|-|-|-|-|
| — → `pending` / `exempt` | `persistInbound`, by `source` | The CHECK | The row |
| **Admit**: — → `open`; `pending` → `claimed` | `admitTurn` | The [admission](#admission) decision, then `batch_status = 'pending'` on the named rows | The turn with `inbound_ids`, `batch_source`, the probed epoch, `settlement_wake = 'none'`, and as `deferred_ids` the authorised rows of the other source class; `turn_id` on each row |
| **Defer**: held → same | `admitTurn`, or `routeWake` for a window wake ([turn-workflow.md → Routing a wake](turn-workflow.md#routing-a-wake)) | Held | The wake's authorised rows appended to `deferred_ids` |
| **Complete**: `open` → `completed`; a chat turn's rows `claimed` → `answered` | `persistTurn` | `open`; the rows `claimed` by this turn | The reply rows, `reply_message_id`, the `reply_deliveries` rows; a pipeline turn's stage phase or run; the cooldown cleared where its `lastErroredAt` is the probed one; with deferred rows, the wake and `settlement_wake = 'owed'` |
| **Fail**: held → `failed`; a chat turn's rows `claimed` → `pending` | The turn's exit and the lane report, by kind ([turn-workflow.md](turn-workflow.md#failure-exit-and-cooldown-ordering)); admission's replay and `prepareTurn`, for a turn with no user row whose rows are all deleted (`rows_deleted`); the [reconciler](#the-reconciler-confirmed), for an owner that ended with no report (`abandoned`); a handover's re-arm ([temporal-rebuild.md](temporal-rebuild.md#the-steps)), as `abandoned` | Held, by `execution_key` | `failure_kind`; the turn's open iterations and `started` tool calls closed; a pipeline turn's run `failed`, or, in a handover's re-arm, still `running` with its stage phase `none` and its checkpoint cleared, to start the stage again at the same cursor; for a chat turn, `turn_id` NULL on its rows and, for an arming kind, the [keyed cooldown write](#after-a-failure); the wake and `settlement_wake = 'owed'`, with deferred rows whatever the kind, and for `abandoned` and `released` always |
| **Consume**: `owed`, `redriven` → `consumed` | `admitTurn`, for the settlement wake naming the turn, whatever the admission's outcome | `settlement_wake IN ('owed', 'redriven')` | `settlement_wake`; `status` is untouched |
| **Re-drive**: `owed` → `redriven` | The [reconciler](#the-reconciler-confirmed), for a wake no admission consumed | `settlement_wake = 'owed'`, and no turn holds the conversation | `settlement_wake`; the owed wake `turn-settled-<turnId>:redrive` |

Illegal: every transition in neither this table nor turn-workflow.md's, among them `pending` → `answered`, any change of a terminal turn's `status`, and any write to a terminal turn but Consume and Re-drive.

Each transition of a row that exists is a `tx`-first store method returning `transitioned`, `stale` with the status found, or `not_found`; Re-drive returns `redriven`, `stale` without a status, or `not_found`. Admit, Defer and Consume share one use case, `admit-wake.ts`; `route-wake.ts` defers too. A write over named inbound ids whose row count differs from the named rows that still exist is an invariant violation and throws. A named row may be gone, since removing a channel or a reset deletes inbound rows whatever their status; every transition and reader works on the rows that are left.

**The conversation write.** Every admission whatever its outcome, and every Complete and Fail, begins with an `UPDATE` of its `conversations` row with a no-op SET of a non-key column, so the lock is `FOR NO KEY UPDATE` and an inbound insert's foreign-key check doesn't wait on it. Two that overlap conflict on that row: the later fails `40001`, and the transactor re-runs it on a snapshot that holds the other's commit. Every input of the decision is read after that write, inside the transaction: the turn by execution key, the pending rows, the held turn, the cooldown and, for the notice, the trigger row. None comes from an earlier activity's result. The cooldown's own writers update the same row. An inbound's insert doesn't take the write: a row that commits during an admission stays `pending` and has its own arrival event.

**Lock order:** the `conversations` row, the `turns` row, then inbound rows in id order. The transactor retries `40001` and not a deadlock.

## Admission

One activity, one transaction (`agent/turn/admit-wake.ts`). "May this wake start a turn" is decided before "which rows it takes".

1. **Replay.** A `turns` row with this execution key: while held, `admitted` with its probed epoch and those of its recorded `inbound_ids` that still exist, or, when none is left and it has no user row yet, failed `rows_deleted` and `none`; once terminal, `settled`, claiming nothing, so a duplicate start after the namespace's retention can't revive it.
2. **Authority**: the rows this wake may admit (`agent/turn/wake-authority.ts`).
   - A settlement wake names a settled turn: the still-`pending` rows among its `deferred_ids`, and for an `abandoned` or `released` turn its `inbound_ids` too, if Consume transitions. Consume runs in the admission's transaction, before the decision and whatever its outcome, so the authority is used once: a duplicate reads `stale` and ends `none`, even after a turn it admitted failed and released the rows.
   - Any other wake (`origin` `window` or `cooldown_lapse`): every pending chat row, with no time guard. Residual: a row that commits during an open window can be taken before its own window fires; it is answered early, with its neighbours, and its own wake finds nothing.
   - No authorised row: `none`.
3. **A held turn:** Defer, `deferred`.
4. **Cooldown**, against the transaction's `now()`, for every wake. Open: `cooldown`, no claim; the rows stay `pending`.
5. **Admit** the authorised rows of the oldest one's source class (`user` or `scheduled`), recording an elapsed cooldown as the probed epoch. Authorised rows of the other class go to the turn's `deferred_ids`. A batch is one class, so a fire and a user message get consecutive turns, and routing reads `batch_source` (`turnRouting`, `agent/handle-message/inbound-batch.ts`).

A skip writes no `turns` row; its lost result is decided again. A batch has no row cap: it is what one person sent while a turn or a cooldown ran, and compaction bounds the request.

**The wake.** An exit that owes a settlement wake records one owed `inbound/ready` (`origin: settlement`, the turn's id, event id `turn-settled-<turnId>`) in the settling transaction ([owed-events.md](owed-events.md)). A settlement wake admits at most one turn, whose own settlement wakes what it left; the chain ends when no authorised row is `pending`. After an arming Fail the wake meets the cooldown and is spent, and the rows, own and deferred, wait for the lapse wake (a streak's first failure) or the next window wake after the lapse. `abandoned` arms no cooldown and nothing told the user, so its wake authorises the turn's own and deferred rows at once.

**The cooldown notice** is best-effort, one per window wake that reaches step 4 and whose trigger is a `user` row ([agent-resilience.md](agent-resilience.md#in-cooldown-reply-confirmed)). The predicate is the wake's trigger, not the rows: a wake a fire triggered sends none even when it authorises a pending `user` row. Settlement and lapse wakes send none. Residuals: a repeat when `notifyInCooldown`'s result is lost, and a lost notice when the send fails.

**A waiting row** is a `pending` or `claimed` chat inbound. The idle check and the handover's re-arm read waiting rows.

## Busy policy

What happens to a chat inbound that commits while a turn holds its conversation. One setting, `TURN_BUSY_POLICY`:

| Value | A `user` row that arrives while a `user` turn is held |
|-|-|
| `queue` (default) | Answered by the next turn once the open one settles: its wake is deferred to it, and the settlement wakes it |
| `interrupt` | Asks the open turn to stop at its next safe point; the next turn answers it, with the stopped turn's progress in its history ([Interrupt](#interrupt-confirmed)) |

The policy governs `user` rows over a `user` turn. Everything else queues: a `scheduled` row, because a fire is not the user changing their mind; a `user` row behind a `scheduled` turn, because a batch is one class; any row behind a pipeline stage's turn, whose settlement wake answers it ([stage-workflow.md](stage-workflow.md)).

Refusing a message, or discarding the running turn with its input, has no place here: a chat message can't be refused, and the first message must not be lost. Holding a message sent mid-turn until the person writes again isn't supported either. Boot refuses `DEBOUNCE_RESUME_POLICY`, a 2.x setting this replaces, when it holds a value, and names what each old value becomes.

### Messages that arrive while a turn runs

A person sends msg1, then msg2 while msg1's turn runs; here the debounce period is 2 s.

| | `queue` | `interrupt` |
|-|-|-|
| t=0 | msg1; its window fires at t=2, and turn T1 claims it | The same |
| t=5 | msg2; its window fires at t=7, and it is deferred to T1 | The same, and T1 is asked to stop |
| Then | t=30: T1 completes and its reply is delivered. Its settlement wakes the conversation, and T2 claims msg2 | At T1's next safe point its stream is cut and a running tool call is let finish. What it did and streamed stays in the transcript, and T2 claims msg2 with it in its history |
| Replies | Two | One, written for both messages |

A T1 that persists its reply before reaching a safe point completes, and msg2 goes as under `queue`. If T1 fails, both policies end the same way:

```
t=30  T1 fails → failure notice; cooldown 60 s; msg1 pending again
      → T1's settlement wake for msg2 meets the cooldown and is spent, with no notice
        (a message sent during the cooldown gets the in-cooldown reply)
t=90  the lapse wake, or another window wake after t=90 → T2 claims msg1 + msg2 → one reply
```

If T2 fails too, nothing wakes the rows automatically again: they wait for the next message or fire, after a cooldown of 120 s.

### After a failure

A Fail returns the turn's rows to `pending`. The kinds `internal`, `bad_request`, `auth`, `billing`, `provider_unavailable` and `timed_out` arm the cooldown, on a chat turn only, and the user gets the failure notice. The other kinds arm nothing; which of them notify is in [turn-workflow.md → `turns`](turn-workflow.md#turns-what-slice-6-adds). Until the cooldown lapses, every wake meets it. After it, the lapse wake or a window wake, a message's or a fire's, admits the pending chat rows of one source class, the failed ones included, and probes the cooldown; the other class follows on that turn's settlement wake.

A failure after the reply committed arms nothing and says no "try again": the turn is `completed`, and Fail answers `settled`.

**What bounds automatic retries.** The cooldown doubles per consecutive failure to a cap of an hour ([agent-resilience.md](agent-resilience.md#cooldown-curve-confirmed)), so it bounds the retries' rate and not their number. **The lapse wake fires only for the first failure of a streak** (`consecutiveFailures = 1`), whatever the failed turn left pending: one automatic retry, about a minute after the failure. A wake on every lapse would retry hourly with nobody writing, for as long as the provider fails.

**The quiet-conversation residual**: `pending` rows with no wake coming wait for the next message, the next fire or `cogmo turn wake`. A wake outside a row's authority doesn't count: a delayed settlement wake that arrives first after a lapse claims only its turn's deferred rows (and its own, for `abandoned` or `released`), and another failed turn's rows wait on.

**The keyed cooldown write.** The key is the Fail's: `turn-failed:<execution_key>` from the turn's exit, `failed:<jobId>` from the lane report, stored as the blob's `writeKey` ([agent-resilience.md → Storage](agent-resilience.md#storage-confirmed)).

| The write finds | It |
|-|-|
| Its key in the blob | Advances nothing and returns `armed` with the turn's id |
| Its key among the blob's `priorWriteKeys` (the newest three it absorbed) | Writes nothing and returns `superseded`: a late attempt of a write already applied |
| Its turn already settled, or no turn under the key | Writes nothing and owes no trigger |
| Otherwise | Arms the cooldown. At `consecutiveFailures` 1 it records the owed `conversation/cooldown/lapse-armed`, event id `cooldown-lapse-armed-<writeKey>` |

**The lapse wake** is a function of its own (`agent/cooldown-lapse-wake.ts` and `.workflow.ts`), so no turn's lane is held behind its sleep. Its lane is keyed on the write key, with a limit of one; it exists because a lane reports its job's failure and an unlaned run's goes unreported. It sleeps the cooldown's length on a server timer, then runs `checkCooldownLapse`, a read of the cooldown against the database's `now()`:

| The cooldown | Result | The workflow |
|-|-|-|
| Its own epoch (the blob holds its `writeKey`), still open | `wait` | Sleeps what remains, at least `minRecheckMs`, and checks again |
| Its own epoch, elapsed; or cleared | `lapsed` | Emits `inbound/ready` with `origin: cooldown_lapse`, event id `cooldown-lapse-<writeKey>`, and completes |
| Another write's epoch, or no conversation | `superseded` | Completes and emits nothing. A newer epoch at count 1 has its own lapse wake; above 1, the quiet-conversation residual |

- **It knows its epoch by the write that armed it**, not by `lastErroredAt`, which two epochs can share after a clear and a clock step back.
- **Its caps travel in the trigger** (`COOLDOWN_LAPSE_CAPS`, `agent/cooldown.ts`: 5 checks, 1 s), so a run keeps the values it was armed with. The wait is measured on the database's clock, so a second one means that clock stepped back. A last check that still returns `wait` fails the workflow with a non-retryable `ApplicationFailure` typed `cooldown_lapse_unconfirmed`; a check out of its 5 attempts fails it with its activity failure. The lane reports either as `flow/function.failed`. No domain row records it; the rows stay `pending`, and the [open-turn check](liveness.md#open-turns-confirmed) shows them.
- **Its phase and check count** are readable through `cooldownLapseStateQuery`.
- **A [handover](temporal-rebuild.md#the-steps)** records the trigger again, under the same id, for a first failure of the last 24 hours whose rows still wait.

**One clock.** Arming, the check and admission all read the database's `now()`; `isInCooldown(state, now)` is passed the database's time. An admission the emit woke starts after the check committed, so a lapse wake meets its own epoch open only if the database's clock steps back between the two. It is therefore an ordinary wake: admission has no branch for it.

**Idle timer.** Only an `inbound/arrived` above the last reply cancels it. Such a row is pending, so the conversation isn't idle until a turn answers it, and that turn's reply arms the next timer.

*Rejected:* holding failed messages until the user's next one (a held row state with its own transitions, and it strands a fire behind a failed turn); a `not_before` on `owed_events` (new relay semantics for one wake); sleeping in the turn's exit (it holds the next turn); admission reading a lapse wake's cooldown by its epoch (the epoch would ride every Defer).

| Crash or race | State left | Why it is safe, or the residual |
|-|-|-|
| The cooldown write commits and its result is lost | Cooldown armed once, the trigger owed | The retry finds its key and returns the same `armed`, so the workflow goes on to its notice |
| A timed-out attempt beside its retry, or a lane report's Fail beside the workflow's | One commits | The conversation write serialises them; the later finds its key, or its turn terminal, and writes nothing |
| The blob is cleared between a committed write and its retry (`/repair`, `/model`, `/profile`, a probe's Complete) | Turn `failed`, rows `pending`, the trigger owed | The retry reads its turn `failed` and writes nothing; the trigger committed with the write |
| The trigger is delivered twice | One run per arming write | The run's id rejects a second start within retention; past it a second run emits the same wake id, an ordinary wake |
| The lapse wake dies mid-sleep, a deploy lands, or no worker runs across the lapse | Timer pending, or the job queued | The timer is the server's; the workflow resumes, late, and checks |
| The wake meets a held turn | Its rows in that turn's `deferred_ids` | Every exit records a settlement wake for them. After an arming Fail it meets the newer cooldown and is spent: the next row |
| A newer epoch is armed while the lapse wake runs or after it emitted | Rows `pending` | Its count is 1 only if the older epoch was cleared first: its own lapse wake. Above 1, the quiet-conversation residual |
| The database's clock steps back | Rows `pending` | Residual: a lapse wake can read its own epoch open in admission, and its rows fall to the quiet-conversation residual |

### Interrupt `[confirmed]`

`interrupt` stops a running `user` turn so the next turn answers newer input. Its state machine is [turn-workflow.md → Busy policy and interrupt](turn-workflow.md#busy-policy-and-interrupt). Decided here:

- **One owner throughout.** The stopped turn settles before the next one opens; nothing takes its rows while it runs.
- **Two stops.** Before the turn's user row exists, nothing was written or shown, so the turn releases its rows and the next turn admits them with the arrival. After it, the turn settles `interrupted` and keeps its progress: its rows are `answered`, and what it sent, received and streamed stays in the transcript. Releasing after the user row would put the words in two user rows and repeat tool effects wherever the new batch moves a call's coordinates.
- **`scheduled` rows neither interrupt nor are interrupted.**
- **The request is unlaned, and Postgres decides.** `routeWake` records it on the held turn behind the conversation write; the turn checks that record at its own durable points, and a signal only shortens the wait. A stopped turn doesn't touch the cooldown.
- **One request per wake.** The request and its target turn are recorded against the wake's event id, so a replay returns the recorded answer and never targets a newer turn.

## What reads the turn

| Reader | Reads |
|-|-|
| Each iteration's check, and persist | The turn's status (`turnRuns`, `agent/handle-message/attempt-guards.ts`). `open` continues; any other stops the run |
| Persist re-run after its commit | `completed` with `reply_message_id`: `persisted`, nothing written |
| `writeTurnUserRow` | Inserts the user row and sets `user_message_id` in one transaction; a re-run finds it set. One user row per execution |
| `loadTurnHistoryUnder` | The row `user_message_id` names |
| Reply routing | The sessions of `inbound_ids`, with the live session filters, the receive-all overlay and the scheduled broadcast ([response-routing.md](transport/response-routing.md)) |
| The rejected-attachment marks (`agent/handle-message/mark-rejected-attachments.ts`) | The user rows after the last reply up to the refused turn's `user_message_id`, by row id |
| Tool call key (`toolCallKey`, `agent/loop.ts`) | The batch's first inbound, the iteration and position, and the request digest. It names a request, so a later turn whose batch starts at the same inbound and makes the same call at the same position recovers the first's keyed write; any other membership dedups nothing |
| Failure notice | No "try again" for a turn already `completed` |
| Idle check, handover re-arm | Waiting rows |
| `newestTrigger` (`agent/debounce/newest-trigger.ts`) | The wake's trigger row, which the cooldown notice reads |
| Observer | Completed turns, and interrupted ones, whose reply is the closing row. A failed chat turn's row is no unit: its words are observed in the turn that later answers its rows. A failed `pipeline` turn's row starts a turn, since no chat turn answers a stage's prompt; a stage a handover restarted shares its prompt's cursor with the first, and the two form one unit |

## Failure modes

| Crash or race | State left | Why it is safe, or the residual |
|-|-|-|
| The admission commits and Temporal doesn't record it | Turn `open`, rows `claimed` | Replay returns the same ids and epoch, whatever arrived since |
| A skip's result is lost | At most a Defer, and a settlement wake spent | The retry decides again; appending the same ids twice changes nothing a wake reads |
| Two admissions at once, or an admission and a settlement, or a cooldown write | One serial order | The conversation write: `40001` on the later, which re-reads its inputs |
| Between the claim and the reply, an activity's result is lost | Turn `open` | It retries inside the same turn and batch ([turn-workflow.md → Failure modes](turn-workflow.md#failure-modes)) |
| `writeTurnUserRow` commits unrecorded | `user_message_id` set | The re-run inserts nothing |
| The persist transaction dies | No reply; the claim, the user row and what streamed remain | The retry persists |
| It commits unrecorded | `completed`, `answered` | The re-run returns the stored reply id |
| The run fails for good after the reply committed | `completed` | Fail answers `settled`: no cooldown, no "try again". The settlement wake, if owed, was recorded with the reply. Residual: a target whose delivery runs out of attempts stays undelivered, and the idle timer may be unarmed; rows still `owed` are the reconciler's |
| The run fails for good before a reply | `failed`, rows `pending`, cooldown armed by kind | One transaction ([After a failure](#after-a-failure)). A Fail under another key reads the turn `settled` and arms nothing |
| The run fails before admission | No turn | Fail writes nothing (`no_turn`), and the rows wait for the next arrival. A settlement wake whose own run dies there leaves the settled turn's wake `owed`; the reconciler re-drives it once per turn, and a re-drive lost too waits for the next arrival or `cogmo turn wake` ([turn-workflow.md → Stranded work](turn-workflow.md#stranded-work-and-the-reconciler)) |
| A turn's inbound rows are deleted (a channel removed, a reset) | The turn's row names ids with no row | Complete answers and Fail releases the rows that are left. Before the turn's user row, admission's replay or `prepareTurn` that finds none left fails the turn `rows_deleted`: no cooldown, no notice, the settlement wake with deferred rows. The replay is `none`, and `prepareTurn` returns `turn_failed`. Once a turn has its user row it goes on whatever rows are left, and routing finds no source session for the gone ones: the reply reaches the receive-all sessions, or no target |
| The owner ends with no report: an operator terminates the lane, the lane report runs out of attempts, a restored database | `open`, rows `claimed` | The reconciler fails it `abandoned`, and its settlement wake goes through admission |
| An abandoned turn's handler is still alive | `failed`, rows released | It stops at its next status read. Residual: it can finish a stream or a tool effect after the release |
| An obsolete probe completes after a newer cooldown was armed | Cooldown kept | The clear names its epoch |
| An inbound commits after the admission's snapshot | `pending` | Its own arrival event goes through admission |
| The settlement wake is published twice, or its first delivery is late | `consumed` | A duplicate's Consume reads `stale`: `none`. A late first delivery goes through admission |
| `40001` three times in one activity | As before it | The attempt fails, and the next runs if it has attempts left |
| A later turn holds a failed turn's rows | A new turn, its own user row | Residual: a keyed tool effect of the failed turn repeats unless the call lands at the same coordinates with the same arguments |
| A send succeeds and the attempt dies before it settles the row | `completed`, the row still `owed` | Residual: the retry sends that row's part again, to that session alone ([turn-workflow.md](turn-workflow.md#reply_deliveries)) |

### The reconciler `[confirmed]`

A Schedule reads, every 5 minutes, the held turns and fails as `abandoned` each whose workflow the server doesn't know, or reports closed for more than 15 minutes, longer than the lane report's retry window. The rule reads the workflow, not the turn's age, so a healthy long turn is never closed. Fail, the release and the wake are one transaction. It also re-drives a settlement wake no admission consumed, once per turn, and delivers the reply rows a closed turn still owes ([turn-workflow.md → Stranded work and the reconciler](turn-workflow.md#stranded-work-and-the-reconciler)).

<a id="rollout"></a>

## Backfill

Rows from before `batch_status` were classified by the migration (`migrations/0105_turn_batching_backfill.sql`). `source = 'pipeline'` became `exempt`; a row at or below the greatest cursor of its conversation's chat replies became `legacy`; one above it, or with no chat reply, became `pending`.

`legacy` says the classification was inferred from the cursor, with no turn on record. It can hold a row that was never answered, one that committed after its turn loaded: a range can't tell it from an answered one. The test is the greatest cursor and not the newest reply's, since a late reply can sit on a smaller cursor. What the upgrade from 2.x re-arms of the `pending` ones is [orchestration-temporal.md → Cutover](orchestration-temporal.md#cutover-proposed). Residual: a cooldown armed before the upgrade has no `writeKey` and gets no lapse wake, so rows a re-armed wake finds behind one wait for the next arrival.
