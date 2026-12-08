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

**One open turn per conversation.** A wake that finds a turn open defers its rows to it, and the turn's completion wakes them. *Rejected: takeover* (a turn bringing a new inbound takes the open turn's rows): it fences only the old turn's persist, while an iteration under way streams to the end and dispatches its tool calls. A single owner is what the Temporal lane enforces. Its cost: an inbound that arrives while a turn retries waits for that turn, and an owner that ends with no report must be reconciled.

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
turns (
  id, created_at,
  execution_key          TEXT NOT NULL UNIQUE,
  conversation_id        UUID FK NOT NULL,
  status                 turn_status NOT NULL,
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

The per-state fields are columns, not a JSONB variant: two are foreign keys and `failure_kind` is queried. The id arrays hold nothing a schema would validate. `turns.created_at` is the claim's time. `turns` rows are kept: they are the only record of a batch's membership once its rows are released. The unique index is an invariant the conversation write upholds, not what decides.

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

`answered`, `legacy`, `exempt`, `completed` and `failed` are terminal.

| Transition | By | Guard | Writes, in one transaction |
|-|-|-|-|
| — → `pending` / `exempt` | `persistInbound`, by `source` | The CHECK | The row |
| **Admit**: — → `open`; `pending` → `claimed` | The admission step | The [admission](#admission) decision. Then `UPDATE … WHERE id = ANY($ids) AND batch_status = 'pending'`. | The turn with `inbound_ids`, the probed epoch, and as `deferred_ids` the authorised rows of the other source class; `turn_id` on each row |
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
   - Any other wake (`origin` `window`: the router, the idle timer and `routeInbound`'s direct emit; `maxwait`; `flush`): every pending chat row, after the time guards. A maxwait wake whose own inbound is not `pending` is `stale`, since a maxwait timer fires with the inbound that started it while a newer inbound sits in its idle window (`src/agent/debounce/fire-debounce-timer.ts:39-42`). Then the `await_input` guard against the last reply (`admit-turn.ts:127-134`).
   - No authorised row: `none`. A duplicate or late settlement wake ends here.
3. **Open owner.** A turn is open: Defer, `deferred`. Under `await_input` Defer appends nothing: a row that arrives while the agent is busy is held for the next input, whether that turn completes or fails.
4. **Cooldown**, against the step's clock. Open: `cooldown`, no claim; the rows stay `pending`.
5. **Admit** the authorised rows of the oldest one's source class (`user` or `scheduled`), recording an elapsed cooldown as the probed epoch. Authorised rows of the other class go to the turn's `deferred_ids` under every resume policy: the wake that qualified covers them. A batch is one class, so `routingKindOf` cannot fail after a claim (`src/agent/handle-message/inbound-batch.ts:50-61`).

A skip writes no `turns` row; its lost result is decided again. A batch has no row cap: it is what one person sent while a turn or a cooldown ran, and compaction bounds the request.

**The wake.** Complete with `deferred_ids` not empty, and Fail as `abandoned`, record one owed `inbound/ready` (`origin: settlement`, the turn's id, event id `turn-settled-<turnId>`) in the settling transaction: the use case emits from within, for the turn and for the reconciler ([owed-events.md](owed-events.md)). A settlement wake admits at most one turn, whose own settlement wakes what it left; the chain ends when no authorised row is `pending`. An `internal` Fail records no wake, under every buffer policy: it arms the cooldown, so its deferred rows wait with its own for the next window wake on the conversation, whenever that comes. Residual: a scheduled row deferred behind a failed turn waits for that wake. `abandoned` is the exception because it arms no cooldown and nothing told the user: its wake admits the turn's own and deferred rows. Nothing re-admits a failed turn's rows when the cooldown lapses; the next window wake takes them, as [agent-resilience.md](agent-resilience.md#in-cooldown-reply-confirmed) has it.

**The cooldown notice** is best-effort, one per wake that reaches step 4. Residuals: a repeat when the notify step's result is lost, and a lost notice when the send fails.

**A waiting row** is a `pending` or `claimed` chat inbound that the resume policy does not hold: under `await_input`, a row older than the last reply is held until a window wake admits it with the rest. The idle check and the cutover re-arm read waiting rows.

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
| `newestTrigger` (`src/agent/debounce/newest-trigger.ts`) | Unchanged. Its id feeds only the `await_input` guard. |
| Observer | Completed turns only. A failed turn's row is no unit: its words are observed in the completed turn that later holds its rows. The range-based Covered test applies only to rows that predate `turns`. |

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
| The run fails for good before a reply | `failed`, rows `pending`, cooldown armed | One transaction, no wake: rows deferred to the turn wait with its own for the next window wake. A second report, or `write-cooldown` re-run after its commit, reads `stale` and arms nothing. |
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

1. **This design, on the Inngest function, ahead of slice 3**: schema, backfill, the store transitions and use cases, admission, the readers above. The use cases are engine-neutral; the step wrappers are what slice 6 replaces. Landing it with slice 6 would put the fix behind that slice's design review and build slices 3 and 4 on the cursor. It rewrites, in the same PR:
   - debounce.md, crash-recovery.md, observation.md, agent-resilience.md, transport/overview.md, transport/response-routing.md, data-model.md, and the `agent/store/` row of store-pattern.md;
   - owed-events.md: the inventory and guard rows for the settlement wake to `[confirmed]`, `inbound/arrived`'s guard and Order without the cursor's `stale`;
   - orchestration-temporal.md: "Batch ownership stays where it is", the user row keyed on conversation and last inbound and shared across turns (with the `todo.md` entry), the `superseded` status and reason, `failTurn` releasing its rows, the sweeper keeping `turns` rows, and the cutover's "Inbounds past the batch cursor".
2. **Slice 3** writes its re-arm query over waiting rows and deletes `origin: maxwait` and its guard with the legacy timers.
3. **Slice 4** moves `recover-conversation` with Fail inside its keyed cooldown write.
4. **Slice 6** adds `paused`, its reasons and kinds and its child tables to `turns`, with `workflow_id` as `execution_key`. Its review settles what this design leaves to it: `paused` holds the conversation as `open` does (the unique index and the open-owner read cover both, and a paused turn keeps its claim); Fail runs in `failTurn` and `report-turn-failure`, arming the cooldown before the lane releases; the reconciler. The lane leaves `deferred` reachable only behind an unreconciled owner.
5. **An open-turn check** in [liveness.md](liveness.md): the oldest waiting row with no open turn outside cooldown, and the oldest `open` turn.

## Testing

Integration tier, real Postgres with two connections:

- **Late-commit strand.** A inserts an inbound and stays open; B inserts and commits; a turn admits and completes on B's row; A commits; the next admission takes A's row. Written against `getUnbatchedInbound`, the red is the row never returned. Variants: two sessions, a boundary drain, a scheduled fire, a `pipeline` row excluded.
- **The conversation write**, each pair in both orders: two admissions (one turn, one `deferred`); a Defer and a Complete or Fail (the Defer lands first and the wake rule covers it, or the admission re-decides against no open turn); an admission and a cooldown write (the admission decides on the cooldown it re-reads). Each asserts the `40001` retry, and that the retry reads the last reply inside the transaction.

Unit tier, PGlite and `@inngest/test`:

- **Overlap.** A failed run's retry and a newer wake over a shared inbound: the wake defers and one answer is persisted per inbound. Red: both replies written in the window before the newer turn's user row commits.
- **Admission replay** after a lost result, with an inbound arrived since and with the turn failed since: the same ids.
- **Settlement wake.** Deferred rows are admitted after a Complete and after an `abandoned` Fail; an `internal` Fail records no wake and they stay `pending` until the next window wake, which admits them with the failed turn's, under each buffer policy. A row that arrived after the deferral is left for its own window. A duplicate wake is `none`, also after the turn it admitted failed and released the rows. A wake that meets a cooldown is spent. Under `await_input` Defer appends nothing, while a second source class still drains after a Complete. An `abandoned` turn's own rows are woken.
- **Failure after the reply committed:** no cooldown, no notice, rows `answered`.
- **Wake authority.** A maxwait wake for an answered inbound during another's idle window: `stale`, in and out of cooldown. A window wake with a lower-id pending row: admitted, under `await_input` too.
- **Cooldown.** A wake in cooldown claims nothing and leaves the rows `pending`. A probe clears its own epoch and leaves a newer one.
- **Sources.** A user and a scheduled row pending under one wake: two turns, the second from the first's Complete, each routed by its class; after an `internal` Fail the second waits for the next window wake.
- **Readers.** Routing, the transcript row and the rejected-attachment marks for a batch below the last cursor and for two turn rows on one cursor; the idle check with a held and an unheld waiting row.
- **Transitions and CHECKs**, illegal ones and a count mismatch through raw SQL.
- **Backfill**: both fixtures, and the persist states at the stop.
- **Identity.** The run id the failure reconcile reports is the one `handle-message` admitted under.

## Open questions

1. **The `turns` row with this change, or rows only?** The `turns` row.
2. **One open turn, or takeover?** One open turn.
3. **On the train with the cutover as its drain, or on `main` first?** The train; `main` needs its own fenced drain.
4. **Buffer policy.** Does a deferred backlog drain under `await_input`, and when does an automatic drain stop? Deferred rows drain only after a Complete, or an `abandoned` Fail, which arms no cooldown; after an `internal` Fail nothing drains, so a scheduled row deferred behind a failed turn waits for the next wake on that conversation. Under `await_input` busy-time arrivals are never deferred; a second source class left by a qualifying wake is, under every policy. One turn per settlement until no authorised row is pending, with no row cap.
5. **One source class per batch**, replacing the mixed-batch slice of Turn Authority (`todo.md`)? Adopt: a fire and a user message get consecutive turns.
6. **Cooldown notice.** How often, and is best-effort acceptable? One per wake as agent-resilience.md has it, best-effort, no ledger.
7. **No cooldown and no "try again" for a failure after the reply committed**, which changes a `[confirmed]` rule of agent-resilience.md? Adopt.
8. **Cutover loss**: `legacy` holes, pending rows outside the re-arm bounds, replies whose delivery the stop interrupted. Accept all three.
9. **Abandonment.** What recovery delay is acceptable, and does the Observer need failed attempts? A reconciler tick of a few minutes; no failed-attempt history, with `turns` rows kept past slice 6's sweep.
