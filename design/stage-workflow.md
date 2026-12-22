# The Stage on Temporal `[proposed]`

Slice 6b of [orchestration-temporal.md](orchestration-temporal.md#migration-plan-proposed): `pipeline-stage-runner` as a Temporal workflow on the conversation's turn lane. A stage's agentic turn is a `turns` row driven by the chat turn's body and activities ([turn-workflow.md](turn-workflow.md)); this doc says what the stage adds around it, what it changes in the turn, and what it leaves out. The run's lifecycle, gates and artifacts are [pipelines.md](pipelines.md)'s. Paths are under `apps/server/src/`.

History holds ids, kinds, counts and statuses only, as [turn-workflow.md](turn-workflow.md) states it, for pipelines as for turns: no pipeline name, stage slug, prompt, artifact, notice text or validation message reaches a workflow id, an argument, a result, a signal, an update, a query, an emitted event, a failure detail or a log line the stage's code writes ([Logs](#logs)).

## Decision: the stage turn is a turn

A stage turn is a `turns` row with `batch_source = 'pipeline'`, opened by the stage workflow instead of admission and driven by the turn workflow's body from `decide` on. This is option **(b)** of the chat turn's design review; the owner chose **(a2)**, stage-owned rows, and [Open questions](#open-questions) 1 asks to reverse it. Its iterations, tool calls and inputs are the turn tables' rows, so a retry replays the committed call plan with the chat turn's windows: the iteration in flight re-bills, a `safe` call whose result was lost runs again with its key, and a `once` call started and not settled reads `unknown`.

**Why not stage-owned rows.** Every turn activity is bound to the `turns` row. The store guard of every iteration and tool write reads the turn `FOR SHARE` and compares its `pauses` with the lease's generation (`agent/store/turn-iterations.ts:1025-1053`); `llmIteration` loads `turn_inputs` and `user_message_id` by turn (`agent/handle-message/llm-iteration.ts:165-180`); the stream key is the turn's `execution_key` (`agent/handle-message/turn-stream-context.ts`); the reconciler's delivery scan joins `reply_deliveries` to `turns.reply_message_id` (`agent/store/turn-reconcile.ts:145`). Stage-owned rows need either a second copy of those use cases and their store transitions, or an owner union through every guard, plus a durable generation of their own so that a re-driven stage outranks a dead attempt's lease. A `turns` row has all of it.

**Why one workflow per function, sharing a body.** The stage has its own trigger (`pipeline/stage.due`), steps with no turn (load, the origin wait, the gate) and an ending after the turn (artifact, advance); the turn has admission and its own ending. Two workflow types, `turnWorkflow` and `pipelineStageWorkflow`, call one body (the turn's `decide`, `pausable`, iteration loop, controls and exits), moved out of `agent/handle-message.workflow.ts` into workflow code both import, with the preparation and the ending passed in. No child workflow: Temporal advises "There is no reason to use Child Workflows only for code organization" ([Child Workflows](https://docs.temporal.io/child-workflows)), and the turn's `execution_key` already is its workflow's id, which a child would make a second id for.

| The stage path | |
|-|-|
| **Shares** | The `turns` row and its child tables; leases and generations; `llmIteration`, `toolCall`, `completeIteration`, `degradedReply`, `finishStream`, `resolveReplyTargets`, `persistTurn`, `deliverToSession`, `failDelivery`, `loadTurnFlags`, `pauseTurn`, `resumeTurn`, `notifyPaused`, `failTurnAndArm`; `decide`, `pausable`, the pause timer and ceiling; `turnControl`, `cogmo turn resume` and `abandon`; the exit's writes, non-cancellable and retried without limit; `reply_deliveries`; the lane report's shape; the reconciler's held, settlement and delivery scans; `turn-retention`; liveness's open turns; continue-as-new; attempt logs and the heartbeat rule |
| **Replaces** | Admission with `openStageTurn`; `prepareTurn` with `prepareStageTurn`; the chat ending's `announceReply` and telemetry with the stage ending (artifact, advance, the run's notice); `notifyTurnFailure` with `notifyStageRun`; Fail's cooldown write with the run's failure |
| **Does not inherit** | Routing and debounce: `pipeline/stage.due` starts it. Interrupt and the busy policy: `chk_turns_interrupt` admits only `user` turns (`agent/store/schema/turns.ts:144`) and `routeWake` routes a held non-`user` turn as under `queue` (`agent/turn/route-wake.ts:191`), so a message sent during a stage waits for it. The cooldown: a stage turn probes, arms and clears none. `response/ready`: a stage reply arms no idle timer. `conversation/degraded`: a degraded stage fails its run |
| **Inherits by choice** | `/repair` resumes a paused stage turn, as it resumes any held paused turn: it is the user's retry-now ([Pausing](#pausing-abandon-and-cancel)) |

## Units

| Unit | Durable id | Storage |
|-|-|-|
| A run | `pipeline_runs.id` | `pipeline_runs` |
| A stage execution | The cursor `(run_id, stage_index, iteration)`; its event id `pipeline-stage-due-<runId>-<stageIndex>-<iteration>` | `pipeline_runs` at that cursor: `stage_phase` and `stage_checkpoint` |
| A stage job | Its workflow id, `flowWorkflowId("pipeline-stage-runner", <event id>)` (`temporal/flow/dispatcher.ts`) | History; named as `owner` in the checkpoint it writes |
| A stage turn | `turns.execution_key`, the stage job's workflow id | `turns` with `batch_source = 'pipeline'` |
| The stage's prompt | The inbound keyed `pipeline:<runId>:<stageId>:<iteration>`, `source = 'pipeline'`, `exempt` | `inbound_messages`; the turn's user row in `messages` |
| A gate | The gate key `<runId>:<stageIndex>:<iteration>` | `pipeline_runs` at `waiting_gate` |
| A gate waiter | `(gate key, waiter)`, `waiter` a generation in the `gate` checkpoint | The checkpoint; its workflow `pipeline-gate-waiter:<gateKey>:w<waiter>` |

Iterations, tool calls, leases, pauses and reply deliveries are the turn's units. A stage execution has at most one stage turn: Fail of a stage turn fails its run, so no second turn opens at its cursor.

## Storage

**`turns`.** `turn_batch_source += 'pipeline'`. A pipeline turn's `inbound_ids` is its prompt's inbound, which is `exempt` (`chk_inbound_batch_exempt`, `transport/store/schema.ts:208`), so Complete and Fail move no own row: they move a chat turn's own rows (`agent/store/turns.ts:786-797`, `:916-922`), and their pipeline arm moves none. `probed_cooldown_epoch` is NULL. Fail of an abandoned pipeline turn owes the settlement wake as any abandoned turn's (`chk_turns_settlement_wake`, `agent/store/schema/turns.ts:171-178`): with no deferred chat row the wake routes nothing. No CHECK names the new value, so one migration carries it.

**`turn_inputs`.** `FrozenTurnInputsSchema.pins.systemPromptSnapshotId` becomes `pins.prompt`: `{ kind: "epoch", snapshotId }` for a chat turn, `{ kind: "own", rendered }` for a stage turn, which sends the system prompt its stage assembles over its narrowed tools and opens no epoch, so the conversation's next chat turn continues its own. `rebuildTurnView` reads the epoch's snapshot (`agent/handle-message/rebuild-turn-view.ts:55-60`) or the frozen text. The cache intent's site follows `batch_source`: `turnCacheIntent(conversationId, "stage")` for a pipeline turn, so its metrics carry the site `stage`; `llmIteration` passes `"chat"` (`llm-iteration.ts:332`). The schema is unreleased, so the union replaces the field. [prompt-caching.md](prompt-caching.md) step 5 moves stage turns to `epoch`.

**The Observer** reads a failed pipeline turn's user row: the turn-start scan excludes the user row of a failed turn (`agent/store/turn-observations.ts:253-258`) because a later turn re-answers it, and a stage prompt is never re-answered. The exclusion narrows to failed `user` and `scheduled` turns.

**`pipeline_runs`** gains the approved columns and, by [Open questions](#open-questions) 2, `stage_phase`:

| Column | Type | |
|-|-|-|
| `stage_index` | integer NOT NULL, `CHECK (stage_index >= 0)` | The position of `current_stage` in the pinned definition, written with it. The migration backfills it from each run's definition; a terminal run whose stage is absent (`unknown_stage`) gets 0. A non-terminal run the backfill can't place is refused by the boot guard before any migration ([Cutover](#cutover)) |
| `origin_turn_id` | UUID FK `turns.id`, nullable | The turn whose `start_pipeline` call opened the run, from `ToolCallContext.turnId` (`agent/tools.ts:38`); NULL for a run opened with no turn, and on every run the cutover finds |
| `stage_phase` | `pgEnum('stage_phase', ['none', 'gate', 'turn', 'ended', 'extracted'])` NOT NULL | The stage execution's status at the cursor ([States](#states)). The migration writes `gate` on `waiting_gate` runs and `none` elsewhere |
| `stage_checkpoint` | JSONB, `StageCheckpointSchema`, nullable | The phase's data. NULL in `none` |

`StageCheckpointSchema`, discriminated on `kind`, which equals `stage_phase`; every variant carries `stageIndex` and `iteration`:

| `kind` | Extra |
|-|-|
| `gate` | `waiter`: integer ≥ 0, the current waiter's generation |
| `turn` | `owner`: the job's workflow id; `turnId` |
| `ended` | `owner`, `turnId`, `ending`: `{ kind: "replied" }` \| `{ kind: "truncated" }` \| `{ kind: "degraded"; reason: TurnDegradeReasonValue }` |
| `extracted` | `owner`, `turnId`, `artifact`: `StageArtifact`, or null when the stage declares no output |

A terminal run keeps its last phase and checkpoint: replays read them, nothing else does.

```sql
CHECK chk_pipeline_runs_stage_phase:
  (stage_phase = 'none') = (stage_checkpoint IS NULL)
  AND (status <> 'waiting_gate' OR stage_phase = 'gate')
  AND (stage_phase <> 'gate' OR status IN ('waiting_gate', 'completed', 'failed', 'cancelled'))
  AND (stage_phase NOT IN ('turn', 'ended', 'extracted') OR status IN ('running', 'completed', 'failed', 'cancelled'))
  AND (stage_checkpoint IS NULL OR (stage_checkpoint->>'kind' = stage_phase::text
    AND (stage_checkpoint->>'stageIndex')::int = stage_index
    AND (stage_checkpoint->>'iteration')::int = iteration) IS TRUE)
  AND (stage_phase IN ('none', 'gate') OR (jsonb_typeof(stage_checkpoint->'owner') = 'string'
    AND jsonb_typeof(stage_checkpoint->'turnId') = 'string') IS TRUE)
  AND (stage_phase <> 'gate' OR (jsonb_typeof(stage_checkpoint->'waiter') = 'number') IS TRUE)
```

`IS TRUE` makes a missing field a violation, not `UNKNOWN`, so a typed read of a row the CHECK let through never fails on the fields it names.

`chk_pipeline_runs_parked_gate_unclaimed` compares the claim's gate key with `id || ':' || stage_index || ':' || iteration`. The migration that rewrites it runs, between the generated `DROP CONSTRAINT` and `ADD CONSTRAINT`, a commented data statement setting `gate_resolution = NULL` on every run: a claim only lets the resolver that wrote it recognise its own commit on a retry, no resolver crosses the cutover, and a retained slug-form claim of an earlier gate can equal a later gate's index-form key when a stage is named with a number.

## States

**Lock order:** `conversations`, `turns`, `turn_iterations`, `turn_tool_results`, `pipeline_runs`. A run transition outside a turn locks only `pipeline_runs`. Each locks the row (`SELECT … FOR UPDATE`), checks its guard and writes by id, which under the row lock and REPEATABLE READ is the conditional UPDATE ([pipelines.md → Run lifecycle](pipelines.md#run-lifecycle-confirmed)). Every guard reads `status`, the cursor, `stage_phase` and the checkpoint's `owner` and `turnId` as text (`stage_checkpoint->>'owner'`); only `extractStageArtifact`, `advanceRun` and a resume decode the rest, and all three are bounded.

The run's statuses are [pipelines.md → Data Model](pipelines.md#data-model-confirmed)'s. The stage turn's are the turn's ([turn-workflow.md → States](turn-workflow.md#states)): `open`, `paused`, `completed`, `failed`; never `interrupted`.

```mermaid
stateDiagram-v2
  [*] --> none: start, advance, the gate's approval
  none --> gate: parkStageAtGate
  gate --> gate: resume (waiter + 1)
  gate --> none: the resolver moves the cursor
  none --> turn: openStageTurn
  turn --> ended: Complete
  ended --> extracted: extractStageArtifact
  ended --> ended: takeover (owner)
  extracted --> extracted: takeover (owner)
  extracted --> none: advanceRun
  none --> [*]: run terminal
  gate --> [*]: run terminal
  turn --> [*]: Fail, run failed
  ended --> [*]: run failed or terminal
  extracted --> [*]: completeRun, run terminal
```

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `running`, `none` | `insertOrRecoverRun` (`start_pipeline`) | Keyed insert on `idempotency_key` | First stage, `stage_index = 0`, `origin_turn_id`; the owed `pipeline/stage.due` |
| `none` | `waiting_gate`, `gate(0)` | `parkStageAtGate` | `running` at the cursor, the stage a gate | The owed `pipeline/gate.pending`, waiter 0 |
| `gate(w)` | `gate(w + 1)` | `cogmo pipeline resume`, the cutover re-arm | `waiting_gate` at the cursor | The owed `pipeline/gate.pending`, waiter w + 1 |
| `gate(w)` | `running` at the next cursor, `none`; or terminal | The gate resolver ([pipelines.md](pipelines.md#run-lifecycle-confirmed)) | Its claim; a timeout only from waiter w | Its writes; the owed next `pipeline/stage.due` and `pipeline/gate.settled` `{ gateKey, waiter: w }` |
| `none` | `turn(J, T)` | `openStageTurn` (job J) | Under the conversation write, no held turn (`uq_turns_open`); `running` at the cursor | The prompt's inbound (keyed); the `turns` row (keyed on `execution_key`), `open`, `pauses = 0` |
| `turn(J, T)` | `ended(J, T, e)` | Complete's arm, in `persistTurn` | Complete's, then `running` at the cursor with `turn` naming T | Complete's writes; `e` from T's last iteration (final, `truncated`, `degraded` with its reason) |
| `turn(J, T)` | terminal `failed` (`stage_error`) | Fail's arm, in `failTurnAndArm` | Fail's, then `running` with `turn` naming T | Fail's writes for a pipeline turn; `failure_detail` the turn's fail kind |
| `ended(o)`, `extracted(o)` | the same, owner J | `openStageTurn` (job J ≠ o) | `running` at the cursor | `owner` |
| `ended(J, replied)` | `extracted(J)` | `extractStageArtifact` | `running` at the cursor, owner J | `artifact` |
| `ended(J, replied)` | terminal `failed` (`artifact_invalid`) | `extractStageArtifact` | The same | `failure_detail` (the validator's errors) |
| `extracted(J)` | `running` at the next cursor, `none` | `advanceRun` | `running` at the cursor, owner J | `stage_outputs[stage]`, `current_stage`, `stage_index`, `iteration`; the owed next `pipeline/stage.due` |
| `extracted(J)` | terminal `completed` | `advanceRun` at the last stage | The same | `stage_outputs[stage]` |
| `none`, or `ended` / `extracted` of J | terminal `failed` | `failStageRun` (job J), `reportStageFailure` (failed job J) | `running` at the cursor, and the phase as in From | `failure_reason`, `failure_detail` (a closed kind) |
| any | terminal | An operator's statement; a future cancel surface | Its own | `status`, `failure_reason`; phase and checkpoint kept |

Illegal: every other transition. `running` with `turn` naming a terminal turn is unreachable, since Complete and Fail move the phase in the transaction that ends the turn.

### Run ownership

Who may write the run, by what each actor reads. "Own" is a checkpoint whose `owner` is the asking job; T is the turn the checkpoint names. Bold cells write; every other cell returns its verdict and writes nothing.

| Actor | `running`, `none` | `running`, `turn` T | `running`, `ended` / `extracted` | `waiting_gate`, `gate(w)` | Elsewhere: another cursor, terminal, no row |
|-|-|-|-|-|-|
| `openStageTurn` (job J) | **Open T, `turn(J, T)`** → `opened`; a turn holds the conversation → `held` | Own: `opened`, its replay. Another's: `held` | **Owner := J** → `resume` with the ending, or `extracted` | `stale` | `stale` |
| Complete's arm (turn T) | `run_moved` | Names T: **`ended`** → `ended { ending }`. Another turn: unreachable (`uq_turns_open`), `run_moved` | Names T: its replay → `ended { ending }` from the row. Another's: `run_moved` | `run_moved` | `ended`/`extracted` naming T: its replay, the ending from the row. Else `run_moved` |
| Fail's arm (turn T): the exit, the lane reports, the reconciler, `cogmo turn abandon` | `left` | Names T: **run `failed`** → `failed`. Another turn: `left` | `left` | `left` | `failed` `stage_error` with `turn` naming T: its replay, `failed`. Else `left` |
| `extractStageArtifact` (J) | `stale` | `stale` | Own `ended` `replied`: **`extracted`**, or **run `failed` `artifact_invalid`** → `invalid`. Own `extracted`: `extracted`. Else `stale` | `stale` | `failed` `artifact_invalid` with `ended` own: `invalid`, its replay. Else `stale` |
| `advanceRun` (J) | `stale` | `stale` | Own `extracted`: **advance**, or **complete** at the last stage. Else `stale` | `stale` | At the cursor the stored output advances to, or `completed` with it stored: `advanced` / `completed`, its replay. Else `stale` |
| `failStageRun` (J) | **Run `failed`** → `failed` | `left { turn_held }`: the turn's Fail owns it | Own: **run `failed`** → `failed`. Another's: `left { owner }` | `left { parked }` | `failed` for the same reason at the cursor: `already_failed`. Else `stale` |
| `reportStageFailure` (failed job J) | **Run `failed`** `stage_error` → `failed` | Own: Fail by the turn report's rules, whose arm fails the run. Another's: `left` | Own: **run `failed`** `stage_error`. Another's: `left` | `left`: a committed park outlives its job | `left` |
| `cogmo pipeline resume` | Sends `pipeline/stage.due` under a resume id | `turn_held`: names `cogmo turn resume` and `abandon`, sends nothing | Sends `pipeline/stage.due` under a resume id | **`gate(w + 1)`**, the owed `pipeline/gate.pending` w + 1 | `not_resumable` |
| `parkStageAtGate` (J) | At a gate stage: **`waiting_gate`, `gate(0)`** → `parked` | `stale` | `stale` | `parked`, its replay | `stale` |
| The gate resolver | `stale` | `stale` | `stale` | A tap, or a timeout of waiter w: **claim and resolve**. A timeout of another waiter: `stale` | `stale`; its own committed claim: its replay |
| A waiter w′ (`isPipelineGateParked`) | — | — | — | w′ = w: parked. Else it stops | It stops |

Every cell is a value: no actor throws on a row it can read. The one unlimited write is Fail's arm inside `failTurnAndArm`, already an unlimited exit ([temporal.md → Activities](../.agents/rules/temporal.md#activities)); it reads only text fields. An asynchronous report writes a run only where the failed job owns it or no job does (`none`), so a replacement job's turn or checkpoint and a committed park survive it. A report that fails a `none` run before a queued replacement job claims it leaves that job `stale`.

## Ids and events

| What | Id or key | From |
|-|-|-|
| `pipeline/stage.due` | `pipeline-stage-due-<runId>-<stageIndex>-<iteration>`; data `{ runId, stageIndex, iteration, conversationId }` | The cursor. Recorded owed in the transaction that writes the cursor: `insertOrRecoverRun`, `advanceRun`, the resolver's advance ([owed-events.md](owed-events.md#inventory)) |
| A resumed stage | `pipeline-stage-due-…:resume-<id the CLI mints>` | `cogmo pipeline resume`, once per invocation ([temporal.md → Ids and events](../.agents/rules/temporal.md#ids-and-events)) |
| The stage job, the stage turn's `execution_key`, the stream key, `reply_deliveries.owner_workflow_id`, the checkpoint's `owner` | `flowWorkflowId("pipeline-stage-runner", <event id>)` | The dispatcher |
| The prompt's inbound | `pipeline:<runId>:<stageId>:<iteration>` | The cursor; a Postgres key, never in history |
| Tool calls | `<prompt inbound id>:i<n>:p<position>:<digest>` (`toolCallKey`) | The turn's |
| `pipeline/gate.pending` | `pipeline-gate-pending-<gateKey>:w<waiter>`; data `{ runId, gateKey, waiter, conversationId, timeoutMs, onTimeout }` | Recorded owed with the park, the resume and the re-arm |
| The waiter | `pipeline-gate-waiter:<gateKey>:w<waiter>` | The dispatcher's idempotency on `<gateKey>:w<waiter>`; `cancelOn` `pipeline/gate.settled` keyed the same |
| The gate prompt | `pipeline-gate-prompt:<event id>` | `where: waiter === 0`, so the keyboard posts once per gate |
| The timeout's `pipeline/gate.resolved` | `<gate.pending id>:pipeline-gate-waiter:emit-timeout-resolution` (`agent/pipeline/gate-waiter.workflow.ts:74-84`); data with `waiter` | The waiter's own event, so each generation's is distinct |
| A tap's `pipeline/gate.resolved` | Keyed on the gate and the decision | The tap edge; no `waiter` |
| `pipeline/gate.settled` | Keyed on the gate; data `{ gateKey, waiter }` | Recorded owed with the resolution |
| The settlement wake | `turn-settled-<turnId>` | The turn's |

The keyed inserts are the prompt's inbound (`ON CONFLICT (idempotency_key)` with `targetWhere: idempotency_key IS NOT NULL` to match the partial index `uq_inbound_idempotency_key` (`transport/store/schema.ts:194-196`), as `transport/store/index.ts:918-926` does, and a no-op SET), the stage turn (`ON CONFLICT (execution_key)`), the run (`insertOrRecoverRun`) and every owed event ([inngest.md](../.agents/rules/inngest.md)). Every gate activity returns a closed verdict and loads names in its body: the resolver's `ResolveGateOutcome` keeps `kind`, `status` and the next cursor; its notices are built inside `notifyPipelineGate({ runId, gateKey, notice })`, where `notice` is a kind.

**Waiter generations.** Every waiter has its own id, so the dispatcher's `REJECT_DUPLICATE` start and its one-id `cancelOn` serve unchanged: no dispatcher change. A waiter checks `isPipelineGateParked({ runId, gateKey, waiter })` at its start, before each reminder and before its timeout, and stops when its generation is not the row's. The resolver applies a timeout only from the row's waiter, under the row lock, so two live waiters never resolve twice; a superseded waiter that passed its check sends at most one extra reminder. A resume after a failed timeout resolution starts a waiter whose timeout event has a new id, so the closed resolver's id doesn't swallow it.

**Tap edge.** A button's `callback_data` carries the run id, the action and `gateToken`, the first 8 hex of SHA-256 over a gate key (`agent/pipeline/gate-keyboard.ts`). A keyboard posted from the major uses `pipe2:<runId>:<action>:<token>` over the index-form key, 59 bytes at most against Telegram's 64 ([InlineKeyboardButton](https://core.telegram.org/bots/api#inlinekeyboardbutton)); one posted before the cutover is `pipe:` over the slug-form key. The edge compares a `pipe2:` token only with the index-form token of the run's current gate, and a `pipe:` token only with its slug-form token, then emits the index-form key. Residual: two gates of one run whose tokens collide (2^-32) accept each other's buttons.

## The workflow

`pipelineStageWorkflow` in `agent/pipeline/stage-runner.workflow.ts`: `defineFunction({ id: "pipeline-stage-runner", trigger: "pipeline/stage.due", workflowType: "pipelineStageWorkflow", concurrency: conversationTurnLane })`, the lane `handle-message` declares (`agent/turn-functions.ts:21-25`), exported for it. The dispatcher derives a lane's id from its scope and key, not the function (`temporal/flow/dispatcher.ts:97-101`), so stage jobs and chat turns of one conversation share one queue, and the lane runs one stage of a run at a time.

**Input:** the event; after a continue-as-new, the turn's carry. J is the job's workflow id.

```
loaded = loadStageRun(cursor, J)
  stale                         → done (skipped)
  invalid { reason }            → endStage(reason)
  resume { ending | extracted } → the stage ending
  agentic | gate { originTurnId }
if stageIndex = 0 and originTurnId: up to 15 × (readOriginTurn; sleep 2 s) until ready
gate    → parkStageAtGate → parked | stale → done
agentic → nonCancellable(openStageTurn(cursor, J))
  opened { turnId }             → the turn body
  resume { ending | extracted } → the stage ending
  held { turnId }               → sleep 1 min, open again; at 60 min endStage(stage_error, conversation_held)
  stale | conversation_not_found → done (skipped)
the turn body: decide; pausable(prepareStageTurn); the iteration loop;
  finishStream(complete) → resolveReplyTargets → persistTurn → deliverToSession × owedDeliveryIds
  persisted { stage: ended { ending } } → the stage ending
  persisted { stage: run_moved }        → done (stale)
the turn's exit (any Fail): finishStream(failed) → failTurnAndArm
  failed { stageRun: failed } → notifyStageRun(failed)
  failed { stageRun: left }   → done
  settled | no_turn           → loadStageRun(cursor, J): resume → the stage ending; else done
the stage ending:
  degraded { reason } → endStage(turn_degraded, reason)
  truncated           → endStage(turn_truncated)
  replied             → extractStageArtifact → extracted | invalid (notifyStageRun(failed)) | stale
  extracted           → advanceRun → advanced | completed (notifyStageRun(completed)) | stale
endStage(reason, detail) = nonCancellable(failStageRun(cursor, J, reason, detail)) → failed: notifyStageRun(failed)
any stage activity out of attempts → endStage(stage_error, <activity>_<kind>), the kind from readActivityFailure
```

- **The origin wait** comes before the gate and the opening, as the Inngest runner's `waitForEvent` on `response/ready` does (`agent/pipeline/stage-runner.ts:221-239`). The origin turn runs in the conversation that called `start_pipeline`, on another lane, and its reply may still be streaming. `readOriginTurn` reads `ready` once `origin_turn_id` is terminal and has no `owed` delivery row; at 30 s the stage goes on. A NULL origin is `ready`. A poll, not a signal from the turn: the turn doesn't know about runs, and 15 local reads cost less than coupling it to one.
- **A held conversation** at the open is a turn whose workflow is closed: while the stage job holds the lane no other turn's workflow runs there, and a paused chat turn holds the lane itself. The reconciler fails such a turn within its 15 minutes plus a scan; the stage waits four times that, then `endStage`, which fails a `none` run and leaves another job's `turn`, whose Fail fails the run.
- **Every phase has an exit.** Before the open and in the ending, a failure out of attempts is `endStage`. In the turn body it is the turn's exit, and a turn that had already completed (`settled`) goes back to the stage ending from the checkpoint, so a delivery out of attempts after Complete leaves its rows `owed` for the reconciler and the stage still advances. `failStageRun` out of attempts fails the workflow, and its lane report applies the same ownership guard.
- **Phases** through `stageStateQuery`: `{ kind: "loading" }`, `{ kind: "origin_wait" }`, `{ kind: "opening" }`, `{ kind: "turn"; phase: TurnPhase }`, `{ kind: "ending"; step: "artifact" | "advance" | "fail_run" | "notify" }`, `{ kind: "done"; outcome }`. `turnStateQuery` answers as the turn's body does. `turnControl` reads `admitting` before the turn opens and `finishing` from `persistTurn` on, so an abandon outside the turn is refused `phase`.
- **Continue-as-new** is the turn body's: the carry is under 1 KB and the event is passed again. A stage's history is the turn's bound plus a dozen events.

### Pausing, abandon and cancel

- **A pausing kind pauses the stage turn**, as a chat turn's: the run stays `running`, the lane and the conversation are held, the first pause sends the pause notice to the run's sessions, and the timer, `cogmo turn resume <conversation-id>` or `/repair` in the run's conversation resumes it. At the 24 h ceiling or `MAX_PAUSES` the turn fails with its kind, and Fail fails the run `stage_error`.
- **The stage-only activities never pause.** `extractStageArtifact`'s provider failures are read with `readActivityFailure(error, StageActivityErrorSchema)`; out of attempts, any kind is `endStage(stage_error, extract_<kind>)`. The turn is over, and nothing holds the lane to wait for.
- **`cogmo turn abandon <conversation-id>`** abandons a held stage turn: Fail `operator`, whose arm fails the run; then `notifyStageRun(failed)`. It stops a run mid-stage.
- **A run made terminal under a running stage** (an operator's statement; a future cancel surface): the turn runs to its end, Complete returns `run_moved` and the stage ends `stale` after delivering, or Fail returns `left`. A cancel surface cancels the run and then abandons the stage turn through `turnControl`; `cancelOn` can't reach a laned job (`temporal/flow/define.ts:111`).
- **A native cancel** in the turn body is the turn's cancel exit, Fail `cancelled`, whose arm fails the run; outside it, `endStage(stage_error, cancelled)`.

### The lane report

`report-stage-failure` on `flow/function.failed`, `where: functionId === "pipeline-stage-runner"`, `concurrency: { scope: "turn-report", key: conversationId, limit: 1 }`, the turn report's scope and limit, so the two reports of one conversation queue together. Its activity `reportStageFailure` (30 s, 5) runs behind the conversation write and does what its [Run ownership](#run-ownership) row says: a held turn by the failed job's `execution_key` gets the turn report's Fail ([turn-workflow.md → The lane report](turn-workflow.md#the-lane-report)); a `none` run, or an `ended` or `extracted` one the failed job owns, fails `stage_error` with the report's reason as detail; everything else is left. It sends the run's notice when its own write failed the run. A `cancelled` report finds the cancel exit's write and sends nothing.

## Activities

Each is a use-case file under `agent/pipeline/`, registered through `createStageActivities(deps)` and `resultActivity`. The shared turn activities keep their options (`agent/handle-message/activity-options.ts`); `pausable` wraps `prepareStageTurn` and `llmIteration`. Each stage use case returns `Result` with a closed error union of kinds; `resultActivity` maps provider failures as the turn's activities do, and the workflow reads every failure through `readActivityFailure`.

| Activity | Args → result | Kind, timeouts | Attempts |
|-|-|-|-|
| `loadStageRun` | cursor, job → `agentic { originTurnId }` \| `gate { originTurnId }` \| `resume { ending }` \| `resume { extracted }` \| `stale { status }` \| `invalid { reason: unknown_stage \| unsupported_stage }` | Local, 5 s | 3 |
| `readOriginTurn` | turn → `ready` \| `waiting` | Local, 5 s | 3 |
| `parkStageAtGate` | cursor, job → `parked` \| `stale { status }` | 30 s | 5 |
| `openStageTurn` | cursor, job → `opened { turnId, openedAt }` \| `resume { ending }` \| `resume { extracted }` \| `held { turnId }` \| `stale { status }` \| `conversation_not_found` | 30 s, non-cancellable | 5 |
| `prepareStageTurn` | turn, generation → `prepared` \| `turn_failed` | Heartbeat, 10 min | 3 |
| `extractStageArtifact` | cursor, job → `extracted` \| `invalid` \| `stale { status }` | Heartbeat, 5 min | 3 |
| `advanceRun` | cursor, job → `advanced` \| `completed` \| `stale { status }` | 30 s | 5 |
| `failStageRun` | cursor, job, reason, detail kind → `failed` \| `already_failed` \| `left { turn_held \| owner \| parked }` \| `stale { status }` | 30 s, non-cancellable | 5 |
| `notifyStageRun` | run, `completed` \| `failed` → — | 30 s | 3, best-effort |
| `reportStageFailure` | report → `failed` \| `left` | 30 s | 5 |

- **`persistTurn`** returns, for a pipeline turn, `persisted { …, stage: { kind: "ended"; ending } | { kind: "run_moved" } }`, and `stage: null` for a chat turn; Complete's arm derives `ending` from the turn's last iteration under its lock, and its replay reads it back from the run row. **`failTurnAndArm`** returns `failed { turnId, stageRun: "failed" | "left" }`, its replay reading `stageRun` back from the run row ([Run ownership](#run-ownership)). Both stay total.
- **`loadStageRun`** writes nothing: it returns `resume` only for the job's own `ended` or `extracted` checkpoint, and `agentic` for another's, which `openStageTurn` takes over.
- **`openStageTurn`** reads the run under the conversation's write lock and decides from the phase; it writes the prompt's inbound, the turn and the checkpoint in one transaction, or the owner alone on a takeover.
- **`prepareStageTurn`** is the stage's preparation over the turn's rows, under `preparation-fence.ts`'s fences and the generation guard `prepareTurn` keeps: the profile's model, the stage's tools narrowed by `restrictToStage` and frozen, the system prompt over them, the user row (`buildStagePrompt`, set by `setTurnUserMessage`), compaction and the summary as `compactTurn` runs them, the turn context with no recall and no voice, and `turn_inputs` last with `prompt: { kind: "own" }`.
- **`llmIteration`** of a stage turn whose first iteration the provider refuses with 400 or 413 marks the attachment originals of the user rows after the conversation's last reply up to its own (`markTurnOriginals`, `llm-iteration.ts:681-690`), as a chat turn's does.
- **`toolCall`** builds a pipeline turn's `Service` with no `pipelines` namespace ([pipelines.md → Safety](pipelines.md#safety-proposed)).
- **`extractStageArtifact`** reads the turn's reply row (`turns.reply_message_id`: its text and `messages.model`) and the pinned definition's output schema, never `turn_inputs`, which `turn-retention` may sweep before a late resume extracts. It stores the artifact before the advance reads it, so a retried advance re-bills nothing; `invalid` writes the validator's errors in Postgres and returns only the kind. **`notifyStageRun`** builds its text from the run's rows.

### Logs

The stage's own lines (the workflow's `log`, `loadStageRun`, `openStageTurn`, `failStageRun`, `reportStageFailure`, the gate activities, the cutover's re-arm and boot guard) carry the run id, the cursor's integers, the turn id, the job id and closed kinds only: no pipeline name, stage slug, skill or tool name, prompt, artifact or validator text. A captured-log test plants a distinctive prompt, artifact, pipeline name, stage slug and validator error and asserts none appears. A failed statement's bound parameters in a logged driver error are the logging layer's concern, outside this design.

## Reply delivery

A stage reply is a turn's reply: `resolveReplyTargets` routes a `pipeline` turn as a `scheduled` one, by broadcast to every reachable session of the run's conversation (`turnRouting`, `agent/handle-message/inbound-batch.ts`), voice off; `persistTurn` records its `reply_deliveries` rows with the stage turn's `execution_key` as owner; `deliverToSession` sends each `owed` one through `sendToSession`. A stage reply that renders to nothing is refused as `nothing_to_send` like any other; the Inngest runner's `redeliver-unstreamed` and its direct adapter `deliver` (`agent/pipeline/run-agentic-stage.ts:642`) are deleted with it. The reconciler's delivery scan reads every turn's reply rows (`agent/store/turn-reconcile.ts:145`), and `turn-retention` sweeps a stage turn's child rows as any terminal turn's; the reply row, which extraction reads, stays.

## Cutover

No `turns` row is open at the cutover ([turn-workflow.md → Cutover and deploys](turn-workflow.md#cutover-and-deploys)). The boot's pipeline guard, under the bootstrap lock ahead of migrations, refuses a non-terminal run whose `current_stage` is absent from its pinned definition, and a `waiting_gate` run whose stage is not a gate with its configuration, writing nothing ([orchestration-temporal.md → Cutover](orchestration-temporal.md#cutover-proposed) has the old release's remedy). After the migrations the re-arm:

| Row | Re-arm |
|-|-|
| `running` | `pipeline/stage.due` at its cursor. Its phase is `none`, so the stage runs again: the turn opens on the existing prompt inbound, writes a user row of its own beside the last release's, and re-runs its tools under their keys ([orchestration-temporal.md → Cutover residuals](orchestration-temporal.md#cutover-residuals)) |
| `waiting_gate` | `gate(0)` → `gate(1)` with the owed `pipeline/gate.pending` waiter 1, as a resume: the waiter restarts the gate's full timeout and reminders, and the prompt posts no second keyboard |

## Failure modes

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| The stage job terminated before `openStageTurn` commits | `running`, `none` | The lane report fails the run; a replacement job that opened first is left alone, one that comes after finds it `stale` |
| A pre-open activity out of attempts | `running`, `none` | `endStage` fails the run, with the notice |
| `openStageTurn` commits, result lost | `turn(J, T)`, T `open` | The replay returns `opened` |
| The conversation held by a turn whose workflow closed | `held` | The stage waits; the reconciler fails that turn, and its settlement wake follows. At 60 min `endStage`: a `none` run fails, another job's `turn` is left to its turn's Fail |
| `prepareStageTurn` or an iteration dies, or a worker dies mid-stream or mid-tool | As the turn's | [turn-workflow.md → Failure modes](turn-workflow.md#failure-modes): the stored rows replay; the iteration in flight re-bills |
| A pausing kind out of attempts | T `paused`, `running` | The lane held; the timer, `cogmo turn resume` or `/repair` resumes it; the ceiling fails T and the run |
| `persistTurn` commits, result lost | T `completed`, `ended(J)` | Complete's replay returns the ending from the row |
| A step out of attempts after a committed Complete | T `completed`, `ended(J)`, deliveries maybe `owed` | The exit's Fail returns `settled`; `loadStageRun` returns `resume`, and the stage ending runs. The reconciler delivers the `owed` rows |
| `extractStageArtifact` or `advanceRun` out of attempts | `ended(J)` or `extracted(J)` | `endStage` fails the run (`stage_error`, the activity and kind), with the notice |
| `failStageRun` out of attempts | Unchanged | The workflow fails; the lane report writes by the same guard |
| The job terminated after Complete | `ended(J)` or `extracted(J)` | The lane report fails the run. A resume that ran first owns the checkpoint, and the report leaves it |
| The job terminated with its turn held | `turn(J, T)`, T held | The lane report's Fail, else the reconciler's abandon: Fail's arm fails the run. Residual: the reconciler's abandon sends no notice |
| The lane report out of attempts | `running`, no job | Residual: `cogmo pipeline resume`, whose job opens, takes over or reports `turn_held` |
| `extractStageArtifact` commits, result lost | `extracted(J)` or `failed` | Its replay returns `extracted` or `invalid`; nothing re-bills |
| `advanceRun` commits, result lost | Next cursor, `none`; the next `pipeline/stage.due` owed | Its replay returns `advanced`; the relay delivers the event |
| Between `advanceRun` and the next `pipeline/stage.due` | The owed row | Recorded in the advance's transaction; the relay delivers it |
| A gate job commits the park, then dies | `waiting_gate`, `gate(0)`, `gate.pending` owed | The lane report leaves a parked run; the waiter starts from the owed event |
| A gate resolving while a stage of the run runs | — | Unreachable: a gate resolves from `waiting_gate`, where no stage job writes, and its next `pipeline/stage.due` queues on the lane behind any running job. A tap and a timeout race as [pipelines.md](pipelines.md#run-lifecycle-confirmed) has it |
| `gate.pending` w0 relayed after a resume owed w1 | Waiters w0 and w1 | w0 stops at its first check; a timeout from it is `stale` |
| A timeout resolution fails before settling | `waiting_gate`, waiter closed | `cogmo pipeline resume`: waiter w + 1, whose timeout event has a new id |
| A gate's waiter never started | `waiting_gate`, no timeout | The user's tap, or `cogmo pipeline resume` |
| The run made terminal mid-stage | Terminal, T running | Complete returns `run_moved` or Fail `left`; the stage ends `stale` |
| An abandon mid-stage | T `failed` (`operator`), run `failed` (`stage_error`) | One transaction; the run's notice |
| A native cancel | As the exit's | Fail `cancelled` in the turn, `endStage` outside it; the report finds the write |
| Two stage jobs for one cursor (a duplicate after retention, a resume beside a lost job) | One owner | The lane runs them one at a time; the second waits on `held`, takes over an ending, or finds the cursor moved. A late attempt of the first job's activity fails its owner guard |
| Two runs at once | — | Each run owns its conversation (`pipeline_runs.conversation_id`), so their stages run on different lanes |
| A deploy mid-stage | As the turn's | Activities retry on the new worker; the workflow replays on the new code, behind `patched()` within the released major ([temporal.md → Versioning](../.agents/rules/temporal.md#versioning)) |
| A chat message during a stage | Rows deferred to T | T's exit owes their settlement wake |
| An abandoned stage turn with no deferred rows | `settlement_wake = 'owed'` | The wake `chk_turns_settlement_wake` requires; it routes nothing |
| The origin turn never settles its deliveries | Origin `owed` | The wait proceeds at 30 s |
| The cutover | Runs `running` or `waiting_gate` | [Cutover](#cutover); a stage in flight at the stop runs again |

## `cogmo pipeline resume <run-id>`

`cli/pipeline.ts` re-drives a stranded run by its [Run ownership](#run-ownership) row. A `waiting_gate` run moves to the next waiter generation, recording its owed `pipeline/gate.pending` in the same transaction; any number of resumes each start one waiter, and every superseded one stops. A `running` run gets `pipeline/stage.due` at its cursor under the resume id; its job opens the stage, takes over an ending, or meets a held turn. The CLI refuses a run whose stage turn is held with `turn_held`, naming `cogmo turn resume` and `abandon`, and any run elsewhere with `not_resumable`. A copy of a resume that meets a moved cursor does nothing.

## Versioning

No release has shipped these workflows, so a change to one's commands re-records its history ([turn-workflow.md → Build order](turn-workflow.md#build-order)).

| Workflow | Change | History | PR |
|-|-|-|-|
| `pipelineGateWaiterWorkflow` | The index-form key, `waiter`, the check at its start | `pipeline-gate-waiter-timeout`, `pipeline-gate-waiter-left-gate` re-recorded | 1 |
| `pipelineGateResolverWorkflow` | The next stage and `gate.settled` owed in the resolve's transaction, no `emit`; notices by kind | `pipeline-gate-resolver`, `pipeline-gate-resolver-failed` re-recorded | 1 |
| `pipelineGatePromptWorkflow` | The event without names; `where: waiter === 0` | `pipeline-gate-prompt` re-recorded | 1 |
| `turnWorkflow` | The body moves into shared code; no command changes | Every turn history replays unchanged, which pins it | 2 |
| `pipelineStageWorkflow` | New | `pipeline-stage-agentic` (tools, then advance), `pipeline-stage-gate`, `pipeline-stage-resumed`, `pipeline-stage-paused`, `pipeline-stage-failed` | 4 |
| `reportStageFailureWorkflow` | New | `report-stage-failure` | 4 |

Every history the series records gets a privacy assertion: no pipeline name, stage slug or content in `fetchHistory()`.

## Tests

| Test | Tier | Red against |
|-|-|-|
| `chk_pipeline_runs_stage_phase`: every legal row, and `{"kind":"turn"}`, a missing `owner`, `turnId` or `waiter`, a mismatched cursor and a phase for the wrong status refused through raw SQL; the `stage_index` backfill over `running`, `waiting_gate`, terminal and `unknown_stage` runs; `gate(0)` on parked runs | Unit, PGlite | The current schema |
| The claim migration over a run parked at index 1 holding a slug-form claim of a gate named `1` at index 0, and the same run `running` at index 1 that later parks | Unit, PGlite | — |
| [Run ownership](#run-ownership) as a matrix: each actor over each row state, own and another's, asserting the verdict and that only bold cells write | Unit, PGlite | — |
| The prompt's keyed inbound under a conflict, against the partial index | Unit, PGlite | `ON CONFLICT` without `targetWhere` |
| Complete and Fail of a pipeline turn: no own row moved, no cooldown, deferred rows' settlement wake, the checkpoint, the run failed; a run found elsewhere left; both replays reading the run back; an abandoned pipeline turn with and without deferred rows commits its wake | Unit, PGlite | The chat arms: the own row moved, the cooldown armed |
| The Observer reads a failed stage turn's user row and still excludes a failed chat turn's | Unit, PGlite | The current exclusion |
| `prepareStageTurn`: the narrowed frozen tools, `prompt: { kind: "own" }`, no epoch row, the user row once per turn, the fences; `rebuildTurnView` reproduces its bytes | Unit, PGlite | — |
| `extractStageArtifact` after `turn-retention` swept the turn's child rows; `invalid` writes no text into its result | Unit, PGlite | — |
| The boot guard refuses a `running` and a `waiting_gate` run with an absent stage, and a `waiting_gate` run on an agentic stage, writing nothing | Unit | The re-arm's log-and-skip |
| `pipe:` and `pipe2:` taps: an old button resolves the re-armed gate, one for an earlier gate is refused (a numeric stage name included), a token equal to both forms resolves | Unit | — |
| Captured logs of a stage, a gate and the re-arm, planted with distinctive names and content ([Logs](#logs)) | Integration | The re-arm's `stageId` |
| A stage beside a chat turn on one lane: `chatStart > draftEnd` in `pipeline-run.integration.test.ts`, and a message during a stage deferred to it and answered by its settlement wake | Integration | The suspended assertion |
| A stage with tools: a retry after a committed iteration and a settled tool row re-runs neither; termination after the advance still runs the next stage | Integration | — |
| A delivery out of attempts after a committed Complete: the stage still extracts and advances, the reconciler delivers; and, separately, the job terminated after Complete: the report fails the run, a resume before it takes over | Integration | A run left `running` |
| `extractStageArtifact` out of attempts on a provider outage fails the run with its notice | Integration | — |
| A paused stage turn resumed by the timer and by `/repair`; one at the ceiling fails the run; an abandon fails the run with its notice | Integration, short periods | The Inngest runner: an outage fails the run |
| A degraded, truncated and invalid stage fail the run after the transcript and delivery; an `owed` stage delivery after termination is delivered by the reconciler | Integration | The reconciler reads no stage reply |
| The origin wait ends at the origin's delivery, before a first-stage gate too; a NULL origin doesn't wait | Integration | The gate parks first |
| Gate generations: a resume after the waiter closed, two resumes in a row, a late w0 beside w1, a resume after a failed timeout resolution; one keyboard, one resolution | Integration | — |
| Replay histories ([Versioning](#versioning)) | Unit, `replay.test.ts` | — |

## Build order

Each PR lands on `next-major` with its tests, typechecks alone and leaves no dead export. PRs 1 and 2 each add a migration; the second to merge regenerates its own.

1. **Pipeline ids and gate generations.** `stage_index`, `origin_turn_id`, `stage_phase` and `stage_checkpoint` with the `gate` variant and the CHECK, the backfill and the boot guard; the stage, gate-pending, gate-resolved and gate-settled contracts in the index form with `waiter`, all producers and consumers together; the waiter's generation checks and the prompt's `where`; the resolver's advance and `gate.settled` owed in its transaction, its final contract; `notifyPipelineGate` by kind; the tap edge's two forms and the claim migration; the gate re-arm as a generation and the re-arm's log without the slug; `cogmo pipeline resume` for `waiting_gate`; pipelines.md's Data Model; the three gate histories re-recorded with privacy assertions. The Inngest stage runner reads the new event, parks with `gate(0)` and waits on `response/ready` for the conversation of `origin_turn_id`.
2. **The turn's body and the pipeline source.** The turn body moved into shared workflow code with the preparation and ending passed in; `turn_batch_source += 'pipeline'` with its arms (routing, Complete's and Fail's own rows, cooldown, notice, `toolCall`'s `Service`, the Observer's exclusion); `pins.prompt`; the cache site by source. The turn's histories replay unchanged. Parallel with 1: it touches no pipeline file.
3. **The stage's use cases.** The `turn`, `ended` and `extracted` variants; `openStageTurn`, `prepareStageTurn`, Complete's and Fail's run arms with `persistTurn`'s and `failTurnAndArm`'s verdicts, `extractStageArtifact`, `advanceRun`, `failStageRun`, `parkStageAtGate`, `loadStageRun`, `notifyStageRun`, `reportStageFailure`, `@public` for 4; the ownership matrix and the other unit tests; pipelines.md's Data Model. After 1 and 2.
4. **The stage move.** `pipelineStageWorkflow` on `conversationTurnLane`, exported from `agent/turn-functions.ts`; `report-stage-failure`; the owed `pipeline/stage.due` at start and advance and the owed `pipeline/gate.pending` with the park; the stage re-arm; `cogmo pipeline resume` for `running`; `ToolCallContext.turnId`'s doc comment naming the run's origin; replay histories; the integration tests above, `chatStart > draftEnd` restored. Deleted: the Inngest `pipeline-stage-runner`, `run-agentic-stage.ts`, its `already_terminal` arm, `ToolSpec.durable` with inngest.md's durability policy, and slice 6's concurrency exception in orchestration-temporal.md. After 3.

What the series leaves: the Inngest functions left are the channels' (`boot/runtime.ts:285`).

## Open questions

1. **Where the stage turn's rows live.** The owner chose **(a2)** in the chat turn's design review: iteration outcomes and tool results stored as `turn_iterations` stores them, "through a fourth table or a nullable owner on the turn tables", over **(b)**, a `turns` row with `batch_source = 'pipeline'`, set aside because it "touches admission, routing and the Observer". Both give the same retry windows.
   - (b), as designed here. Admission is untouched (a pipeline inbound is `exempt` and never claimed); routing routes a non-`user` turn as under `queue`; the Observer change is one narrowed exclusion. What it touches is Complete's and Fail's arms, `turnRouting`, `pins.prompt`, the cache site and the Observer's scan. Pro: every turn activity, the pauses, abandon, the reconciler, retention, liveness and delivery, unchanged; a message sent during a stage defers to it. Con: `turns` holds a second kind of turn, and every exhaustive match over `turn_batch_source` gains an arm.
   - (a2), stage-owned rows: a unit table for the stage turn with its status and generation (schema beyond the approved set), and either copies of the four leased activities and their store transitions or an owner union through every guard. Pro: `turns` stays chat-only. Con: roughly the turn's store and activity layers again, or a polymorphic guard in each; its own reconciler, retention and delivery scans; a paused or abandoned stage built anew.
   - *Recommend (b).* **Irreversible** once the major ships: the enum value and the stage rows in `turns` are in a released migration. It reverses an owner decision, so it waits for the owner.
2. **`stage_phase` as a pgEnum column**, beyond the approved columns. (a) The column, with the checkpoint as its per-phase data and the CHECK above tying them ([state-machines.md](../.agents/rules/state-machines.md): status is a `pgEnum` column, never inferred). (b) No column: the run's `status` is the status, and the stage execution's phase is the checkpoint's `kind`, which the CHECK requires (`(stage_checkpoint->>'kind' IN ('gate', 'turn', 'ended', 'extracted')) IS TRUE`) and pairs with `status`; every guard reads `stage_checkpoint->>'kind'` as text, `none` is NULL, and the design is otherwise unchanged. *Recommend (a)*: the rule, and a phase a query can group by without JSON. **Irreversible**: a released column.
3. **Where the waiter generation lives.** (a) In the checkpoint's `gate` variant, which extends `stage_checkpoint` to `waiting_gate` runs: no new column. (b) A `gate_waiter` integer column. (c) None: no gate resume, the waiter's id stays `pipeline-gate-waiter:<gateKey>`, and a gate whose waiter is lost or whose timeout resolution failed waits for a tap: residual. *Recommend (a)*. **Irreversible**: released rows and waiter ids hold the form.
4. **Does a stage turn pause?** (a) Yes, as a chat turn: a provider outage holds the run's conversation up to the 24 h ceiling and the stage resumes with its progress. (b) No: a pausing kind fails the run, and the user restarts it. *Recommend (a)*: it gives the run a pause without a run status. Reversible.
5. **A degraded stage's apology.** (a) `degradedReply` as in a chat turn: the take-back, then a billed apology, then the run's failure notice. (b) No apology, which needs a `persistTurn` arm with no reply row for a turn that kept nothing, against `chk_turns_reply`. *Recommend (a)*. Reversible.
6. **A run whose stage job failed after Complete.** (a) The lane report fails it, as above; `cogmo pipeline resume` before the report resumes it. (b) The report re-drives the stage with an owed `pipeline/stage.due` keyed on the checkpoint and a re-drive count in it, failing the run past a bound. *Recommend (a)*: the failed job exhausted its own exit first, so a re-drive meets the same fault. Reversible.
7. **The prompt inbound's key.** (a) Keep `pipeline:<runId>:<stageId>:<iteration>`, a Postgres key that never reaches history, so the cutover's re-run finds the prompt row the last release wrote. (b) The index form, so a later stage rename can't matter; the cutover re-run writes a second inbound. *Recommend (a)*. **Irreversible** in practice: released rows hold the form, and a change needs a lookup over both.
