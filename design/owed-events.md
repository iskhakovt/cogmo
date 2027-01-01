# Owed events `[confirmed]`

Code that commits an effect in Postgres and then emits an event other functions consume has two writes and no transaction spanning them. If the emit fails after the commit, the event is lost, and a retry often cannot recover it: the commit consumed what would have told it the event was owed (a deleted hold, an advanced schedule). An **owed event** is recorded in the same transaction as the effect and relayed from Postgres to the publisher afterwards: a transactional outbox.

Paths are relative to `apps/server/src/`. The publisher, dispatcher and `emit` activity are [orchestration-temporal.md](orchestration-temporal.md)'s; the unit follows [state-machines.md](../.agents/rules/state-machines.md).

## Decision rule

| Situation | Mechanism |
|-|-|
| A workflow commits in an activity and then emits, and the activity's retry returns the same result (a keyed insert, a conditional transition reporting its outcome) | The workflow's `emit` activity, which retries until the publisher accepts. No owed event. |
| The commit happens outside any workflow (an adapter, a callback, a CLI or web handler), or inside a use case that emits from within, or in an activity whose commit consumes the record of what it owes (a delete, an advance), so a retry can't rebuild the event | **Owed event**, recorded in the committing transaction |
| The consumer needs only current state, and a periodic reader of that state exists (a janitor, a sweeper) | Reconcile from Postgres; the emit is a best-effort wake-up whose failure the edge logs and does not return |
| A notice whose loss the user recovers from another surface, named disposable in the owning doc | Catch and log |
| No commit precedes the emit: the event is the command (a gate tap) | Send; a failure fails the caller, who retries |

The test for the first row is a lost result, not the workflow: `advanceDueSkillSchedules` that commits and then loses its result no longer finds the rows it advanced, and `advanceDueScheduledTasks` has one attempt, so a workflow that emitted the fires from either's result would lose them.

## Inventory

<a id="rollout"></a>

