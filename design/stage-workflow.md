# The Stage on Temporal `[confirmed]`

Slice 6b of [orchestration-temporal.md](orchestration-temporal.md#migration-record-confirmed): `pipeline-stage-runner` as a Temporal workflow on the conversation's turn lane. A stage's agentic turn is a `turns` row driven by the chat turn's body and activities ([turn-workflow.md](turn-workflow.md)); this doc says what the stage adds around it, what it changes in the turn, and what it leaves out. The run's lifecycle, gates and artifacts are [pipelines.md](pipelines.md)'s. Paths are under `apps/server/src/`.

History holds ids, kinds, counts and statuses only, as [turn-workflow.md](turn-workflow.md) states it, for pipelines as for turns: no pipeline name, stage slug, prompt, artifact, notice text or validation message reaches a workflow id, an argument, a result, a signal, an update, a query, an emitted event, a failure detail or a log line the stage's code writes ([Logs](#logs)).

## Decision: the stage turn is a turn

A stage turn is a `turns` row with `batch_source = 'pipeline'`, opened by the stage workflow instead of admission and driven by the turn workflow's body from `decide` on. Decided by the owner. Its iterations, tool calls and inputs are the turn tables' rows, so a retry replays the committed call plan with the chat turn's windows: the iteration in flight re-bills, a `safe` call whose result was lost runs again with its key, and a `once` call started and not settled reads `unknown`.

**Why not stage-owned rows.** Every turn activity is bound to the `turns` row. The store guard of every iteration and tool write reads the turn `FOR SHARE` and compares its `pauses` with the lease's generation (`agent/store/turn-iterations.ts:1025-1053`); `llmIteration` loads `turn_inputs` and `user_message_id` by turn (`agent/handle-message/llm-iteration.ts:165-180`); the stream key is the turn's `execution_key` (`agent/handle-message/turn-stream-context.ts`); the reconciler's delivery scan joins `reply_deliveries` to `turns.reply_message_id` (`agent/store/turn-reconcile.ts:145`). Stage-owned rows need either a second copy of those use cases and their store transitions, or an owner union through every guard, plus a durable generation of their own so that a re-driven stage outranks a dead attempt's lease. A `turns` row has all of it.

**Why one workflow per function, sharing a body.** The stage has its own trigger (`pipeline/stage.due`), steps with no turn (load, the origin wait, the gate) and an ending after the turn (artifact, advance); the turn has admission and its own ending. Two workflow types, `turnWorkflow` and `pipelineStageWorkflow`, call one body (the turn's `decide`, `pausable`, iteration loop, controls and exits), `runTurnBody` in `agent/handle-message/turn-body.ts`, with the opening, the preparation, the ending, what follows Fail and the continue-as-new passed in. No child workflow: Temporal advises "There is no reason to use Child Workflows only for code organization" ([Child Workflows](https://docs.temporal.io/child-workflows)), and the turn's `execution_key` already is its workflow's id, which a child would make a second id for.

| The stage path | |
|-|-|
| **Shares** | The `turns` row and its child tables; leases and generations; `llmIteration`, `toolCall`, `completeIteration`, `degradedReply`, `finishStream`, `resolveReplyTargets`, `persistTurn`, `deliverToSession`, `failDelivery`, `loadTurnFlags`, `pauseTurn`, `resumeTurn`, `notifyPaused`, `failTurnAndArm`; `decide`, `pausable`, the pause timer and ceiling; `turnControl`, `cogmo turn resume` and `abandon`; the exit's writes, non-cancellable and retried without limit; `reply_deliveries` and their delivery policy; the reconciler's held, settlement and delivery scans; `turn-retention`; liveness's open turns; continue-as-new; attempt logs and the heartbeat rule |
| **Replaces** | Admission with `openStageTurn`; `prepareTurn` with `prepareStageTurn`; the chat ending's `announceReply` with the stage ending (artifact, advance, the run's notice); `notifyTurnFailure` with `notifyStageRun`; Fail's cooldown write with the run's failure |
| **Does not inherit** | Routing and debounce: `pipeline/stage.due` starts it. Interrupt and the busy policy: `chk_turns_interrupt` admits only `user` turns and `routeWake` routes a held non-`user` turn as under `queue` (`asksToInterrupt`), so a message sent during a stage waits for it. The cooldown: a stage turn probes, arms and clears none. `response/ready`: a stage reply arms no idle timer. The degraded reply: a degraded stage fails its run |
| **Inherits by choice** | `/repair` resumes a paused stage turn, as it resumes any held paused turn: it is the user's retry-now ([Pausing](#pausing-abandon-and-cancel)) |

## Units

| Unit | Durable id | Storage |
|-|-|-|
| A run | `pipeline_runs.id` | `pipeline_runs` |
| A stage execution | The cursor `(run_id, stage_index, iteration)`; its event id `pipeline-stage-due-<runId>-<stageIndex>-<iteration>` | `pipeline_runs` at that cursor: `stage_phase` and `stage_checkpoint` |
| A stage job | Its workflow id, `flowWorkflowId("pipeline-stage-runner", <event id>)` (`temporal/flow/dispatcher.ts`) | History; its turn's `execution_key` |
| A stage turn | `turns.execution_key`, the stage job's workflow id | `turns` with `batch_source = 'pipeline'` |
| The stage's prompt | The inbound keyed `pipeline:<runId>:<stageId>:<iteration>`, `source = 'pipeline'`, `exempt` | `inbound_messages`; the turn's user row in `messages` |
| A gate | The gate key `<runId>:<stageIndex>:<iteration>` | `pipeline_runs` at `waiting_gate` |
| A gate waiter | `(gate key, waiter)`, `waiter` a generation in the `gate` checkpoint | The checkpoint; its workflow `pipeline-gate-waiter:<gateKey>:w<waiter>` |

Iterations, tool calls, leases, pauses and reply deliveries are the turn's units. A stage execution holds at most one stage turn at a time. Fail of a stage turn fails its run, so a second turn opens at its cursor only after a handover's restart ([temporal-rebuild.md](temporal-rebuild.md#stages)).

A job owns the held turn whose `execution_key` is its workflow id, which is unique, and nothing else: the cursor, the phase and the `turnId` guard every write to the run. The lane runs one job of a conversation at a time and refuses a retained id (`REJECT_DUPLICATE`, `temporal/flow/lane.workflow.ts`), so two jobs of one cursor need an operator's resume, a handover's re-arm, or a redelivery past retention, which starts a new execution under the old id and drives the turn that id owns.

## Storage

**`turns`.** `turn_batch_source += 'pipeline'`. A pipeline turn's `inbound_ids` is its prompt's inbound, which is `exempt` (`chk_inbound_batch_exempt`), so Complete and Fail move no own row, only a chat turn's (`completeTurn` and `failTurn`, `agent/store/turns.ts`). `probed_cooldown_epoch` is NULL. Fail of an abandoned pipeline turn owes the settlement wake as any abandoned turn's (`chk_turns_settlement_wake`): with no deferred chat row the wake routes nothing. No CHECK names the new value, so one migration carries it.

**`turn_inputs`.** `FrozenTurnInputsSchema.pins.prompt` is `{ kind: "epoch", snapshotId }` for a chat turn, `{ kind: "own", rendered }` for a stage turn, which sends the system prompt its stage assembles over its narrowed tools and opens no epoch. Its reply's stored head has a `base` of its own, so the conversation's next chat turn opens a `configuration` epoch (`checkTurnHead`, [prompt-caching.md](prompt-caching.md)). `rebuildTurnView` reads the epoch's snapshot or the frozen text; under an `own` prompt it strips the thinking before the turn's row only when `pins.attachmentCutoff` is set, the stage turn's rule ([prompt-caching.md](prompt-caching.md) → source (d) → Stage turns), and a rewritten view needs no epoch. Two values follow `batch_source` (`requestClass`): the cache intent, `turnCacheIntent(conversationId, "stage")` for a pipeline turn, which sets the shorter retention, and the `site`, `"stage"`, under which its requests' server mismatches, its forks' included, count and the in-turn head check logs. `[proposed]` Stage turns move to `epoch`, which ends the `configuration` epoch above ([prompt-caching.md → One Prefix per Conversation](prompt-caching.md#one-prefix-per-conversation-proposed)).

**The Observer** reads a failed pipeline turn's user row: the turn-start scan (`listOpenTurns`, `agent/store/turn-observations.ts`) excludes the user row of a failed `user` or `scheduled` turn, because a later turn re-answers it. No later chat turn answers a stage's prompt; a restarted stage's new turn writes a user row of its own over the same inbound, and the Observer groups both rows into one unit by its cursor.

**`pipeline_runs`** gains the approved columns and, by [Open questions](#open-questions) 1, `stage_phase`:

| Column | Type | |
|-|-|-|
| `stage_index` | integer NOT NULL, `CHECK (stage_index >= 0)` | The position of `current_stage` in the pinned definition, written with it. The migration backfills it from each run's definition; a terminal run whose stage is absent (`unknown_stage`) gets 0. A non-terminal run the backfill can't place is refused by the boot guard before any migration ([Cutover](#cutover)) |
| `origin_turn_id` | UUID FK `turns.id`, nullable | The turn whose `start_pipeline` call opened the run, from `ToolCallContext.turnId` (`agent/tools.ts`); NULL for a run opened with no turn, and on every run the cutover finds |
| `stage_phase` | `pgEnum('stage_phase', ['none', 'gate', 'turn', 'ended'])` NOT NULL | The stage execution's status at the cursor ([States](#states)). The migration writes `gate` on `waiting_gate` runs and `none` elsewhere |
| `stage_checkpoint` | JSONB, `StageCheckpointSchema`, nullable | The phase's data. NULL in `none` |

`StageCheckpointSchema`, discriminated on `kind`, which equals `stage_phase`; every variant carries `stageIndex` and `iteration`:

| `kind` | Extra |
|-|-|
| `gate` | `waiter`: integer ≥ 0, the current waiter's generation |
| `turn` | `turnId`: the stage's turn |
| `ended` | `turnId`: the turn, completed with a reply, whose artifact the run is owed |

A run made terminal keeps its phase and checkpoint, which only replays read; a run its turn's degraded or truncated ending failed keeps `turn`, naming a `completed` turn. A gate's claim clears both, so a run a gate completes or cancels ends in `none`.

```sql
CHECK chk_pipeline_runs_stage_phase:
  (stage_phase = 'none') = (stage_checkpoint IS NULL)
  AND (status <> 'waiting_gate' OR stage_phase = 'gate')
  AND (stage_phase <> 'gate' OR status IN ('waiting_gate', 'failed', 'cancelled'))
  AND (stage_phase NOT IN ('turn', 'ended') OR status IN ('running', 'completed', 'failed', 'cancelled'))
  AND (stage_checkpoint IS NULL OR (stage_checkpoint->>'kind' = stage_phase::text
    AND jsonb_typeof(stage_checkpoint->'stageIndex') = 'number'
    AND stage_checkpoint->>'stageIndex' = stage_index::text
    AND jsonb_typeof(stage_checkpoint->'iteration') = 'number'
    AND stage_checkpoint->>'iteration' = iteration::text) IS TRUE)
  AND (stage_phase <> 'gate' OR (jsonb_typeof(stage_checkpoint->'waiter') = 'number'
    AND stage_checkpoint->>'waiter' ~ '^(0|[1-9][0-9]{0,8})$') IS TRUE)
  AND (stage_phase NOT IN ('turn', 'ended') OR (jsonb_typeof(stage_checkpoint->'turnId') = 'string') IS TRUE)
```

`IS TRUE` makes a missing field a violation, not `UNKNOWN`. The cursor and the waiter must be JSON numbers, so a string `"0"` is refused, and nothing casts the JSON, so no malformed value raises in place of the violation. Nine digits keep the waiter a safe integer, past any count of operator resumes. The turn id's format is Zod's alone.

`chk_pipeline_runs_parked_gate_unclaimed` compares the claim's gate key with `id || ':' || stage_index || ':' || iteration`. The migration that rewrites it runs, between the generated `DROP CONSTRAINT` and `ADD CONSTRAINT`, a commented data statement setting `gate_resolution = NULL` on every run: a claim only lets the resolver that wrote it recognise its own commit on a retry, no resolver crosses the cutover, and a retained slug-form claim of an earlier gate can equal a later gate's index-form key when a stage is named with a number.

## States

**Lock order:** `conversations`, `turns`, `turn_iterations`, `turn_tool_results`, `pipeline_runs`. A run transition outside a turn locks only `pipeline_runs`. Each locks the row (`SELECT … FOR UPDATE`), checks its guard and writes by id, which under the row lock and REPEATABLE READ is the conditional UPDATE ([pipelines.md → Run lifecycle](pipelines.md#run-lifecycle-confirmed)). Every guard reads `status`, the cursor, `stage_phase` and the checkpoint's `turnId` and `waiter`, the turn id as text (`stage_checkpoint->>'turnId'`), so Fail's arm never decodes a checkpoint.

The run's statuses are [pipelines.md → Data Model](pipelines.md#data-model-confirmed)'s; `queued` and `waiting_event` are never set. The stage turn's are the turn's ([turn-workflow.md → States](turn-workflow.md#states)): `open`, `paused`, `completed`, `failed`; never `interrupted`.

```mermaid
stateDiagram-v2
  [*] --> none: start, advance, the gate's approval
  none --> gate: parkStageAtGate
  gate --> gate: resume, or a handover's re-arm (waiter + 1)
  gate --> none: the resolver moves the cursor
  none --> turn: openStageTurn
  turn --> none: a handover's restart, T abandoned
  turn --> ended: Complete, on a reply
  ended --> none: finishStage advances
  none --> [*]: run terminal
  gate --> [*]: a failed timeout resolution, run failed
  turn --> [*]: Fail, or Complete on a degraded or truncated ending, run failed
  ended --> [*]: finishStage completes, or run failed
```

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `running`, `none` | `insertOrRecoverRun` (`start_pipeline`) | Keyed insert on `idempotency_key` | First stage, `stage_index = 0`, `origin_turn_id`; the owed `pipeline/stage.due` |
| `none` | `waiting_gate`, `gate(0)` | `parkStageAtGate` | `running` at the cursor, the stage a gate | The owed `pipeline/gate.pending`, waiter 0 |
| `gate(w)` | `gate(w + 1)` | `cogmo pipeline resume` | `waiting_gate` at the gate and waiter w the command read first | The owed `pipeline/gate.pending`, waiter w + 1 |
| `gate(w)` | `gate(w + 1)` | A handover's re-arm | `waiting_gate` at the listed gate and waiter w, read again under the row's lock; the handover's row still `rearming` | The owed `pipeline/gate.pending`, waiter w + 1 |
| `gate(w)` | `running` at the next cursor, `none`; or `completed` or `cancelled`, `none` | The gate resolver ([pipelines.md](pipelines.md#run-lifecycle-confirmed)) | `waiting_gate` at this gate key; a timeout only from waiter w | The claim UPDATE sets `running`, `gate_resolution`, `none` and a NULL checkpoint at once, since the CHECK holds per statement; the same transaction then advances, completes or cancels, and records the owed `pipeline/gate.settled` for w, which the use case read before the claim, and the owed next `pipeline/stage.due` |
| `gate(w)` | terminal `failed` (`gate_resolution_error`) | `inspectFailedPipelineGate`, after waiter w's timeout resolution ran out of attempts (`agent/pipeline/gate-resolver.workflow.ts`) | `waiting_gate` at this gate key, waiter w | `failure_detail`, the failure's type |
| `none` | `turn(T)` | `openStageTurn` (job J) | Under the conversation write, no held turn (`uq_turns_open`); `running` at the cursor | The prompt's inbound (keyed); the `turns` row (keyed on `execution_key`, J's workflow id), `open`, `pauses = 0` |
| `turn(T)` | `ended(T)` | Complete's arm, in `persistTurn`, T's last iteration final | Complete's, then `running` with `turn` naming T | Complete's writes |
| `turn(T)` | terminal `failed` (`turn_degraded`, `turn_truncated`), phase and checkpoint kept | Complete's arm, T's last iteration degraded or cut at the output cap | The same | Complete's writes, T `completed`; `failure_detail` the degrade reason, null for `turn_truncated` |
| `turn(T)` | terminal `failed` (`stage_error`) | Fail's arm, in `failTurnAndArm` | Fail's, then `running` with `turn` naming T | Fail's writes for a pipeline turn; `failure_detail` the turn's fail kind |
| `turn(T)`, T `open` or `paused` | `none`, T `failed` `abandoned` | `restartStage`, in a handover's re-arm ([temporal-rebuild.md](temporal-rebuild.md#stages)) | The handover's row still `rearming`; under the conversation write, `running` with `turn` naming T | Fail's writes on T and its rows, its owed settlement wake; the owed `pipeline/stage.due` under the handover's id |
| `ended(T)` | `running` at the next cursor, `none`; or terminal `completed` at the last stage | `finishStage` | `running` at the cursor, `ended` naming the T it converted | `stage_outputs[stage]`; on an advance `current_stage`, `stage_index`, `iteration` and the owed next `pipeline/stage.due` |
| `ended(T)` | terminal `failed` (`artifact_invalid`) | `finishStage` | The same | `failure_detail` (the validator's errors, or that the JSON holds a null character or nests too deep to store) |
| `none`, `ended(T)` | terminal `failed` | `failStageRun`, called by the job or by its lane report | `running` at the cursor, and the phase as in From | `failure_reason`, `failure_detail` (a closed kind) |
| any | terminal | An operator's statement; a future cancel surface | Its own | `status`, `failure_reason`; phase and checkpoint kept |

Illegal: every other transition. `running` with `turn` naming a terminal turn is unreachable, since Complete, Fail and the restart move the phase in the transaction that ends the turn.

### Run ownership

Who may write the run, by what each actor reads. J is the asking job's workflow id; T is the turn the checkpoint names, "own" when its `execution_key` is J. Bold cells write; every other cell returns its verdict and writes nothing.

| Actor | `running`, `none` | `running`, `turn` T | `running`, `ended` T | `waiting_gate`, `gate(w)` | Elsewhere: another cursor, terminal |
|-|-|-|-|-|-|
| `openStageTurn` (J) | **Open T, `turn(T)`** → `opened`; a turn holds the conversation → `held` | Own: `opened`, its replay. Another's: `held` | `stale` | `stale` | `stale` |
| Complete's arm (turn T) | `run_moved` | Names T: **`ended`** → `ended`, or **run `failed`** → `failed`. Another turn: unreachable (`uq_turns_open`), `run_moved` | Names T: its replay → `ended`. Another's: `run_moved` | `run_moved` | `ended` naming T, terminal: its replay, `ended`. `failed` `turn_degraded` or `turn_truncated` with `turn` naming T: its replay, `failed`. Else `run_moved` |
| Fail's arm (turn T): the turn's exit, the lane report, the reconciler | `left` | Names T: **run `failed`** → `failed`. Another turn: `left` | `left` | `left` | `failed` `stage_error` with `turn` naming T: its replay, `failed`. Else `left` |
| `finishStage` | `stale` | `stale` | **Advance** → `advanced`, **complete** → `completed`, or **run `failed` `artifact_invalid`** → `invalid`. Another turn than the one it converted: `stale` | `stale` | Its replays: another cursor → `advanced`, since a cursor leaves an ended stage only by its finish; `completed` in `ended` → `completed`; `failed` `artifact_invalid` in `ended` → `invalid`. Else `stale` |
| `failStageRun` (J) | **Run `failed`** → `failed` | Own: `own_turn`, the turn's Fail to write. Another's: `left` | **Run `failed`** → `failed` | `left`: a committed park outlives its job | `failed` at the cursor, whatever the reason: `already_failed`. `completed` in `ended`: `already_completed`. Else `stale` |
| `cogmo pipeline resume` | Sends `pipeline/stage.due` under a resume id | `turn_held`: names `cogmo turn resume` and `abandon`, sends nothing | Sends `pipeline/stage.due` under a resume id | **`gate(w + 1)`**, the owed `pipeline/gate.pending` w + 1 | `not_resumable` |
| A handover's re-arm | The owed `pipeline/stage.due` under the handover's id | T held: **`none`**, T `failed` `abandoned`, the same owed event | The same owed event | **`gate(w + 1)`**, the owed `pipeline/gate.pending` w + 1. Another waiter than the one listed: `superseded` | Nothing |
| `parkStageAtGate` | At a gate stage: **`waiting_gate`, `gate(0)`** → `parked` | `stale` | `stale` | `parked`, its replay | `stale` |
| The gate resolver | `stale` | `stale` | `stale` | A tap, or waiter w's timeout: **claim and resolve**. Another waiter's timeout: `stale` | `stale`, the shared outcome ([Ids and events](#ids-and-events)) |
| The failed-resolution inspection | `stale` | `stale` | `stale` | A tap: `parked`. Waiter w's timeout: **run `failed` `gate_resolution_error`** → `failed`. Another waiter's: `stale` | `failed` `gate_resolution_error` at this gate key with this waiter: `failed`, its replay. Else `stale`, the shared outcome |
| Waiter w′ (`isPipelineGateParked`) | `left` | `left` | `left` | w′ = w: `parked`. Else `left` | `left` |

**A spent job.** A job whose own turn (by `execution_key`) is terminal and isn't the one the checkpoint names is `spent`: a handover restarted its stage, or the run went on without it. `openStageTurn` checks it before every cell above and returns `spent`; `failStageRun` checks it at `none` and `ended` and returns `left`. A job with no turn of its own, such as one that resumed an ended stage, keeps its authority. `finishStage` doesn't check it: it converts the reply of the turn the checkpoint names, whichever job asks.

Each actor under a late attempt, a reused workflow id and its own retry:

| Actor | An old attempt released last | A new execution under the same workflow id | A retry after its own commit |
|-|-|-|-|
| `openStageTurn` | Opens only a `none` cursor, and then the turn is held with a closed owner: the lane report or the reconciler fails it. After any later phase, `stale` | `opened` while the checkpoint names the turn the id owns and it is held: its rows replay. That turn terminal and not the checkpoint's: `spent`. Else as the phase says | `opened` |
| Complete's and Fail's arms | Keyed on T: they write only `turn` naming T | The same: `execution_key` is unique, so the id never holds a second turn | `ended` or `failed`, read back from the row |
| `finishStage` | The phase or the cursor moved: no write. Two attempts, or two jobs, in `ended`: each can bill a conversion, the first commit wins and the other reads it back | The same | `advanced`, `completed` or `invalid`, billing nothing |
| `failStageRun`, from the job or its report | Fails a `none` or `ended` cursor, whichever job drives it; a job on it or queued behind it then reads `failed`. Leaves another job's turn. A `spent` job, `left` while the run runs at its cursor; past a moved cursor, `stale` | Fails the same phases, unless the id is `spent`: `left`. The turn the id owns reads `own_turn` | `already_failed`, and the notice is sent |
| `parkStageAtGate` | `parked` while the gate stands, `stale` after | `loadStageRun` reads `stale` first | `parked` |
| The gate resolver, the inspection | A timeout is bound to its waiter: `stale` once a resume or a claim moved the row | Each waiter's timeout has its own event id. A tap redelivered past retention acts on the same gate, or reads `stale` | The recorded claim; `failed` |
| A resume, a handover's re-arm | — | Each starts a new waiter id | A second supersedes the first: the gate moves once more, and the earlier waiter stops at its next successful check. A second re-arm of a stage finds no held turn and records the same event id |

Accepted residuals of guarding `none` and `ended` on the cursor and phase alone. In the first three the run ends `failed` with its notice, and the user starts the pipeline again:
- **A dead job's late report.** The lane frees its slot before the report has run, so a job terminated by an operator who resumes the run at once can have its report fail the run the new job is driving.
- **A dead job's late `failStageRun` attempt** does the same, within the activity's timeout.
- **A late `finishStage` attempt** that found the reply invalid fails a run whose newer attempt or job would have advanced it.
- **Two live jobs in `ended`** can each bill one conversion. One advances.

**Overlapping attempts.** An activity that can fail its run or its turn must not do harm when two of its attempts run at once:

| Activity | Can overlap do harm? | Why |
|-|-|-|
| `finishStage` | Yes, bounded: a second conversion is billed, and an invalid one that commits first fails a run the other would have advanced | `scheduleToCloseTimeout` equal to `startToCloseTimeout` leaves no attempt after a start-to-close timeout. An attempt whose heartbeat stopped can still overlap its retry. Accepted: it needs a stalled worker that recovers and two conversions that disagree, and the row lock keeps the first commit whole |
| `failStageRun` | No, within one job | Every attempt writes the same failure, and the second reads `already_failed`. One that outlives its job is the residual above |
| `persistTurn` (Complete's arm) | No | Its verdict on the run is read from T's stored iterations under the conversation write, so every attempt decides the same, and the second reads it back |
| `failTurnAndArm` (Fail's arm) | No | It writes only a held T and a run in `turn` naming T, and the second attempt reads the first's back |
| `openStageTurn`, `parkStageAtGate`, `prepareStageTurn` | No | They fail neither the run nor the turn |

Every cell is a value: no actor throws on a row it can read. The one unlimited write is Fail's arm inside `failTurnAndArm`, already an unlimited exit ([temporal.md → Activities](../.agents/rules/temporal.md#activities)); it reads only text fields.

## Ids and events

| What | Id or key | From |
|-|-|-|
| `pipeline/stage.due` | `pipeline-stage-due-<runId>-<stageIndex>-<iteration>`; data `{ runId, stageIndex, iteration, conversationId }` | The cursor. Recorded owed in the transaction that writes the cursor: `insertOrRecoverRun`, `finishStage`, the resolver's advance ([owed-events.md](owed-events.md#inventory)) |
| A resumed stage | `pipeline-stage-due-…:resume-<id the CLI mints>` | `cogmo pipeline resume`, once per invocation ([temporal.md → Ids and events](../.agents/rules/temporal.md#ids-and-events)) |
| A stage re-armed by a handover | `pipeline-stage-due-<runId>-<stageIndex>-<iteration>:handover-<id>` | The cursor and the `orchestration_cutovers` row's id, so no `turns` row holds its job's `execution_key`. Recorded owed |
| The stage job, the stage turn's `execution_key`, the stream key, `reply_deliveries.owner_workflow_id` | `flowWorkflowId("pipeline-stage-runner", <event id>)` | The dispatcher |
| The prompt's inbound | `pipeline:<runId>:<stageId>:<iteration>` | The cursor; a Postgres key, never in history |
| Tool calls | `<prompt inbound id>:i<n>:p<position>:<digest>` (`toolCallKey`) | The turn's |
| `pipeline/gate.pending` | `pipeline-gate-pending-<gateKey>:w<waiter>`; data `{ runId, gateKey, waiter, conversationId, timeoutMs, onTimeout }` | Recorded owed with the park, the resume and the re-arm |
| The waiter | `pipeline-gate-waiter:<gateKey>:w<waiter>` | The dispatcher's idempotency on `<gateKey>:w<waiter>`; `cancelOn` `pipeline/gate.settled` keyed the same |
| The gate prompt | `pipeline-gate-prompt:<event id>` | `where: waiter === 0`: a later generation posts no keyboard |
| The timeout's `pipeline/gate.resolved` | `<gate.pending id>:pipeline-gate-waiter:emit-timeout-resolution` (`agent/pipeline/gate-waiter.workflow.ts:104-110`); data `{ runId, gateKey, decision, waiter }` | The waiter's own event, so each generation's is distinct |
| A tap's `pipeline/gate.resolved` | Keyed on the gate and the decision; data `{ runId, gateKey, decision }` | The tap edge |
| `pipeline/gate.settled` | `pipeline-gate-settled-<gateKey>:w<waiter>`; data `{ gateKey, waiter }` | Recorded owed with the claim, for the waiter it found |
| The settlement wake | `turn-settled-<turnId>` | The turn's |

The keyed inserts are the prompt's inbound (`ON CONFLICT (idempotency_key)` with `targetWhere: idempotency_key IS NOT NULL` to match the partial index `uq_inbound_idempotency_key` (`transport/store/schema.ts`), as `DrizzleTransportStore.#insertKeyedInbound` does, and a no-op SET), the stage turn (`ON CONFLICT (execution_key)`), the run (`insertOrRecoverRun`) and every owed event ([store-pattern.md](../.agents/rules/store-pattern.md#keyed-inserts)). Every gate activity returns a closed verdict and loads names in its body: the resolver's `ResolveGateOutcome` keeps `kind`, `status` and the next cursor, and the resolution and its inspection share one `stale` outcome, `{ status, stageIndex, iteration, gateStageIndex, gateIteration, nextStageIndex, pastGate, appliedByThis }`, from which the workflow rebuilds the notice that a resolution which committed and lost its result still owes; its notices are built inside `notifyPipelineGate({ runId, gateKey, notice })`, where `notice` is a kind.

**Waiter generations.** Every waiter has its own id, so the dispatcher's `REJECT_DUPLICATE` start and its one-id `cancelOn` serve unchanged: no dispatcher change. A waiter checks `isPipelineGateParked({ runId, gateKey, waiter })` before each reminder and before its timeout, and stops when its generation is not the row's. A check out of attempts is unknown ownership: it skips that reminder, and lets the timeout through, which the resolver and the inspection apply only from the row's waiter, under the row lock. So two live waiters never resolve twice, and a superseded waiter sends at most the one reminder whose check passed before the resume; that reminder can post up to five times, its activity's attempts, when results are lost, as any reminder can. A resumed waiter's timeout event has an id of its own, so no closed resolver swallows it.

**The keyboard.** `postPipelineGatePrompt` posts only while the run is parked at the event's gate key, whatever the waiter, so a delayed prompt still reaches a resumed gate. Residuals: `pipeline/gate.pending` redelivered past retention, the gate still parked, posts a second keyboard, and both settle the same gate; a resume or the re-arm posts none, so a gate whose keyboard never posted has its reminders and its timeout.

**Tap edge.** A button's `callback_data` carries the run id, the action and `gateToken`, the first 8 hex of SHA-256 over a gate key (`agent/pipeline/gate-keyboard.ts`). A keyboard posted from the major uses `pipe2:<runId>:<action>:<token>` over the index-form key, 59 bytes at most against Telegram's 64 ([InlineKeyboardButton](https://core.telegram.org/bots/api#inlinekeyboardbutton)); one posted before the cutover is `pipe:` over the slug-form key. The edge compares a `pipe2:` token only with the index-form token of the run's current gate, and a `pipe:` token only with its slug-form token, then emits the index-form key. Residual: two gates of one run whose tokens collide (2^-32) accept each other's buttons.

## The workflow

`pipelineStageWorkflow` in `agent/pipeline/stage-runner.workflow.ts`: `defineFunction({ id: "pipeline-stage-runner", trigger: "pipeline/stage.due", workflowType: "pipelineStageWorkflow", concurrency: conversationTurnLane })`, the lane `handle-message` declares (`agent/turn-functions.ts:21-25`), exported for it. The dispatcher derives a lane's id from its scope and key, not the function (`laneId`, `temporal/flow/dispatcher.ts`), so stage jobs and chat turns of one conversation share one queue, and the lane runs one stage of a run at a time.

**Input:** the event; after a continue-as-new, the turn's carry. J is the job's workflow id.

```
load: loadStageRun(cursor)
  stale | failed                → done (skipped)
  invalid { reason }            → endStage(reason)
  ended                         → the stage ending
  agentic | gate { originTurnId }
if stageIndex = 0 and originTurnId, once: up to 15 × (readOriginTurn; sleep 2 s) until ready
gate    → parkStageAtGate → parked | stale → done
agentic → nonCancellable(openStageTurn(cursor, J))
  opened { turnId }             → the turn body
  held { turnId }               → sleep 1 min, load; at 60 min endStage(stage_error, conversation_held)
  stale                         → load; past 60 waits, held or stale, unreachable (open_stale): the workflow fails
  spent                         → done (stale)
  conversation_not_found        → done (skipped)

the turn body: decide; pausable(prepareStageTurn); the iteration loop;
  finishStream(complete) → resolveReplyTargets → persistTurn → deliverToSession × owedDeliveryIds
  persisted { stage: ended }            → the stage ending
  persisted { stage: failed }           → notifyStageRun(failed)
  persisted { stage: run_moved }        → done (stale)
  turn_failed, or decide's terminal     → settled

the turn's exit(kind) = finishStream(failed); nonCancellable(failTurnAndArm(J, kind))
  failed { stageRun: failed }              → notifyStageRun(failed)
  failed { stageRun: left } | conversation_not_found → done
  settled                                  → settled
  no_turn                                  → unreachable: the workflow fails, and the lane reports it

settled, another writer ended the turn: loadStageRun(cursor)
  ended → the stage ending | failed → notifyStageRun(failed) | stale → done | invalid { reason } → endStage(reason)
  agentic | gate                           → unreachable: the workflow fails

the stage ending, cancellable, after the turn body returned:
  finishStage(cursor) → advanced: done | completed: notifyStageRun(completed)
                      | invalid: notifyStageRun(failed) | stale: done

endStage(reason, detail) = nonCancellable(failStageRun(cursor, J, reason, detail))
  failed | already_failed → notifyStageRun(failed)
  already_completed       → notifyStageRun(completed)
  own_turn                → failTurnAndArm(J, internal, or cancelled on a cancel): failed { stageRun: failed } → notifyStageRun(failed);
                            failed { stageRun: left } → done; settled → failStageRun again;
                            no_turn | conversation_not_found → unreachable, since the turn was just read: the workflow fails
  left | stale            → done

any stage-only activity out of attempts → endStage(stage_error, <activity>_<kind>), the kind from readActivityFailure
a cancellation thrown by the turn body, or arriving outside it
  → nonCancellable(endStage(stage_error, cancelled)); rethrow, also when that endStage, or one already running, is out of attempts
```

- **The origin wait** comes before the gate and the opening. The origin turn runs in the conversation that called `start_pipeline`, on another lane, and its reply, which follows the chat onto the run's conversation ([sessions.md](transport/sessions.md#replies-follow-a-move-confirmed)), may still be streaming. `readOriginTurn` reads `ready` once `origin_turn_id` is terminal and has no `owed` delivery row; at 30 s the stage goes on. A NULL origin is `ready`. A poll, not a signal from the turn: the turn doesn't know about runs, and 15 local reads cost less than coupling it to one.
- **A held conversation** at the open is a turn whose workflow is closed: while the stage job holds the lane no other turn's workflow runs there, and a paused chat turn holds the lane itself. The reconciler fails such a turn within its 15 minutes plus a scan. The stage waits four times that, then `endStage`, which fails a `none` run and leaves another job's `turn`, whose Fail fails the run. A turn an earlier execution of J left held is J's own: the open returns it, and the body drives it on.
- **Every phase has an exit.** Before the open and in the ending, a failure out of attempts is `endStage`. An open that committed and then ran out of attempts leaves an own turn that no body runs: `failStageRun` answers `own_turn`, and the turn's Fail ends both. In the turn body it is the turn's exit, and a turn that had already completed (`settled`) goes back to the stage ending from the checkpoint, unless the job is cancelled ([Pausing, abandon and cancel](#pausing-abandon-and-cancel)). `failStageRun` out of attempts fails the workflow, and its lane report calls the same use case.
- **The run's notice is at least once.** It follows every verdict that finds the run `failed` at this cursor, this write's or an earlier one's, so a lost activity result can repeat the notice and never skips it. At least one attempt is made, not one delivery: `notifyConversation` logs a failed send and returns (`transport/delivery-router.ts`), so the activity's three attempts cover the reads before it, as for every other notice. A completion notice can go out three times: the job's, the one its `cancelled` ending sends when the cancel arrives during the first (`already_completed`), and the lane report's. A lost activity result can repeat each.
- **Phases** through `stageStateQuery`: `{ kind: "loading" }`, `{ kind: "origin_wait" }`, `{ kind: "opening" }`, `{ kind: "turn"; phase: TurnPhase }`, `{ kind: "ending"; step: "finish" | "fail_run" | "notify" }`, `{ kind: "done"; outcome }`. `turnStateQuery` answers as the turn's body does. `turnControl` reads `admitting` before the turn opens and `finishing` from `finishStream(complete)` on, so an abandon outside the turn is refused `phase`.
- **Continue-as-new** is the turn body's: the carry is under 1 KB and the event is passed again. A stage's history is the turn's bound, a dozen events of its own, and two bounded polls: at most 15 origin reads and 60 one-minute waits on a held turn, each a few events.

### Pausing, abandon and cancel

- **A pausing kind pauses the stage turn**, as a chat turn's: the run stays `running`, the lane and the conversation are held, the first pause sends the pause notice to the run's sessions, and the timer, `cogmo turn resume <conversation-id>` or `/repair` in the run's conversation resumes it. At the 24 h ceiling or `MAX_PAUSES` the turn fails with its kind, and Fail fails the run `stage_error`.
- **The stage-only activities never pause.** `finishStage`'s provider failures are read with `readActivityFailure(error, StageActivityErrorSchema)`; out of attempts, any kind is `endStage(stage_error, finish_<kind>)`. The turn is over, and nothing holds the lane to wait for.
- **`cogmo turn abandon <conversation-id>`** abandons a held stage turn: Fail `operator`, whose arm fails the run; then `notifyStageRun(failed)`. It stops a run mid-stage.
- **A run made terminal under a running stage** (an operator's statement; a future cancel surface): the turn runs to its end, Complete returns `run_moved` and the stage ends `stale` after delivering, or Fail returns `left`. A cancel surface cancels the run and then abandons the stage turn through `turnControl`; `cancelOn` can't reach a laned job (`temporal/flow/define.ts`).
- **A native cancel wins.** The turn's parts record what `persistTurn` or Fail returned; the stage ending runs only after the turn body returns, in a cancellable scope. Before `persistTurn`, the cancel is the turn's cancel exit, Fail `cancelled`, whose arm fails the run. When the turn body throws the cancellation, whether its Fail failed the turn or found it `settled`, or when the cancel arrives in the ending or outside the turn, the workflow runs `endStage(stage_error, cancelled)` with the notice, non-cancellable, and rethrows. So a cancel that arrives before `finishStage` starts bills no conversion and advances nothing. One that arrives while it runs races its commit: a `finishStage` that commits before the signal reaches it moves the run on, `failStageRun` reads `stale` or `already_completed`, and the next stage runs, as if the cancel had come a moment later. An `endStage` out of attempts under a cancel, its own or one already running for another failure, is logged by its kind and the workflow still ends cancelled, so its lane report fails the run `report_cancelled`. A failure that is no cancel still goes on to the ending from a `settled` turn.

### The lane report

`report-stage-failure` on `flow/function.failed`, `where: functionId === "pipeline-stage-runner"`, `concurrency: { scope: "turn-report", key: conversationId, limit: 1 }`, the turn report's scope and limit, so the two reports of one conversation queue together. Its workflow is `endStage(stage_error, report_<reason>)` for the failed job, `jobId`, with the turn report's fail kind for an `own_turn` (`reportFailKind`, `agent/handle-message/turn-report-kind.ts`): one use case decides for the job and for its report, and no report activity exists. A `spent` job's report leaves the restarted run while it runs at that cursor; once the cursor has moved or the run has ended, the usual verdicts apply ([Run ownership](#run-ownership)). A child that never started is reported under its `jobId` too: its report fails a `none` or `ended` run, and an own turn an earlier execution of the id left held. A cancel of the report itself lets its `endStage` finish, then ends it cancelled. The report sends the failure notice on `failed` and `already_failed` and the completion notice on `already_completed`, so a job that sent its own, a cancelled one included, is followed by a repeat.

A run an operator ended while a terminated job's turn was held reads `already_failed` or `stale` here, and the reconciler fails the turn.

**The reconciler** sends the run's notice too: when `abandonTurn` returns `stageRun: failed`, `turnReconcileWorkflow` runs `notifyStageRun(failed)`, best-effort. A chat turn's `abandoned` owes no notice because its settlement wake answers its rows again; a stage's prompt is `exempt`, and nothing answers it.

## Activities

Each is a use-case file under `agent/pipeline/`, registered through `createStageActivities(deps)`. The shared turn activities keep their options (`agent/handle-message/activity-options.ts`); `pausable` wraps `prepareStageTurn` and `llmIteration`. `openStageTurn`, `prepareStageTurn` and `finishStage` return `Result` with a closed error union of kinds and go through `resultActivity`, which maps provider failures as the turn's activities do. The others return plain verdicts. The workflow reads every failure through `readActivityFailure`.

| Activity | Args → result | Kind, timeouts | Attempts |
|-|-|-|-|
| `loadStageRun` | cursor → `agentic { originTurnId }`, for `none` and `turn` \| `gate { originTurnId }` \| `ended` \| `failed` \| `stale { status }` \| `invalid { reason: unknown_stage \| unsupported_stage }` | Local, 5 s | 3 |
| `readOriginTurn` | turn → `ready` \| `waiting` | Local, 5 s | 3 |
| `parkStageAtGate` | cursor → `parked` \| `stale { status }` | 30 s | 5 |
| `openStageTurn` | cursor, workflow id → `opened { turnId, openedAt }` \| `held { turnId }` \| `stale { status }` \| `spent` \| `conversation_not_found` | 30 s, non-cancellable | 5 |
| `prepareStageTurn` | turn, generation → `prepared` \| `turn_failed` | Heartbeat, 10 min | 3 |
| `finishStage` | cursor → `advanced` \| `completed` \| `invalid` \| `stale { status }` | Heartbeat, 10 min; `scheduleToCloseTimeout` 10 min too ([Overlapping attempts](#run-ownership)) | 5, from 5 s doubling: 75 s of waits, past a short Postgres outage |
| `failStageRun` | cursor, workflow id, reason, detail kind (null for `unknown_stage` and `unsupported_stage`) → `failed` \| `already_failed` \| `already_completed` \| `own_turn` \| `left { turn \| parked \| spent }` \| `stale { status }` | 30 s, non-cancellable | 5 |
| `notifyStageRun` | run, `completed` \| `failed` → — | 30 s | 3, best-effort; a failed send is not retried |

- **`persistTurn`** returns, for a pipeline turn, `persisted { …, stage: { kind: "ended" } | { kind: "failed" } | { kind: "run_moved" } }`, and `stage: null` for a chat turn; Complete's arm reads the turn's last iteration under its lock, and its replay reads the verdict back from the run row. **`failTurnAndArm`**, and so `abandonTurn`, returns `failed { turnId, stageRun: { kind: "failed"; runId } | { kind: "left" } }`, `stageRun: null` for a chat turn, its replay reading `stageRun` back from the run row ([Run ownership](#run-ownership)); a pipeline turn's Fail arms no cooldown, so `armed` and `superseded` never come back. Both stay total.
- **`loadStageRun`** writes nothing and reports the phase. `failed` is the run failed at this cursor.
- **`openStageTurn`** reads the run for its conversation, takes the conversation's write lock and reads `spent` first. It opens a `none` cursor, writing the prompt's inbound, the turn and the checkpoint in one transaction, or returns the held turn its workflow id owns, and nothing else.
- **`prepareStageTurn`** is the stage's preparation over the turn's rows, under `preparation-fence.ts`'s fences and the generation guard `prepareTurn` keeps: the profile's model, the stage's tools narrowed by `restrictToStage` and frozen, the system prompt over them, the user row (`buildStagePrompt`, set by `setTurnUserMessage`), compaction and the summary as `compactTurn` runs them, the turn context with no recall and no voice, and `turn_inputs` last with `prompt: { kind: "own" }`.
- **`llmIteration`** of a stage turn whose first iteration the provider refuses with 400 or 413 marks the attachment originals of the user rows after the conversation's last reply up to its own (`markTurnOriginals`), as a chat turn's does.
- **`toolCall`** builds a pipeline turn's `Service` with no `pipelines` namespace ([pipelines.md → Safety](pipelines.md#safety-proposed)).
- **`finishStage`** reads the turn's reply row (`turns.reply_message_id`: its text and `messages.model`) and the pinned definition's output schema, never `turn_inputs`, which `turn-retention` may sweep before a late resume finishes the stage. It converts outside any transaction: a `json` output is one model call, or two when the first reply is refused; a `text` output, or none, calls no provider. Before each call it checks the run is still `ended` at the turn and the attempt isn't cancelled. One transaction then locks the run, checks the cursor, the phase and the `turnId`, and advances, completes or fails it, so an attempt after that commit bills nothing. Residual: when that transaction fails, the retry bills the conversion again. `invalid` writes the reason in Postgres and returns only the kind. **`notifyStageRun`** builds its text from the run's rows.

### Logs

The lines of the workflow's `log`, every stage and gate activity, the cutover's re-arm and the boot guard carry the run id, the cursor's integers, the turn id, the job id and closed kinds only: no pipeline name, stage slug, skill or tool name, prompt, artifact or validator text. A failed Telegram gate post logs the run id, the gate key, and the error's name, numeric `error_code` and stack frames, never the error: a `GrammyError` holds the request payload, the gate's text in it (`transport/adapters/telegram/pipeline-gate-poster.ts:69-79`). `notifyConversation` logs a failed notice the same way, by conversation and channel id. Captured-log tests plant a distinctive prompt, artifact, pipeline name, stage slug and validator error, and a `GrammyError` holding planted text on both sends, and assert none appears. A failed statement's bound parameters in a logged driver error are the logging layer's concern, outside this design. Residual: the skill catalogue, which every turn's preparation shares, logs a skill whose source can't be read by name, with the error (`skills/listing.ts`).

## Reply delivery

A stage reply is a turn's reply: `resolveReplyTargets` routes a `pipeline` turn as a `scheduled` one, by broadcast to every reachable session of the run's conversation (`turnRouting`, `agent/handle-message/inbound-batch.ts`), voice off; `persistTurn` records its `reply_deliveries` rows with the stage turn's `execution_key` as owner; `deliverToSession` sends each `owed` one through `sendToSession`. The chat turn's policy holds: a send out of attempts is settled `failed` by `failDelivery` and not retried, and the reconciler sends only a row left `owed`, by a job that ended before it settled the row. A stage reply that renders to nothing is refused as `nothing_to_send` like any other. The reconciler's delivery scan reads every turn's reply rows (`agent/store/turn-reconcile.ts:145`), and `turn-retention` sweeps a stage turn's child rows as any terminal turn's; the reply row, which extraction reads, stays.

## Cutover

No `turns` row is open at the cutover ([turn-workflow.md → Cutover and deploys](turn-workflow.md#cutover-and-deploys)). The boot's pipeline guard, under the bootstrap lock ahead of migrations, refuses a non-terminal run whose pinned definition or `stage_outputs` doesn't parse with the store's schemas, or whose `current_stage` is absent from that definition, and a `waiting_gate` run the re-arm can't start a waiter for: its stage is not a gate with a configuration, or the `gate` checkpoint or `pipeline/gate.pending` built for it doesn't parse. It writes nothing ([orchestration-temporal.md → Cutover](orchestration-temporal.md#cutover-proposed) has the old release's remedy). After the migrations the re-arm, which a [rebuild](temporal-rebuild.md#the-steps) runs over any phase and waiter:

| Row | Re-arm |
|-|-|
| `running` | `pipeline/stage.due` at its cursor, recorded owed under the handover's id. Its phase is `none`, so the stage runs again: the turn opens on the existing prompt inbound, writes a user row of its own beside the last release's, and re-runs its tools under their keys ([orchestration-temporal.md → Cutover residuals](orchestration-temporal.md#cutover-residuals)) |
| `waiting_gate` | `gate(0)` → `gate(1)` with the owed `pipeline/gate.pending` waiter 1: the waiter runs the gate's full timeout and reminders, and the prompt posts no second keyboard. A boot that re-arms again after a crash moves the gate once more, and the earlier waiter stops at the next check that succeeds |

## Failure modes

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| The stage job terminated before `openStageTurn` commits | `running`, `none` | The lane report fails the run; a replacement job that opened first is left alone, one that comes after finds it `failed` |
| A pre-open activity out of attempts, nothing committed | `running`, `none` | `endStage` fails the run, with the notice |
| `openStageTurn` commits, result lost | `turn(T)`, T `open` | The retry returns `opened` |
| `openStageTurn` commits, then runs out of attempts | `turn(T)`, T `open`, no turn body | `endStage` reads `own_turn`; Fail ends T and the run, with the notice |
| `openStageTurn`'s attempt outlives its terminated job | A turn held by a closed owner, or nothing | It opens only a `none` cursor: the lane report's Fail, else the reconciler's. A cursor already claimed, failed or moved reads `held` or `stale` |
| `parkStageAtGate` commits, then runs out of attempts | `waiting_gate`, `gate.pending` owed | `endStage` reads `left`; the park stands, and the relay starts its waiter |
| The conversation held by a turn whose workflow closed | `held` | The stage waits; the reconciler fails that turn, and its settlement wake follows. At 60 min `endStage`: a `none` run fails, another job's `turn` is left to its turn's Fail |
| `prepareStageTurn` or an iteration dies, or a worker dies mid-stream or mid-tool | As the turn's | [turn-workflow.md → Failure modes](turn-workflow.md#failure-modes): the stored rows replay; the iteration in flight re-bills |
| A pausing kind out of attempts | T `paused`, `running` | The lane held; the timer, `cogmo turn resume` or `/repair` resumes it; the ceiling fails T and the run |
| `persistTurn` commits, result lost | T `completed`; `ended(T)`, or the run `failed` | Complete's replay returns the verdict from the row |
| `persistTurn` commits, then runs out of attempts | T `completed`; `ended(T)`, or the run `failed`; deliveries `owed` | The exit's Fail returns `settled`, and `loadStageRun` returns `ended`, whose stage ending runs, or `failed`, whose notice is sent. The reconciler sends the `owed` rows once the job has closed |
| The job dies between a Complete that failed the run and the notice | T `completed`, the run `failed`, deliveries `owed` | The reconciler delivers the reply; the lane report reads `already_failed` and sends the notice |
| `deliverToSession` out of attempts | Its row `failed` | As the chat turn's: the transcript holds the reply, nothing retries the send, and the stage goes on to its ending. The row stays `owed`, for the reconciler, only when `failDelivery` runs out too |
| `finishStage` out of attempts | `ended(T)` | `endStage` fails the run (`stage_error`, `finish_<kind>`), with the notice. A commit whose result every attempt lost reads `already_failed`, `already_completed` or the next cursor instead |
| `finishStage`'s conversion returns and its transaction fails | `ended(T)` | Residual: the retry bills the conversion again |
| A `finishStage` attempt whose heartbeat stopped runs on beside its retry | As the first to commit left it | Residual: [Overlapping attempts](#run-ownership) |
| `failStageRun` commits, result lost | `failed` | The retry returns `already_failed`, and the notice is sent |
| `failStageRun` out of attempts | Unchanged, or `failed` | The workflow fails, or under a cancel ends cancelled; its lane report runs the same use case and sends the notice |
| No worker for 10 minutes while `finishStage` is due | `ended(T)` | Its `scheduleToCloseTimeout` ends it unrun, and the run fails `finish_internal`, with the notice. Accepted: the equal timeouts are what keeps its attempts from overlapping |
| The run keeps reading `stale` at the open after a load that found it at the cursor | As the other writer left it | Each pass goes back to `load` and counts with the waits on a held turn; past 60 the workflow fails `open_stale`, and its lane report ends the run |
| The job terminated after Complete | `ended(T)` | The lane report fails the run. Residual: it does so under a job an operator's resume started meanwhile |
| The job terminated with its turn held | `turn(T)`, T held | The lane report's Fail, else the reconciler's abandon: Fail's arm fails the run, and either sends the notice |
| The reconciler dies between its abandon and the notice, or loses the abandon's result on every attempt | `failed` | Residual: the run ends with no notice; its status shows it |
| The job terminated between its failure write and the notice | `failed` | The lane report reads `already_failed` and sends it |
| The lane report out of attempts | `running`, no job | Residual: `cogmo pipeline resume`, whose job opens, finishes the stage or waits out the reconciler |
| `failStageRun` commits after its lane report ran out of attempts | `failed` | Residual: no notice; a resume queued meanwhile finds the run `failed` |
| A failure report delivered late, or for an id a newer execution reuses | The phase the newer job reached | Another job's turn is left. A `none` or `ended` cursor is failed: residual, the newer job ends `failed` |
| `finishStage` commits, result lost | Next cursor, `none`, the next `pipeline/stage.due` owed; or `completed` or `failed`, `ended(T)` kept | Its replay returns `advanced`, `completed` or `invalid`, billing nothing; the relay delivers the event |
| Between the advance and the next `pipeline/stage.due` | The owed row | Recorded in `finishStage`'s transaction; the relay delivers it |
| A gate job commits the park, then dies | `waiting_gate`, `gate(0)`, `gate.pending` owed | The lane report leaves a parked run; the waiter starts from the owed event |
| A gate resolving while a stage of the run runs | — | Unreachable: a gate resolves from `waiting_gate`, where no stage job writes, and its next `pipeline/stage.due` queues on the lane behind any running job. A tap and a timeout race as [pipelines.md](pipelines.md#run-lifecycle-confirmed) has it |
| `gate.pending` w0 relayed after a resume owed w1 | Waiters w0 and w1 | w0 ends at its first check; a timeout from it is `stale` |
| A waiter's check out of attempts | Unknown ownership | No reminder; the timeout goes through and is applied only from the row's waiter |
| Waiter w's timeout resolution out of attempts, the inspection runs | `failed` (`gate_resolution_error`) | The run ends with its notice. After a resume to w + 1 the inspection reads `stale` and leaves the run |
| A resolution and its inspection both out of attempts, nothing committed | `waiting_gate`, `gate(w)` | Parked. After a timeout: the user's tap, or `cogmo pipeline resume`, whose waiter's timeout event has a new id. After a tap: its keyboard is gone, and the same decision has the same event id while Temporal retains its job, so what is left is the timeout, or a resume, which starts a new one |
| The same, the inspection's failure or the resolution's outcome committed and every result lost, or committed by an attempt that outlived the workflow | `failed`, or as the resolution left it, its next stage owed | Residual: no notice; the run's status and a later tap show it |
| A tap's resolution out of attempts | `waiting_gate`, waiter live | The user is told; the timeout applies. An attempt that commits after the inspection still applies the tap, its next stage owed: residual, the notice was wrong |
| A gate's waiter never started | `waiting_gate`, no timeout | The user's tap, unless one has already failed to resolve, which leaves no keyboard; or `cogmo pipeline resume` |
| The run made terminal mid-stage | Terminal, T running | Complete returns `run_moved` or Fail `left`; the stage ends `stale` |
| An abandon mid-stage | T `failed` (`operator`), run `failed` (`stage_error`) | One transaction; the run's notice |
| A native cancel before `persistTurn` | T `failed` (`cancelled`), run `failed` | Fail's arm; the notice, which the report repeats |
| A native cancel after `persistTurn`, during delivery or the ending | T `completed`, run `failed` (`cancelled`) | `endStage`, non-cancellable, with the notice |
| A native cancel as `finishStage` commits, before the signal reaches it | Next cursor, `none`, its stage owed; or `completed` | `endStage` reads `stale` or `already_completed`: the job ends cancelled and the next stage runs, as if the cancel had come a moment later |
| Two stage jobs for one cursor (a duplicate after retention, a resume beside a lost job) | One held turn, or one ended stage | The lane runs them one at a time; the second waits on `held`, finishes the ended stage, or finds the cursor moved. The first job's late attempts fail the phase, cursor or `turnId` guard, but for the residuals of [Run ownership](#run-ownership) |
| A restarted stage's lost job and its new one both finish the last stage | `completed`, `ended(T)` kept | The first commit completes the run and the other reads `completed` back. Residual: each sends the completion notice, so the user sees it twice; a `json` output is converted, and billed, twice when neither had committed |
| A handover finds a stage turn held whose run has already ended | T held, the run terminal | The re-arm reads `running` runs and held chat turns alone. The reconciler abandons T, its owner unknown; Fail reads `left`, and no notice follows |
| Two runs at once | — | Each run owns its conversation (`pipeline_runs.conversation_id`), so their stages run on different lanes |
| A deploy mid-stage | As the turn's | Activities retry on the new worker; the workflow replays on the new code, behind `patched()` within the released major ([temporal.md → Versioning](../.agents/rules/temporal.md#versioning)) |
| A chat message during a stage | Rows deferred to T | T's exit owes their settlement wake |
| An abandoned stage turn with no deferred rows | `settlement_wake = 'owed'` | The wake `chk_turns_settlement_wake` requires; it routes nothing |
| The origin turn never settles its deliveries | Origin `owed` | The wait proceeds at 30 s |
| The cutover, or a boot that dies mid-re-arm | Runs `running` or `waiting_gate` | [Cutover](#cutover); a stage in flight at the stop runs again. A second re-arm owes the same stage events and moves each gate once more |
| A boot dies before or after a restart's commit | T held and the run in `turn`; or T `failed`, the run `none`, both events owed | One transaction. The next boot restarts it, or finds `none` and records the same id |
| A restarted stage's lost job runs again, its event still pending, before, beside or after the new job | Unchanged by it, or the stage finished | It is `spent`: it opens no turn, and `failStageRun` leaves the run. In `ended` it may finish the stage from the new turn's reply, a failure as `artifact_invalid` included; the first commit stands |

## `cogmo pipeline resume <run-id>`

`cli/pipeline.ts` re-drives a stranded run by its [Run ownership](#run-ownership) row. A `waiting_gate` run moves to the next waiter generation, recording its owed `pipeline/gate.pending` in the same transaction; any number of resumes in turn each start one waiter, and every superseded one stops. The command reads the gate and its waiter once and moves only those, so a serialization retry that finds another gate, or another resume's waiter, reports it and changes nothing. It posts no keyboard. A `running` run gets `pipeline/stage.due` at its cursor under the resume id; its job opens the stage, finishes an ended one, or meets a held turn. The CLI refuses a run whose stage turn is held with `turn_held`, naming `cogmo turn resume` and `abandon`, any other run with `not_resumable`, and an unknown id with `not_found`. A copy of a resume that meets a moved cursor does nothing.

## Versioning

A change to one of these workflows' commands goes behind `patched()`, since runs of a released version may be open across a deploy ([temporal.md → Versioning](../.agents/rules/temporal.md#versioning)).

| Workflow | Change | History | PR |
|-|-|-|-|
| `pipelineGateWaiterWorkflow` | The index-form key and `waiter`; a reminder skipped on an unknown check | `pipeline-gate-waiter-timeout`, `pipeline-gate-waiter-left-gate` re-recorded | 1 |
| `pipelineGateWaiterWorkflow` | `pipeline/gate.resolved` without the conversation | `pipeline-gate-waiter-timeout` re-recorded | 4 |
| `pipelineGateResolverWorkflow` | `gate.settled` owed in the resolve's transaction; the waiter carried to the inspection; notices by kind; the next stage still through `emit` | `pipeline-gate-resolver`, `pipeline-gate-resolver-failed` re-recorded | 1 |
| `pipelineGateResolverWorkflow` | The next stage owed in the resolve's transaction, no `emit` | Both re-recorded | 4 |
| `pipelineGatePromptWorkflow` | The event without names; `where: waiter === 0` | `pipeline-gate-prompt` re-recorded | 1 |
| `turnWorkflow` | The body moves into shared code; no command changes | Every turn history replays unchanged, which pins it | 2 |
| `pipelineStageWorkflow` | New | One per branch, `pipeline-stage-*`: `agentic` (tools, then advance), `completed`, `gate`, `held`, `open-lost`, `persist-lost`, `failed`, `cancelled-waiting`, `-delivering`, `-finishing`, `-streaming`, `-unwritten` (its failure write out of attempts) and `-writing` (during another failure's write), `resumed`, `spent`, `paused`, `abandoned`, `continued` and `continue-as-new`, `truncated`, `degraded-empty`, `degraded-refused`, `invalid` | 4 |
| `turnReconcileWorkflow` | `notifyStageRun` after an abandon that failed a run | `turn-reconcile` re-recorded with a stage turn | 4 |
| `reportStageFailureWorkflow` | New | `report-stage-failure`, `report-stage-failure-held` (a turn the job held), `report-stage-failure-cancelled` | 4 |

Every history the series records gets a privacy assertion: no pipeline name, stage slug or content in `fetchHistory()`.

## Tests

| Test | Tier | Red against |
|-|-|-|
| `chk_pipeline_runs_stage_phase`: every legal row, and `{"kind":"turn"}`, a missing `turnId` or `waiter`, `"stageIndex":"0"`, a waiter of `-1`, `0.5` or `"1"`, a mismatched cursor and a phase for the wrong status refused through raw SQL; the `stage_index` backfill over `running`, `waiting_gate`, terminal and `unknown_stage` runs; `gate(0)` on parked runs | Unit, PGlite | The current schema |
| The claim migration over a run parked at index 1 holding a slug-form claim of a gate named `1` at index 0, and the same run `running` at index 1 that later parks | Unit, PGlite | — |
| [Run ownership](#run-ownership) as a matrix: each actor over each row state, own and another's, asserting the verdict and that only bold cells write; and its second table, each actor's late attempt, reused workflow id and repeat after commit | Unit, PGlite | — |
| Job A's open released last: B has opened, completed and finished the stage; A reads `stale`. Two finishes of one ended stage: the first commit stands, whatever the second converted. A finish released after its job's exit reads `stale` and the run stays `failed` | Unit, PGlite | A finish that writes over the first |
| `failStageRun` over every row state, a turn of the job's own and another's | Unit, PGlite | — |
| An approval, a completion and a cancel through the resolver's real statements (claim, then advance, complete or cancel) under the CHECK, each owing `gate.settled` for the waiter it found | Unit, PGlite | The claim without the phase reset: refused |
| The inspection: waiter w's timeout fails the run, its replay reads `failed`, w's after a resume to w + 1 and a tap's leave it parked | Unit, PGlite | The gate-key-only guard fails w + 1's run |
| A resolution that commits and loses every result: the inspection's `stale` names the claim, and the next stage, owed with it, still runs | Integration | A bare `stale` |
| The re-arm twice over a parked run: each pass moves the gate once and owes that waiter's event; one waiter acts | Unit, PGlite; integration | A move from waiter 0 alone |
| The prompt's keyed inbound under a conflict, against the partial index | Unit, PGlite | `ON CONFLICT` without `targetWhere` |
| Complete and Fail of a pipeline turn: no own row moved, no cooldown, deferred rows' settlement wake, the checkpoint; the run failed by Fail and by a degraded or truncated Complete; a run found elsewhere left; both replays reading the run back; an abandoned pipeline turn with and without deferred rows commits its wake | Unit, PGlite | The chat arms: the own row moved, the cooldown armed |
| The Observer reads a failed stage turn's user row and still excludes a failed chat turn's | Unit, PGlite | The current exclusion |
| `prepareStageTurn`: the narrowed frozen tools, `prompt: { kind: "own" }`, no epoch row, the user row once per turn, the fences; `rebuildTurnView` reproduces its bytes | Unit, PGlite | — |
| `finishStage` after `turn-retention` swept the turn's child rows; no provider call for a text output or none, after its commit, or once cancelled; a second conversion after its transaction failed; `invalid` writes no text into its result | Unit, PGlite | — |
| The boot guard refuses a `running` and a `waiting_gate` run with an absent stage, and a `waiting_gate` run on an agentic stage, writing nothing | Unit | The re-arm's log-and-skip |
| `pipe:` and `pipe2:` taps: an old button resolves the re-armed gate, one for an earlier gate is refused (a numeric stage name included), a token equal to both forms resolves | Unit | — |
| Captured logs of a stage, a gate and the re-arm, planted with distinctive names and content ([Logs](#logs)) | Integration | The re-arm's `stageId` |
| A failed keyboard post, and a failed `notifyConversation` send, with a `GrammyError` whose payload holds planted text log its name and code only | Unit | The logged error |
| A stage beside a chat turn on one lane: `chatStart > draftEnd` in `pipeline-run.integration.test.ts`, and a message during a stage deferred to it and answered by its settlement wake | Integration | The suspended assertion |
| A stage with tools: a retry after a committed iteration and a settled tool row re-runs neither; termination after the advance still runs the next stage | Integration | — |
| `openStageTurn` and `persistTurn` each out of attempts after their commit: the first fails the turn and the run with the notice, the second still finishes the stage, and the reconciler sends its `owed` rows | Integration | A run left `running` |
| A delivery out of attempts: its row `failed`, the stage finishes, the reconciler sends nothing | Integration | — |
| The job terminated after Complete: the report fails the run; a resume after a lost report finishes the stage | Integration | A run left `running` |
| A native cancel during delivery after `persistTurn`, and one during `finishStage`'s conversion: the run `failed` `cancelled` with its notice, nothing advanced | Integration | A cancelled stage that converts and advances |
| A cancel whose failure write runs out of attempts, its own or one already running: the job ends cancelled, and the report fails the run `report_cancelled`. A cancel of the report during its write: the run failed with its notice, the report cancelled | Integration | A job that ends `failed`; a report that completes |
| A run ended under a running stage: the closed job's `stageStateQuery` reads `done`, `stale` | Integration | The turn's phase |
| `notifyStageRun` out of attempts: the job ends as it would have | Integration | A job that fails on its notice |
| The reconciler's abandon of a stage turn fails the run and sends its notice; a chat turn's sends none | Integration | No notice |
| A failure write whose result is lost, in the job and in the report: the notice is sent | Integration | A notice only on `failed` |
| `finishStage` out of attempts on a provider outage fails the run with its notice | Integration | — |
| A paused stage turn resumed by the timer and by `/repair`; one at the ceiling fails the run; an abandon fails the run with its notice | Integration, short periods | The Inngest runner: an outage fails the run |
| A degraded (an empty reply, a refusal), truncated and invalid stage fail the run after the transcript and delivery; an `owed` stage delivery after termination is delivered by the reconciler | Integration | The reconciler reads no stage reply |
| The origin wait ends at the origin's delivery, before a first-stage gate too; a NULL origin doesn't wait | Integration | The gate parks first |
| Gate generations: a resume after the waiter closed, two resumes in a row, a late w0 beside w1, a resume after the timeout's resolution and its inspection both ran out; one keyboard, one resolution. A waiter whose checks fail sends no reminder and its timeout still resolves | Integration | A failed check reads as parked |
| Replay histories ([Versioning](#versioning)) | Unit, `replay.test.ts` | — |

## Build order

Each PR lands on `next-major` with its tests, typechecks alone and leaves no dead export. PRs 1 to 3 leave the Inngest runner live; PR 4 deletes it. PRs 1 and 2 each add a migration; the second to merge regenerates its own.

1. **Pipeline ids and gate generations.** `stage_index`, `origin_turn_id`, `stage_phase` and `stage_checkpoint` with the `gate` variant, the enum and the CHECK in their final form, the backfill and the boot guard; the stage, gate-pending, gate-resolved and gate-settled contracts in the index form with `waiter`, all producers and consumers together; the claim's phase reset; `gate.settled` owed with the claim, and `gate.pending` with a resume and the re-arm; the inspection's waiter guard and the shared `stale` outcome; the waiter's checks; the prompt's `where` and live-gate check; the Telegram poster's and `notifyConversation`'s logs; `notifyPipelineGate` by kind; the tap edge's two forms and the claim migration; the gate re-arm as its own transition and its log without the slug; `cogmo pipeline resume` for `waiting_gate`; pipelines.md's Data Model, Execution Model and Run lifecycle; the gate histories re-recorded with privacy assertions. The Inngest stage runner reads the new event, parks with `gate(0)`, sends `gate.pending` and waits on `response/ready` for the conversation of `origin_turn_id`. Its park is guarded on its cursor, and `failRunAt` on a `running` run at its cursor, so a committed park survives its job's failure: a park whose `gate.pending` was lost is recovered by the gate resume, which starts the waiter and posts no keyboard. `pipeline/stage.due` stays an emit at every producer: the runner has no guard against a redelivery past Inngest's 24-hour dedup, which an owed event allows ([owed-events.md → Consumer guards](owed-events.md#consumer-guards)). Residual of the train until PR 4: a next stage whose emit is lost, by the runner, by `start_pipeline`, or by a tap's resolution that commits after its inspection read the gate parked, leaves the run `running` with nothing scheduled, and `cogmo pipeline resume` answers `not_resumable`; the user starts the pipeline again.
2. **The turn's body and the pipeline source.** The turn body moved into shared workflow code with the preparation and ending passed in; `turn_batch_source += 'pipeline'` with its arms (routing, Complete's and Fail's own rows, cooldown, notice, `toolCall`'s `Service`, the Observer's exclusion); `pins.prompt`; the cache intent and the prefix check's site by source. The turn's histories replay unchanged. Parallel with 1: it touches no pipeline file.
3. **The stage's use cases.** The `turn` and `ended` variants; `loadStageRun`, `readOriginTurn`, `openStageTurn`, `prepareStageTurn`, Complete's and Fail's run arms with `persistTurn`'s and `failTurnAndArm`'s verdicts, `finishStage`, `failStageRun`, `parkStageAtGate`, `notifyStageRun`, `@public` for 4, beside the methods the Inngest runner uses; the ownership tests and the other unit tests; pipelines.md's Data Model, Execution Model and Run lifecycle; turn-workflow.md's results of `persistTurn` and `failTurnAndArm`. After 1 and 2.
4. **The stage move.** `pipelineStageWorkflow` on `conversationTurnLane`, exported from `agent/turn-functions.ts`; `report-stage-failure`; the reconciler's notice; the owed `pipeline/stage.due` at start, advance and the resolver's advance, whose two histories are re-recorded, and the owed `pipeline/gate.pending` with the park; the stage re-arm; `cogmo pipeline resume` for `running`; `ToolCallContext.turnId`'s doc comment naming the run's origin; replay histories; the integration tests above, `chatStart > draftEnd` restored; turn-batching.md's line on a message behind a stage, and turn-workflow.md's on what follows a reconciler's abandon. Deleted: the Inngest `pipeline-stage-runner`, `run-agentic-stage.ts`, its `already_terminal` arm, the store methods only it used, the resolver's stage emit, `ToolSpec.durable` with its durability policy, and slice 6's concurrency exception in orchestration-temporal.md. After 3.

## Open questions

The series builds each as recommended. 1, 2 and 6 are irreversible once released, so the owner signs them off before the major ships.

1. **`stage_phase` as a pgEnum column**, beyond the approved columns. (a) The column, with the checkpoint as its per-phase data and the CHECK above tying them ([state-machines.md](../.agents/rules/state-machines.md): status is a `pgEnum` column, never inferred). (b) No column: the run's `status` is the status, and the stage execution's phase is the checkpoint's `kind`, which the CHECK requires (`(stage_checkpoint->>'kind' IN ('gate', 'turn', 'ended')) IS TRUE`) and pairs with `status`; every guard reads `stage_checkpoint->>'kind'` as text, `none` is NULL, and the design is otherwise unchanged. *Recommend (a)*: the rule, and a phase a query can group by without JSON. **Irreversible**: a released column.
2. **Where the waiter generation lives.** (a) In the checkpoint's `gate` variant, which extends `stage_checkpoint` to `waiting_gate` runs: no new column. (b) A `gate_waiter` integer column. (c) None: no gate resume, the waiter's id stays `pipeline-gate-waiter:<gateKey>`, and a gate whose waiter is lost, or whose timeout resolution and inspection both ran out, waits for a tap: residual. *Recommend (a)*. **Irreversible**: released rows and waiter ids hold the form.
3. **Does a stage turn pause?** (a) Yes, as a chat turn: a provider outage holds the run's conversation up to the 24 h ceiling and the stage resumes with its progress. (b) No: a pausing kind fails the run, and the user restarts it. *Recommend (a)*: it gives the run a pause without a run status. Reversible.
4. **A degraded stage's apology.** (a) `degradedReply` as in a chat turn: the take-back, then a billed apology, then the run's failure notice. (b) No apology, which needs a `persistTurn` arm with no reply row for a turn that kept nothing, against `chk_turns_reply`. *Recommend (a)*. Reversible.
5. **A run whose stage job failed after Complete.** (a) The lane report fails it, as above; `cogmo pipeline resume` finishes the stage when the report was lost. (b) The report re-drives the stage with an owed `pipeline/stage.due` keyed on the checkpoint and a re-drive count in it, failing the run past a bound. *Recommend (a)*: the failed job exhausted its own exit first, so a re-drive meets the same fault. Reversible.
6. **The prompt inbound's key.** (a) Keep `pipeline:<runId>:<stageId>:<iteration>`, a Postgres key that never reaches history, so the cutover's re-run finds the prompt row the last release wrote. (b) The index form, so a later stage rename can't matter; the cutover re-run writes a second inbound. *Recommend (a)*. **Irreversible** in practice: released rows hold the form, and a change needs a lookup over both.