Every post-commit emit, classified by the rule. A handover to another Temporal ([temporal-rebuild.md](temporal-rebuild.md#the-steps)) records some of these events again, under the same ids or its own; the coding triggers, `inbound/arrived` and `response/ready` it sends through the dispatcher instead.

| Event | Emitter | How | Mechanism |
|-|-|-|-|
| `inbound/arrived` | `sessions.emit` (`transport/namespaces/sessions.ts`), with `persistInbound`, called by the adapters' inbound path; `acceptKeyed` (`transport/direct/accept-keyed.ts`) for direct ingress | Recorded in the inbound's transaction; the adapter's call succeeds whatever the publisher does | Owed |
| `inbound/arrived` per drained inbound, `conversation/boundary/resolved` | `resolveBoundary` (`transport/boundary/resolve-boundary.ts`), with the hold's delete; called by the tap edge, the waiter and the janitor | Recorded in the resolve's transaction; a retry after the commit finds `boundary_not_found` | Owed |
| `coding/task/plan-approved` (the Approve tap) | `approvePlan` (`transport/namespaces/coding.ts`), with `approvePlanIfPending` | Recorded in the approval's transaction; a second tap records it again with the stored stamp (`planGateEmission`, `agent/coding/plan-gate.ts`) | Owed |
| `coding/task/start` | `admitCodingTask` (`agent/coding/admit-coding-task.ts`) for the `delegate_coding` tool or a skill draft, a recovered `queued` task included | Recorded in the admission's transaction: a `queued` row always has its start | Owed |
| `skills/draft.wake` | Every edge transition of a skill draft, the approve or deny of a deploy an open draft waits on, and the hourly `skill-draft-sweep` for every open draft ([skill-drafts.md → The wake](skill-drafts.md#the-wake)) | The edge transitions (`skills/draft/`) and, in the deploy's transaction, approve and deny (`skills/deploy/`), which wake no relay themselves, since the skill runner is built before it and also runs in the CLI: one of the relay's 30 s passes sends theirs, which the Transport hurries after a tap; the sweep `oweDraftWakes`, and a Temporal rebuild | Owed |
| `skills/review.calibrate` `[proposed]` | Boot's and a drift's writes to the `skills.review_panel` flag ([skills-authoring.md → Review-panel flag](skills-authoring.md#review-panel-flag)) | Not built (S11) | Owed |
| `pipeline/stage.due` | `agent/pipeline/start-run.ts`, in the `start_pipeline` tool | Recorded with `insertOrRecoverRun`; a recovered run records none, since its start's transaction did | Owed |
| `agent/scheduled-task.fire`, `skills/cron.fire` | The tickers' advance activities (`agent/scheduling/ticker.ts`, `skills/cron-ticker.ts`), with the advance | Recorded in the advance's transaction, so a lost result loses none; a later advance no longer finds those rows due. | Owed, recorded with the advance |
| `conversation/boundary/pending` | `boundary.start` (`transport/namespaces/boundary.ts`), after the hold row commits | `start` logs a failed send and returns the committed hold, so Telegram keeps the hold instead of its fallback (`transport/adapters/telegram/inbound-dispatch.ts`) opening a fresh conversation beside it | Reconcile: the janitor resolves the hold past expiry and grace |
| `coding/task/plan-approved` (in run) | `parkPlan` (`agent/coding/plan-gate-stage.ts`) | Recorded with the plan's hand-off ([coding-delegation.md → Ownership](coding-delegation.md#ownership)) | Owed |
| `coding/task/failed` | `failOwnedTask` (`agent/coding/fail-owned-task.ts`), verify's refused verdict (`verify-stage.ts`) and PR conflict (`verify-publish.ts`), `reconcileCodingRun`, the coding re-arm | Recorded with the failure | Owed |
| `coding/task/cli-done` | `handOffToVerify` (`agent/coding/execute-outcomes.ts`) | Recorded with the hand-off to `pending_verify` | Owed |
| `coding/task/presubmit-refused` | `handBackForFix` (`agent/coding/presubmit-hand-back.ts`) | Recorded with the hand-back to `pending_fix` | Owed |
| `coding/task/pr-opened` | `recordPrOpened` (`agent/coding/verify-publish.ts`) | Recorded with the advance to `pr_open` | Owed |
| `response/ready` | `announceReply` (`agent/handle-message/announce-reply.ts`), after the turn's deliveries | Retried within the call, then logged and counted: the reply arms no idle timer, and the next reply arms one | Disposable, id `response-ready-<replyMessageId>` |
| `inbound/arrived` (`inbound-arrived-<inboundId>`) | `agent/scheduling/admit-scheduled-fire.ts`, in the fire's admission | Recorded in the admission's transaction, with the fire's claim and its inbound | Owed ([scheduling.md → Admission](scheduling.md#admission)) |
| `skills/run.returned` | `finishRun` (`skills/invoke/finish-run.ts`), for a scheduled run that returned something | Recorded in the transaction that finishes the run | Owed ([skills-runs.md → Scheduled results](skills-runs.md#scheduled-results-confirmed)) |
| `coding/task/failure-notice` | `announceTaskFailure` (`agent/coding/announce-task-failure.ts`); where it emits, it commits nothing; a failure it posts nowhere it records as a notice instead | An activity | `emit` semantics: the activity retries, and its id `failure-notice-<taskId>` names the one `coding-failure-notice` run |
| `skills/deploy/outcome` | `announceDeployOutcome` (`skills/deploy/announce-outcome.ts`), after a register's deploy commits | Caught and logged; `/skills` lists the deploy | Disposable, id `skill-deploy-outcome-<deployId>`, which names the one `skill-deploy-outcome` run. A draft's register emits none: its deploy waits for the owner, and the draft posts the card ([skill-drafts.md → The workflow](skill-drafts.md#the-workflow)). `[proposed]` One that goes live by itself owes its outcome in its transaction ([skills-authoring.md → The wake and the workflow](skills-authoring.md#the-wake-and-the-workflow)) |
| `pipeline/gate.resolved` | The tap (`agent/pipeline/pipeline-questions.ts`), keyed on the gate and the decision; and the gate waiter at its timeout, through `emit`. Nothing commits before either | The tap fails; the user taps again, onto the same id | Command |
| `inbound/ready` (`origin: settlement`, `turn-settled-<turnId>`) | Every exit of a turn with deferred rows: Complete (`agent/turn/complete-turn.ts`), Fail (`agent/turn/fail-turn.ts`) and interrupt (`agent/turn/stop-turn.ts`); the fail of a turn whose rows were all deleted (`failEmptiedTurn`, `agent/turn/admit-wake.ts`); a rebuild's stage restart; a Fail as `abandoned` or `released` always ([turn-batching.md](turn-batching.md#admission), [turn-workflow.md → Storage](turn-workflow.md#storage)) | Recorded in the exit's transaction, with the turn's `settlement_wake` set `owed` | Owed, recorded with the settlement. The reconciler records it once more for a wake no admission consumed, id `turn-settled-<turnId>:redrive`, moving `settlement_wake` to `redriven` in the same transaction, so once per turn whatever the relay does ([turn-workflow.md → Stranded work](turn-workflow.md#stranded-work-and-the-reconciler)) |
| `conversation/cooldown/lapse-armed` | Fail (`agent/turn/fail-turn.ts`), when its keyed cooldown write returns a streak's first failure ([turn-batching.md](turn-batching.md#after-a-failure)) | Recorded in the Fail's transaction | Owed, event id `cooldown-lapse-armed-<writeKey>`, the arming write's key, so a workflow terminated after the commit still owes it ([turn-workflow.md → Failure exit](turn-workflow.md#failure-exit-and-cooldown-ordering)) |
| `inbound/ready` (`origin: cooldown_lapse`) | `agent/cooldown-lapse-wake.workflow.ts`, one run per arming write, started by `conversation/cooldown/lapse-armed` from Fail for a streak's first failure ([turn-batching.md](turn-batching.md#after-a-failure)) | The `emit` activity, event id `cooldown-lapse-<writeKey>` | `emit`, after `checkCooldownLapse` reads the cooldown on the database's clock: its own epoch elapsed or cleared emits, a newer one ends with no emit. The wake is an ordinary one: admission has no branch for it, and the rows' status carries the consumption. |
| `inbound/ready` (`origin: window`, `operator-wake-<id>`) | `cogmo turn wake` ([turn-workflow.md → Stranded work](turn-workflow.md#stranded-work-and-the-reconciler)), with a null trigger | Recorded by the command | Owed; the id is minted once per invocation and reused across its retries |
| `turn/resume.requested` (`turn-resume-<turnId>-<generation>`) | `/repair` (`transport/namespaces/conversations.ts`), for a `paused` held turn ([turn-workflow.md → Pauses](turn-workflow.md#pauses)) | Recorded in the repair's transaction | Owed |
| `turn/wake` (`turn-wake-<inbound/ready id>`) | `routeWake` ([turn-workflow.md → Routing a wake](turn-workflow.md#routing-a-wake)), for a window wake with pending rows that finds no turn held, and for every settlement and lapse wake | Recorded in the routing transaction | Owed: the relay's acceptance is the lane's enqueue |
| `pipeline/stage.due` (advance), `pipeline/gate.pending`, `pipeline/gate.settled` | `finishStage`, the gate resolver's resolution, `parkStageAtGate`, a gate's resume ([stage-workflow.md → Ids and events](stage-workflow.md#ids-and-events)) | Recorded with the write that owes it: `gate.settled` with the gate's claim and `stage.due` with its advance (`agent/pipeline/resolve-gate.ts`), `stage.due` with the finished stage's (`finish-stage.ts`), `gate.pending` with the park (`park-stage-at-gate.ts`), a resume or a handover's re-arm (`start-next-gate-waiter.ts`); `cogmo pipeline resume` records `stage.due` for a running stage with no held turn, under an id of its own (`resume-run.ts`) | Owed, recorded with the cursor's move: a retry after the commit finds the cursor moved |

A workflow that ran its write again after a lost result would find the row moved and write nothing, so the coding orchestrators, the turn and the stage record what they owe with the write. A tool's use case (`coding/task/start`, `start_pipeline`) records too, since its handler returns text, not events.

## Consumer guards

A relayed event can arrive twice, late, or after a newer one. Ids absorb only part of that: a window knows its newest order only while it is open, a lane forgets a job once it completes, and Temporal blocks a closed id only for the namespace's retention. So each consumer of an owed event carries a domain guard that makes a duplicate, late or superseded delivery a no-op:

| Event | Consumer | Guard |
|-|-|-|
| `inbound/arrived` | The debounce window, then the turn; the conversation idle timer's cancel (`agent/idle-timer.ts`) | A window fires with the conversation's newest inbound, not the event it last received (`agent/debounce/newest-trigger.ts`), so a late arrival can't stand in for a newer message ([debounce.md](transport/debounce.md#the-windows-trigger)). Admission (`agent/turn/admit-wake.ts`) reads the rows' `batch_status`, not the arrival: a wake that finds no `pending` row claims nothing (`none`), one that finds a turn open defers the rows to it, one inside a cooldown claims nothing, and otherwise it admits the `pending` rows of the oldest one's source, before any model call. A late or duplicate arrival whose row is already claimed or answered therefore starts no turn of its own. The idle timer's window drops a cancel whose inbound orders at or below the reply it waits on (`temporal/flow/window.workflow.ts`). |
| `conversation/boundary/resolved` | Telegram's prompt edit; the boundary waiter's `cancelOn` | The edit rewrites the same text, and an unchanged edit is refused and logged as `edit_failed` (`transport/adapters/telegram/boundary-prompt-editor.ts`). Cancelling a closed waiter is ignored (`temporal/flow/dispatcher.ts`, `WorkflowNotFoundError`). |
| `coding/task/start` | The plan orchestrator; `coding-progress` | The plan: conditional claim `queued → planning` stamping the run token (`agent/coding/claim-coding-task.ts`). Progress: one subscriber per task and chat in the adapter; a republish after a restart, which empties that map, posts a second progress message and keyboard, either tap approving once. |
| `coding/task/plan-approved` | The execute orchestrator | Conditional claim `awaiting_approval → executing` (`agent/coding/claim-coding-task.ts`), stamping the run token `<workflowId>@<runId>`: a redelivery past retention is a new execution with a new run id, so it never reads a claim at the target as its own ([coding-delegation.md → Functions and units](coding-delegation.md#functions-and-units)). |
| `coding/task/cli-done` | The verify orchestrator | Conditional claim `pending_verify → verifying` at the trigger's pass. |
| `coding/task/presubmit-refused` | The execute orchestrator's fix function | Conditional claim `pending_fix → executing` at the trigger's pass. |
| `skills/draft.wake` | The draft's workflow | None needed: the event says only to read the row again, and every transition the read leads to is guarded on the row ([skill-drafts.md → The wake](skill-drafts.md#the-wake)) |
| `skills/review.calibrate` `[proposed]` | `skill-review-calibration` | The run row's key, `(inputs_digest, trigger)`: a republish recovers the run, and a settled one returns its status |
| `coding/task/pr-opened` | `coding-auto-register-skill` | Its run id is keyed on the task, within retention. A republish past it registers again; accepted, since a row stays `pending` that long only under an operator's hold. |
| `coding/task/failed` | `coding-announce-task-failure` | Its run id is keyed on the task, within retention; a republish past it announces again, accepted as above. |
| `pipeline/stage.due` | `pipeline-stage-runner` | Ends `stale` unless the run is `running` at that stage and iteration (`loadStageRun`); the conversation lane runs one delivery at a time, and the run's phase decides what the second does: it waits on a held turn, finishes an ended stage, or finds the cursor moved ([stage-workflow.md → Run ownership](stage-workflow.md#run-ownership)). |
| `agent/scheduled-task.fire` | The fire function (`agent/scheduling/scheduled-task-fire.workflow.ts`) | The claim on the fire's `schedule_fires` row (`agent/scheduling/admit-scheduled-fire.ts`, [scheduling.md → Admission](scheduling.md#admission)): a delivery that reads it past `owed` returns the committed verdict and writes nothing, and one at or below its task's highest dispatched slot is skipped `superseded`, or `expired` past its deadline. |
| `skills/cron.fire` | The skill cron fire | `skill_runs.idempotency_key` `skill-cron:<skillId>:<scheduledFor>` (`skills/cron-fire.ts`). The claim on the fire's `schedule_fires` row, with the run, skips a fire past its deadline or below a dispatched slot (`skills/claim-fire.ts`, [scheduling.md → Skills on this scheduler](scheduling.md#skills-on-this-scheduler-confirmed)). |
| `skills/run.returned` | `skill-run-returned` (`transport/deliver-skill-result.ts`) | The run's [notice](transport/notices.md), unique on its key: only the attempt that inserts it sends, and a delivery that finds it returns or settles its outcome |
| `turn/resume.requested` | `resume-paused-turn` | `turnControl`'s validator: a `resume_now` for a generation other than the paused turn's, or for a turn not paused, is rejected; the event id is the update id |
| `turn/wake` | The turn's admission (`agent/turn/admit-wake.ts`) | As `inbound/ready`: admission reads the rows' `batch_status` and, for a settlement wake, Consume; a terminal `execution_key` replays as `settled` |
| `conversation/cooldown/lapse-armed` | `cooldown-lapse-wake` | One run per write key; `checkCooldownLapse` emits only for its own epoch elapsed or cleared |
| `pipeline/gate.pending` | The gate waiter and the gate prompt | The waiter's idempotency on the gate key and its generation, and `isPipelineGateParked` on both; the prompt posts only for generation 0, while the run is parked at that key; past retention a gate still parked gets a second keyboard, and both settle it ([stage-workflow.md → Ids and events](stage-workflow.md#ids-and-events)) |
| `pipeline/gate.settled` | The gate waiter's `cancelOn` | It names one gate key and waiter, whose gate has left the park for good: a duplicate or late delivery cancels a waiter that is closed, ignored as above, or one that would have ended at its next check |
| `inbound/ready` (`origin: window`, `cogmo turn wake`) | `route-wake`, then admission | Both read the rows' `batch_status`, so a repeat with nothing `pending` is `none` |
| `inbound/ready` (`origin: settlement`) | Admission (`agent/turn/admit-wake.ts`), through `route-wake` and `turn/wake`, with no debounce window | The wake names the settled turn, and admission may take only that turn's deferred rows (and an `abandoned` or `released` turn's own) that are still `pending`. The first admission to process it moves the turn's `settlement_wake` from `owed` or `redriven` to `consumed` in its transaction, whatever its outcome, so a duplicate reads `stale` and skips, even when the rows are `pending` again; a newer arrival is never in the set, so it keeps its own window ([turn-batching.md](turn-batching.md#admission)). |

An event joins `OWED_EVENT_TYPES` only with a row here, and each guard has a test that delivers its event twice and late.

## Unit and table `[confirmed]`

**Unit:** one owed event. **Durable id:** the event's id, which every owed event carries and which derives from the rows its transaction wrote (`inbound-arrived-<inboundMessageId>`, `turn-settled-<turnId>`, `<taskId>:<scheduledFor>`). The builders in `temporal/events.ts` are the list. An operator command (`cogmo turn wake`, `cogmo pipeline resume`) mints a part of its own, once per invocation; the hourly draft sweep and a handover add their run's or row's id.

```
owed_events (
  id              UUID v7 PK,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  event_id        TEXT NOT NULL UNIQUE,         -- the event's id; CHECK (event_id <> '')
  event           JSONB NOT NULL,               -- OwedEventSchema: { name, data }, parsed by the store
  status          owed_event_status NOT NULL,   -- pgEnum: pending | refused; written explicitly
  refusal_reason  owed_event_refusal,           -- pgEnum: invalid_event | unparseable
  refusal_issues  TEXT                          -- what the check, the parse or the publisher said
)
CHECK chk_owed_events_refusal: (status = 'refused') = (refusal_reason IS NOT NULL AND refusal_issues IS NOT NULL)
  AND (status = 'pending') = (refusal_reason IS NULL AND refusal_issues IS NULL)
INDEX owed_events_pending_idx ON (id) WHERE status = 'pending'
```

- **`OwedEventSchema`** is a Zod discriminated union on `name`, one variant `{ name: z.literal(t.name), data: t.schema }` per entry of `OWED_EVENT_TYPES`. A type test pins `z.infer<typeof OwedEventSchema>` to `Omit<OwedEvent, "id">`. The column is plain `jsonb()`, not `jsonbZod`, whose read-side parse would make one bad row throw the whole read: `record` parses before inserting, so a payload its schema rejects fails the owing transaction (a bug, surfaced where it is written), and `listDue` parses each row and returns it as `parsed` or `unparseable`.
- **Refusal reasons:** `invalid_event`, the dispatcher's check refused it, before the publish or inside it (`isPublishRefused`, `temporal/publisher.ts`); `unparseable`, the running build's `OwedEventSchema` can't parse it.
- **Size:** events carry ids and small data. A row lives seconds; the table holds only what is owed or refused.

**Owner: `temporal/store/`.** The table is orchestration infrastructure, the publisher's durability, with no domain logic. It is written inside other modules' transactions (`transport/`, `agent/coding/`, `agent/pipeline/`, `agent/scheduling/`, `skills/`), which [store-pattern.md](../.agents/rules/store-pattern.md)'s "interface boundary, not table boundary" allows: `temporal/store/schema.ts` owns and migrates the table, and every writer calls the `OwedEventStore` interface with its own `tx`.

## States `[confirmed]`

```mermaid
stateDiagram-v2
  [*] --> pending: recorded in the owing transaction
  pending --> [*]: published, row deleted
  pending --> refused: dispatcher check or parse
  refused --> pending: operator retry
  refused --> [*]: operator discard
```

| From | To | Guard | Writes |
|-|-|-|-|
| — | `pending` | `record(tx, events)` in the owing transaction | `INSERT … ON CONFLICT (event_id) DO UPDATE` with a no-op SET, `RETURNING`, the keyed-insert shape in [store-pattern.md](../.agents/rules/store-pattern.md#keyed-inserts). On the conflict arm the store compares the stored event with the recorded one by `canonicalJsonAsSent` (`util/canonical-json.ts`); a different name or data under one id is an invariant violation, thrown, rolling the owing transaction back. |
| `pending` | deleted | The publisher accepted the event | `DELETE … WHERE id = ANY($ids) AND status = 'pending' RETURNING id`, in its own transaction |
| `pending` | `pending` | The publisher threw anything but `PublishRefusedError` | — |
| `pending` | `refused` | A check error, `PublishRefusedError`, or an unparseable row | `UPDATE … SET status = 'refused', refusal_reason, refusal_issues WHERE id = $1 AND status = 'pending'`, returning whether it happened |
| `refused` | `pending` | `cogmo events owed retry <event-id>`, after a fix is deployed; the CLI wakes no relay, so the running `serve`'s relay tries it again on a later pass | `UPDATE … SET status = 'pending', refusal_reason = NULL, refusal_issues = NULL WHERE event_id = $1 AND status = 'refused'` |
| `refused` | deleted | `cogmo events owed discard <event-id>`; an edge that records the same event id again owes it again | `DELETE … WHERE event_id = $1 AND status = 'refused'` |

Illegal: any write outside these guards; each conditional statement reports zero rows to the loser, and the operator's retry and discard report it as `stale` (the row is pending) or `not_found`. A stale `settle` meeting a row an operator returned to `pending` deletes it after publishing the same payload, which the guards make safe; a stale `refuse` returns it to `refused`, where it still warns.

## Recording `[confirmed]`

The store is `OwedEventStore` (`temporal/store/index.ts`), the types that may be owed `OWED_EVENT_TYPES` (`temporal/owed/events.ts`). A use case takes `owedEvents` and `relay` in its deps, records inside its transaction with the existing builders, matches the outcomes exhaustively, and wakes the relay after it commits:

```typescript
const outcome = await deps.runInTx(async (tx) => {
  const inbound = await deps.transportStore.persistInbound(tx, { ... });
  const [recorded] = await deps.owedEvents.record(tx, [
    buildInboundArrivedEvent({ conversationId, inboundMessageId: inbound.id }),
  ]);
  return { kind: "persisted", recorded } as const;
});
void deps.relay.wake();
```

It doesn't await the wake: that would add the publish to the edge's latency, and no edge needs to report a published event.

A `refused` outcome means an earlier record under the same id was refused and is waiting for an operator. Where an id can recur (a ticker's fire, stamped with its slot), the use case's commit stands and it logs the outcome after the commit. Where every id is new in the transaction (an inbound's arrival, a boundary's resolution), the outcome is an invariant violation and the use case throws.

A handover step whose ids may already be recorded goes through `oweAgain` (`agent/cutover/owe-again.ts`), which looks them up first (`findRecorded`) and leaves the ones already recorded alone, whatever their payload; `record` itself throws on another payload under a recorded id. An event in `OWED_EVENT_TYPES` sent through `EventPublisher.send` after a commit is the bug class review checks for.

## Relay `[confirmed]`

**One loop per process**, `startOwedEventRelay(deps)` in `temporal/owed/`, started by `serve`'s runtime stage (`bootstrapRuntime`) once the publisher exists and the [handover](orchestration-temporal.md#boot) is `done`, and before the channels start, so an edge's first call has a relay to wake. A process with no loop, a one-shot CLI command, may record but never relays: the rows of `cogmo turn wake` or `cogmo pipeline resume` wait for `serve`'s loop. A pass runs at start, after each `wake()`, and every 30 s, so a row whose wake was lost is picked up by a later pass, after any pass still running and the backlog ahead of it; one pass is in flight at a time, and a wake during a pass queues one more. A pass never throws: a failed read or write is logged at error and the next pass tries again.

**A pass** reads pending rows with `listDue` in `id` order, 100 a batch, each batch keyed past the last id visited. A cursor kept in memory across passes makes the scan a cycle: a pass starts after the last row the previous pass visited, wraps to the oldest row at the end, and ends where it started, at most once round; past the 45 s bound it starts no publish, bar the two exceptions below:

1. An `unparseable` row is refused `unparseable`.
2. Each event the dispatcher concerns goes through `dispatcher.check([event])`; an error refuses that row `invalid_event` and logs at error.
3. The rest go to `EventPublisher.send` as one batch, each call under a 10 s deadline. Success settles the batch.
4. If the batch throws, the pass publishes its rows one by one: a success settles the row; `isPublishRefused` refuses it `invalid_event`; any other throw leaves it `pending`. A one-row batch was that row's single publish and is not sent again. The streak counts single-publish outcomes, a one-row batch's included: three failures in a row end the pass, as Temporal is down.

**The 45 s bound** stops a pass from starting a publish, a batch or a single, once 45 s have passed since it began, with two exceptions that keep the cursor moving: a pass always makes its first publish, and a failed batch always gets its first single publish. A publish in flight at the bound runs to its own 10 s deadline. Store calls are not bounded by the pass: a hung database holds the pass in its read or write, which shows as the `events:owed` check going stale.

**Progress.** A pass that finds a failing batch moves the cursor past at least one failing row, and past three when the bound doesn't cut it, so a row behind n failing rows is published within n + 1 passes, and within ⌊n/3⌋ + 1 when no pass is cut by the bound. A row that keeps failing untyped is retried once a cycle, at the cost of a failed batch publish and a failed single publish (one publish when its batch holds only it). The check warns `stale` after 5 min. The cursor resets with the process; no write per attempt.

**Idempotency** is by id within the windows above ([Event fan-out](orchestration-temporal.md#event-fan-out)), and by the [consumer guards](#consumer-guards) past them.

**Order.** None across rows. A cycle publishes in `id` order, UUIDv7 allocation order, not commit order, starting where the last pass ended. A late event may reach a consumer after newer ones. A late `inbound/arrived` opens or joins a debounce window, which fires with the conversation's newest inbound; admission then decides from the rows, as [above](#consumer-guards). For the other events, the [consumer guards](#consumer-guards) say what a late delivery does.

**Cost.** Per event: one insert in the owing transaction, one select, one publish, one delete. Idle: one indexed select every 30 s.

**A second process** runs its own loop. Both may publish a row, which the guards absorb; the writes are conditional, and under REPEATABLE READ the loser of two concurrent writes to one row fails with `40001` (PostgreSQL 18, §13.2.2), which the transactor retries onto zero rows. No lock is held across a publish.

**Temporal unreachable.** When every publish fails, a pass makes at most five: three failed singles and the failed publish of each multi-row batch they came from, which is two batches when the first holds only two rows to send, after refusals or at a wrap. One multi-row batch makes four; a lone row, one. The edge's commit stands and its call succeeds. The timer retries every 30 s.

**Shutdown.** `boot/shutdown.ts` runs `stop()` as its first teardown step, so no pass starts a publish after the Temporal connection closes. `stop()` clears the timer and awaits the pass in flight, which starts no publish after `stop()`, under a 3 s bound. Waiting longer buys nothing: an abandoned publish leaves its rows `pending` unless it succeeds while the process is still up, and the guards absorb a copy that landed. A pass cut off, a publish mid-flight included, leaves its rows `pending` for the next process's first pass unless its publish succeeds late, as do rows recorded after it.

**What watches it:** the `events:owed` check. A loop that stopped shows as the oldest pending row ageing.

## Failure modes

| Crash point or race | State left | Why it is safe, or the residual |
|-|-|-|
| The owing transaction rolls back | No row | No event: what the pattern exists for. |
| Crash after commit, before the wake's pass | `pending` | The next process's first pass publishes it. |
| Published, crash or error before `settle` | `pending` | Republished by a later pass; ids, then guards, absorb it. |
| The publisher throws after accepting (lost response), or fans out partially | `pending` | As above. |
| Two processes' loops race | One deletes, the other `0`, or `40001` then `0` | Both publish; as above. |
| A republish after the consumer's window closed or its lane forgot the job | A run under an id that never ran | The consumer guard skips it. |
| The dispatcher refuses an event, before or inside the publish | `refused`, reason recorded | Not retried; the rows behind it proceed; the check warns until an operator retries or discards it. |
| A row the running build can't parse | `refused`, `unparseable` | As above; retried once a build that knows it runs. |
| The publisher keeps throwing untyped on one row | `pending`, ageing | Two failed publishes a cycle, its batch published row by row; warns `stale` after 5 min. |
| n failing rows ahead of good ones | Failing rows `pending`, good ones settled | Each pass moves the cursor past at least one failing row, so a good row is published within n + 1 passes, ⌊n/3⌋ + 1 when no pass is cut by the bound; the failing rows are retried once a cycle and warn `stale`. |
| A failed batch that uses up the 45 s | `pending` | Its first row still gets a single publish, so the next pass starts past it. |
| Inflow keeps every page above the cursor full | Rows behind the cursor `pending`, ageing | Residual: the scan above the cursor has no upper bound, so a pass that never reaches a short page never wraps, and a row behind the cursor waits until one does or the process restarts. Accepted at single-user scale: a sustained 100 or more new events per pass does not occur, and the check's oldest-pending age shows it if it does. |
| Temporal down | `pending`, all ageing | When every publish fails, a pass ends after three failed single publishes in a row, at most five publishes with the failed batches; warns `stale`. |
| Shutdown cuts a publish mid-flight | `pending` | The next process's first pass republishes; the guards absorb a copy that landed. |
| A publish still in flight at the 3 s stop bound | `pending`, or settled by a late success | Abandoned: a late failure leaves the row for the next process, logged as a warning when it comes inside the publish's own 10 s; a late success settles it while the process is up, and ids absorb a republish otherwise. |
| Two processes on different builds | Either build's relay may publish, with its own registry | Excluded by deployment, residual otherwise: cogmo runs as one process (deploy.md). |
| The loop dies (a bug outside a pass's catch) | `pending`, all ageing | Warns `stale`; a restart's first pass drains. |
| Re-record of an id already relayed | A new `pending` row | Republished; the guards decide. |
| Record of an id that is `refused` | `refused`, unchanged | The owing transaction commits; the caller sees `refused`; the warning stands. |
| Record under an existing id with a different payload | Rolled back | Invariant violation, thrown: a builder minted one id for two events. |
| A skill redeployed onto a slot whose fire is still pending, after the clock stepped back past it | The tick's advance rolled back, every due skill with it | The same throw: the fire's payload carries the deployed `gitSha` and the `fireId` of its row, so the slot's id meets a different payload. Each tick fails until the pending row publishes. Residual: it needs a backwards clock step and a deploy inside one publisher outage. |
| Two transactions record one id | One row | The loser's conflict arm raises `40001`, and its retry compares against the winner's row. |
| A deploy with rows pending | `pending` | The new build relays them. Schemas change additively, and an event type stays in `OWED_EVENT_TYPES` while a row can hold it ([Versioning](orchestration-temporal.md#versioning)). |

## Liveness `[confirmed]`

One check in the registry ([liveness.md](liveness.md#surface-confirmed)), `events:owed`, component id `owed-events`, from `backlog` (`liveness/owed-events-check.ts`). Each evaluation starts a read unless one is still running, however long past its 10 s deadline, so a hung database holds one read; it never awaits it and ages the last read. A read past its deadline or failed logs once per streak and keeps the last result; one that completes late is still the newest. The first matching row decides:

- `warn`, reason `stale`, when no read has succeeded for over 5 minutes. `observedValue` is the seconds since the last success (or the check's start).
- `warn`, reason `stale`, when the oldest pending row is over 5 minutes old. `observedValue` is its age in seconds.
- `warn`, reason `failed`, while any row is `refused`. `output` names the count, never the event's data; `cogmo events owed list` names the rows.
- `pass` otherwise.

An observable gauge `cogmo.owed_events.oldest_pending_age` (unit `s`, 0 when none) lets a backend alert without trusting cogmo's verdict.

## Testing

| What | Where |
|-|-|
| The keyed insert, each guard's zero rows, a raw-SQL bad row read as `unparseable`, the CHECK | `temporal/store/`, PGlite |
| The batch fallback, the three-failure stop, the 45 s bound and its two exceptions, the cursor past failing rows, `stop()` | The relay, over fake deps and timers |
| `cogmo events owed`: exit codes, and control characters printed as spaces | The CLI, over a fake store |
| Each adopting use case: the publisher throws after the commit, and the event is still owed; the record rolls back with its transaction | The use case's own test, red first |
| A committed inbound with the publisher failing, relayed once it recovers, with two loops; the `40001` on a concurrent `settle` | Integration, on the real driver |

## Alternatives

| Alternative | Why not |
|-|-|
| An owed state per domain row (`coding_tasks.start_owed`, a hold's `resolved` state) | One state, sweeper and failure table per emitter for the same obligation; a deleted or advanced row has nowhere to hold it. |
| No status: delete on relay, refused rows dropped | A refusal would vanish, against "a failed state records why". |
| A relayed status or a `relayed_at` timestamp | An UPDATE per event, a table growing with every inbound, and a pruning job, for history Temporal keeps, within its retention, of the events that reached a workflow. |
| Reconcilers everywhere | Used where the consumer needs only state. An event that starts work (a turn, an execute run) would need a reconciler per consumer. |
| CDC or logical replication (`pg_logical_emit_message`) | Commit order and no relay table, for a replication slot, a decoding consumer and slot monitoring, at a volume a polling sweep covers. |
| Temporal alone: the edge starts an `emit:<eventId>` workflow | Starting it is itself a call that can fail after the commit. |
| A post-commit relay plus a Schedule sweep with a grace | Two paths racing over a grace heuristic, and recovery that needs the Schedule and worker, which are down exactly when Temporal, the target, is. |
| A claim with `FOR UPDATE SKIP LOCKED` | Prevents duplicates the guards absorb, at the cost of a transaction held across the publish. |
