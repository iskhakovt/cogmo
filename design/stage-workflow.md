# The Stage on Temporal `[proposed]`

Slice 6b of [orchestration-temporal.md](orchestration-temporal.md#migration-plan-proposed): `pipeline-stage-runner` as a Temporal workflow on the conversation's turn lane. A stage's agentic turn is a `turns` row driven by the chat turn's body and activities ([turn-workflow.md](turn-workflow.md)); this doc says what the stage adds around it, what it changes in the turn, and what it leaves out. The run's lifecycle, gates and artifacts are [pipelines.md](pipelines.md)'s. Paths are under `apps/server/src/`.

History holds ids, kinds, counts and statuses only, as [turn-workflow.md](turn-workflow.md) states it. From this series on that holds for pipelines too: no pipeline name, stage slug, prompt, artifact, notice text or validation message reaches a workflow id, an argument, a result, a signal, an update, a query, an emitted event, a failure detail or a log line.

## Decision: the stage turn is a turn

A stage turn is a `turns` row with `batch_source = 'pipeline'`, opened by the stage workflow instead of admission and driven by the turn workflow's body from `decide` on. Its iterations, tool calls and inputs are the turn tables' rows, so a retry replays the committed call plan with the chat turn's windows: the iteration in flight re-bills, a `safe` call whose result was lost runs again with its key, and a `once` call started and not settled reads `unknown`. That is option (a2)'s contract ([Open questions](#open-questions) 1 on how it is stored).

**Why not a stage-owned copy.** Every turn activity is bound to the `turns` row. The store guard of every iteration and tool write reads the turn `FOR SHARE` and compares its `pauses` with the lease's generation (`agent/store/turn-iterations.ts:1025-1053`); `llmIteration` loads `turn_inputs` and `user_message_id` by turn (`agent/handle-message/llm-iteration.ts:165-180`); the stream key is the turn's `execution_key` (`agent/handle-message/turn-stream-context.ts`); the reconciler's delivery scan joins `reply_deliveries` to `turns.reply_message_id` (`agent/store/turn-reconcile.ts:145`). A stage-owned set of rows would need either a second copy of those use cases and their store transitions, or an owner union through every guard, plus a durable generation of its own so that a re-driven stage outranks a dead attempt's lease. A `turns` row has all of it, and a re-driven stage gets a new row and so new leases.

**Why one workflow per function, sharing a body.** The stage has its own trigger (`pipeline/stage.due`), steps with no turn (load, the gate, the origin wait), and an ending after the turn (artifact, advance); the turn has admission and its own ending. Two workflow types, `turnWorkflow` and `pipelineStageWorkflow`, call one body, the turn's `decide`, `pausable`, iteration loop, controls and exits, moved out of `agent/handle-message.workflow.ts` into workflow code both import, with the turn's preparation and ending passed in. No child workflow: Temporal advises "There is no reason to use Child Workflows only for code organization" ([Child Workflows](https://docs.temporal.io/child-workflows)), and the turn's `execution_key` already is its workflow's id, which a child would make a second id for.

| The stage path | |
|-|-|
| **Shares** | The `turns` row and its child tables; leases and generations; `llmIteration`, `toolCall`, `completeIteration`, `degradedReply`, `finishStream`, `resolveReplyTargets`, `persistTurn`, `deliverToSession`, `failDelivery`, `loadTurnFlags`, `pauseTurn`, `resumeTurn`, `notifyPaused`, `failTurnAndArm`; `decide`, `pausable`, the pause timer and ceiling; `turnControl` and `cogmo turn resume` and `abandon`; the exit's writes, non-cancellable and retried without limit; `reply_deliveries`; the lane report's shape; the reconciler's held, settlement and delivery scans; `turn-retention`; liveness's open turns; continue-as-new; attempt logs and the heartbeat rule |
| **Replaces** | Admission with `openStageTurn`; `prepareTurn` with `prepareStageTurn`; the chat ending's `announceReply` and telemetry with the stage ending (artifact, advance, the run's notice); `notifyTurnFailure` with `notifyStageRun`; Fail's cooldown write with the run's failure |
| **Does not inherit** | Routing and debounce: `pipeline/stage.due` starts it. Interrupt and the busy policy: `chk_turns_interrupt` admits only `user` turns (`agent/store/schema/turns.ts:144`) and `routeWake` routes a held non-`user` turn as under `queue` (`agent/turn/route-wake.ts:191`), so a message sent during a stage waits for it. The cooldown: a stage turn probes, arms and clears none. `response/ready`: a stage reply arms no idle timer, as today. `conversation/degraded`: a degraded stage fails its run instead |
| **Inherits by choice** | `/repair` resumes a paused stage turn, as it resumes any held paused turn: it is the user's retry-now ([Pauses](#pausing-abandon-and-cancel)) |

## Units

| Unit | Durable id | Storage |
|-|-|-|
| A run | `pipeline_runs.id` | `pipeline_runs` |
| A stage execution | The cursor `(run_id, stage_index, iteration)`; its event id `pipeline-stage-due-<runId>-<stageIndex>-<iteration>` | `pipeline_runs` at that cursor, and `stage_checkpoint` |
| A stage job | The workflow id the dispatcher derives from the event id (`flowWorkflowId`, `temporal/flow/dispatcher.ts`) | History |
| A stage turn | `turns.execution_key`, the stage job's workflow id | `turns` with `batch_source = 'pipeline'` |
| The stage's prompt | The inbound keyed `pipeline:<runId>:<stageId>:<iteration>`, `source = 'pipeline'`, `exempt` | `inbound_messages`; the turn's user row in `messages` |
| A gate | The gate key `<runId>:<stageIndex>:<iteration>` | `pipeline_runs` at `waiting_gate` |

Iterations, tool calls, leases, pauses and reply deliveries are the turn's units. A stage execution has at most one held turn; a later turn for the same cursor exists only after the earlier one failed, and then the run has failed with it ([Stage checkpoint](#stage-checkpoint)).

## Storage

**`turns`.** `turn_batch_source += 'pipeline'`. A pipeline turn's `inbound_ids` is its prompt's inbound, which is `exempt` (`chk_inbound_batch_exempt`, `transport/store/schema.ts:208`), so Complete and Fail leave it alone: they move a chat turn's own rows (`agent/store/turns.ts:786-797`, `:916-922`), and their pipeline arm moves none. `probed_cooldown_epoch` is NULL. No CHECK names the value, so one migration carries it. `turns` is empty when the major migrates.

**`turn_inputs`.** `FrozenTurnInputsSchema.pins.systemPromptSnapshotId` becomes `pins.prompt`: `{ kind: "epoch", snapshotId }` for a chat turn, `{ kind: "own", rendered }` for a stage turn, which sends the system prompt its stage assembles over its narrowed tools and opens no epoch, so the conversation's next chat turn continues its own epoch. `rebuildTurnView` reads the epoch's snapshot (`agent/handle-message/rebuild-turn-view.ts:55-60`) or the frozen text. The cache intent's site follows `batch_source` (`turnCacheIntent(conversationId, "stage")`), where `llmIteration` passes `"chat"` today (`llm-iteration.ts:332`). The schema is unreleased, so the union replaces the field. [prompt-caching.md](prompt-caching.md) step 5 later moves stage turns to `epoch`.

**`pipeline_runs`** gains the approved columns:

| Column | Type | |
|-|-|-|
| `stage_index` | integer NOT NULL, `CHECK (stage_index >= 0)` | The position of `current_stage` in the pinned definition, written with it. The migration backfills it from each run's definition; a terminal run whose stage is absent (`unknown_stage`) gets 0. A non-terminal run with an absent stage is refused by the boot guard before any migration ([Cutover](#cutover)) |
| `origin_turn_id` | UUID FK `turns.id`, nullable | The turn whose `start_pipeline` call opened the run, from `ToolCallContext.turnId` (`agent/tools.ts:38`); NULL for a run opened with no turn, and on every run the cutover finds |
| `stage_checkpoint` | JSONB, `StageCheckpointSchema` | The current stage's turn and how far it got ([below](#stage-checkpoint)) |

```sql
CHECK chk_pipeline_runs_checkpoint: stage_checkpoint IS NULL OR (status = 'running'
  AND (stage_checkpoint->>'stageIndex')::int = stage_index
  AND (stage_checkpoint->>'iteration')::int = iteration)
```

`chk_pipeline_runs_parked_gate_unclaimed` compares the claim's gate key with `id || ':' || stage_index || ':' || iteration`. The migration that rewrites it runs, between the generated `DROP CONSTRAINT` and `ADD CONSTRAINT`, a commented data statement setting `gate_resolution = NULL` on every run: a claim only lets the resolver that wrote it recognise its own commit on a retry, no resolver crosses the cutover, and a retained slug-form claim of an earlier gate can equal a later gate's index-form key when a stage is named with a number.

## States

**Lock order:** `conversations`, `turns`, `turn_iterations`, `turn_tool_results`, `pipeline_runs`. Every run transition outside a turn locks only `pipeline_runs`. A run transition locks the row (`SELECT … FOR UPDATE`), checks its guard and writes by id, which under the row lock and REPEATABLE READ is the conditional UPDATE ([pipelines.md → Run lifecycle](pipelines.md#run-lifecycle-confirmed)).

The run's statuses are unchanged ([pipelines.md → Data Model](pipelines.md#data-model-confirmed)). The stage turn's are the turn's ([turn-workflow.md → States](turn-workflow.md#states)): `open`, `paused`, `completed`, `failed`; never `interrupted`.

### Stage checkpoint

`StageCheckpointSchema`, discriminated on `kind`; every variant carries `stageIndex`, `iteration` and `turnId`:

| `kind` | Means | Extra |
|-|-|-|
| `turn` | The stage turn is opened: held, or ended since | — |
| `replied`, `degraded`, `truncated` | The turn completed with that ending: its reply and delivery rows are committed | — |
| `extracted` | The artifact is extracted | `artifact`: `StageArtifact`, or null when the stage declares no output |

```mermaid
stateDiagram-v2
  [*] --> none
  none --> turn: openStageTurn
  turn --> replied: Complete, final reply
  turn --> degraded: Complete, degraded reply
  turn --> truncated: Complete, cut-off reply
  replied --> extracted: extractStageArtifact
  extracted --> none: advanceRun (next stage) or completeRun
  turn --> none: Fail of the turn, run failed
  degraded --> none: failStageRun
  truncated --> none: failStageRun
  replied --> none: artifact invalid, run failed
  none --> none: parkStageAtGate, the run waiting_gate
```

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | run `running`, checkpoint NULL | `insertOrRecoverRun` (`start_pipeline`) | Keyed insert on `idempotency_key` | First stage, `stage_index = 0`, `origin_turn_id`; the owed `pipeline/stage.due` |
| NULL | `turn` | `openStageTurn` | Under the conversation write, no turn held (`uq_turns_open`); run `running` at `(stage_index, iteration)`, checkpoint NULL | The prompt's inbound (keyed `ON CONFLICT`); the `turns` row (keyed on `execution_key`), `open`, `pauses = 0`; the checkpoint |
| `turn` (T) | `replied`, `degraded`, `truncated` | `persistTurn`, Complete's pipeline arm | Complete's, then the run `running` at the cursor with checkpoint `turn` of T | Complete's writes; the checkpoint. A run found elsewhere is left, and Complete commits alone (`run_moved`) |
| `replied` | `extracted` | `extractStageArtifact` | Run at the cursor, checkpoint `replied` | `artifact` |
| `replied` | NULL, run `failed` (`artifact_invalid`) | `extractStageArtifact` | The same | `failure_reason`, `failure_detail` (the validator's errors) |
| `extracted` | NULL, cursor moved | `advanceRun` | Run at the cursor, checkpoint `extracted` | `stage_outputs[stage]`, `current_stage`, `stage_index`; the owed next `pipeline/stage.due` |
| `extracted` | NULL, run `completed` | `completeRun` | The same, at the last stage | `stage_outputs[stage]` |
| `turn` (T) | NULL, run `failed` (`stage_error`) | `failTurnAndArm`, Fail's pipeline arm | Fail's, then the run `running` at the turn's cursor with checkpoint `turn` of T | Fail's writes for a pipeline turn; `failure_detail` the turn's failure kind |
| any | NULL, run `failed` | `failStageRun` (`failRunAt`) | Run non-terminal at the cursor; `already_failed` for the same reason there | `failure_reason`, `failure_detail` |
| NULL | NULL, run `waiting_gate` | `parkStageAtGate` | Run `running` at the cursor | `status`; the owed `pipeline/gate.pending` |
| run `waiting_gate` | `running` at the next cursor, or terminal | The gate resolver ([pipelines.md](pipelines.md#run-lifecycle-confirmed)) | Its claim | Its writes; from this series the owed next `pipeline/stage.due` in the same transaction |

Illegal: every other transition. A pipeline turn that is terminal while its run's checkpoint is still `turn` is unreachable, since Complete and Fail move the checkpoint in their transaction; a read that finds it throws, a bug.

### What Fail and Complete do for a pipeline turn

| | Chat turn | Pipeline turn |
|-|-|-|
| Own rows | Complete `answered`; Fail `pending` | Untouched (`exempt`) |
| Deferred rows | The settlement wake | The same: chat rows routed to the held stage turn are its deferred rows |
| Cooldown | Fail arms per kind (`agent/turn/fail-turn.ts:84-88`); Complete clears what it probed | Neither |
| Failure notice | `notifyTurnFailure` per kind | None from Fail; the workflow's `notifyStageRun(failed)` |
| The run | — | Complete writes the checkpoint; Fail fails the run `stage_error` with the kind as detail. Both leave a run found elsewhere |

Fail's verdict for a pipeline turn is `failed { turnId, stageRun: "failed" | "left" }`; a replay reads `stageRun` back from the run row (`failed` at the turn's cursor with `stage_error`). Both writes stay total: every run state is a value, so the exit write never throws on a row it can read.

## Ids and events

| What | Id or key | From |
|-|-|-|
| `pipeline/stage.due` | `pipeline-stage-due-<runId>-<stageIndex>-<iteration>`; data `{ runId, stageIndex, iteration, conversationId }` | The cursor. Recorded owed in the transaction that writes the cursor: `insertOrRecoverRun`, `advanceRun`, the resolver's advance ([owed-events.md](owed-events.md#inventory)) |
| A resumed stage | `pipeline-stage-due-…:resume-<id the CLI mints>` | `cogmo pipeline resume`, once per invocation |
| The stage job, the stage turn's `execution_key`, the stream key, `reply_deliveries.owner_workflow_id` | `flowWorkflowId("pipeline-stage-runner", <event id>)` | The dispatcher |
| The prompt's inbound | `pipeline:<runId>:<stageId>:<iteration>` | The cursor; a Postgres key, never in history |
| Tool calls | `<prompt inbound id>:i<n>:p<position>:<digest>` (`toolCallKey`) | The turn's |
| `pipeline/gate.pending` | `pipeline-gate-pending-<gateKey>`; data `{ runId, gateKey, conversationId, timeoutMs, onTimeout }` | Recorded owed with the park |
| The waiter | `pipeline-gate-waiter:<gateKey>` | The dispatcher's idempotency on the gate key (`agent/pipeline/gate-functions.ts:35-36`) |
| `pipeline/gate.resolved` | Keyed on the gate and the decision, as today | The tap or the waiter |
| The settlement wake | `turn-settled-<turnId>` | The turn's |

The keyed inserts are the prompt's inbound (`ON CONFLICT (idempotency_key) DO UPDATE` with a no-op SET), the stage turn (`ON CONFLICT (execution_key)`), the run (`insertOrRecoverRun`) and every owed event ([inngest.md](../.agents/rules/inngest.md)). Every gate activity returns a closed verdict and loads names in its body: the resolver's `ResolveGateOutcome` keeps `kind`, `status` and the next cursor; its notices are built inside `notifyPipelineGate({ runId, gateKey, notice })`, where `notice` is a kind.

**Tap edge.** A button's `callback_data` carries the run id, the action and `gateToken`, the first 8 hex of SHA-256 over a gate key (`agent/pipeline/gate-keyboard.ts`). A keyboard posted from the major uses `pipe2:<runId>:<action>:<token>` over the index-form key, 59 bytes at most against Telegram's 64 ([InlineKeyboardButton](https://core.telegram.org/bots/api#inlinekeyboardbutton)); one posted before the cutover is `pipe:` over the slug-form key. The edge compares a `pipe2:` token only with the index-form token of the run's current gate, and a `pipe:` token only with its slug-form token, then emits the index-form key. Residual: two gates of one run whose tokens collide (2^-32) accept each other's buttons.

## The workflow

`pipelineStageWorkflow` in `agent/pipeline/stage-runner.workflow.ts`: `defineFunction({ id: "pipeline-stage-runner", trigger: "pipeline/stage.due", workflowType: "pipelineStageWorkflow", concurrency: conversationTurnLane })`, the lane `handle-message` declares (`agent/turn-functions.ts:21-25`). The dispatcher derives a lane's id from its scope and key, not the function (`temporal/flow/dispatcher.ts:97-101`), so stage jobs and chat turns of one conversation share one queue. A run owns its conversation, so the lane also runs one stage of a run at a time.

**Input:** the event; after a continue-as-new, the turn's carry.

```
loaded = loadStageRun(cursor)
  not_found | not_at_cursor        → done (skipped)
  unknown_stage | unsupported_stage → failStageRun(reason); notifyStageRun(failed); done
  gate                             → parkStageAtGate → done (waiting_gate)
  checkpointed { kind }            → the stage ending from that kind
  agentic { originTurnId }         → go on
if originTurnId and stageIndex = 0: up to 15 × (readOriginTurn; sleep 2 s) until ready
opened = nonCancellable(openStageTurn(cursor, executionKey))
  held                       → sleep 1 min, open again; at 60 min failStageRun(stage_error, conversation_held)
  not_at_cursor              → done (skipped)
  checkpointed { kind }      → the stage ending from that kind
  settled { status }         → loadStageRun again: the turn's own exit already wrote the run
  opened { turnId, openedAt } → the turn body: decide; pausable(prepareStageTurn); the iteration loop
the turn body's ending: finishStream(complete) → resolveReplyTargets → persistTurn
  → deliverToSession × owedDeliveryIds → the stage ending
the turn body's exit (any Fail): finishStream(failed) → failTurnAndArm → notifyStageRun(failed) when stageRun = failed
the stage ending:
  run_moved                  → done (stale)
  degraded                   → failStageRun(turn_degraded, reason); notifyStageRun(failed)
  truncated                  → failStageRun(turn_truncated); notifyStageRun(failed)
  replied                    → extractStageArtifact: invalid → notifyStageRun(failed); extracted → advance
  extracted                  → advanceRun | completeRun → completed: notifyStageRun(completed)
```

- **The origin wait** replaces `waitForEvent` on `response/ready` for the starting chat conversation (`agent/pipeline/stage-runner.ts:221-227`). The origin turn runs in the conversation that called `start_pipeline`, on another lane, and its reply may still be streaming to a session `start_pipeline` routed onto the run. `readOriginTurn` reads `ready` once `origin_turn_id` is terminal and has no `owed` delivery row; at 30 s the stage goes on, as today when the event never came. A NULL origin is `ready`. A poll, not a signal from the turn: the turn doesn't know about runs, and 15 local reads cost less than coupling it to one.
- **A held conversation** at the open is a turn whose workflow is closed: while the stage job holds the lane no other turn's workflow runs there, and a paused chat turn holds the lane itself. The reconciler fails such a turn within its 15 minutes plus a scan; the stage waits on a timer, four times that, then fails the run.
- **Phases** through `stageStateQuery`: `{ kind: "loading" }`, `{ kind: "origin_wait" }`, `{ kind: "opening" }`, `{ kind: "turn"; phase: TurnPhase }`, `{ kind: "ending"; step: "artifact" | "advance" | "fail_run" | "notify" }`, `{ kind: "done"; outcome }`. `turnStateQuery` answers as the turn's body does. `turnControl` reads `admitting` before the turn opens and `finishing` from `persistTurn` on, so an abandon outside the turn is refused `phase`.
- **Continue-as-new** is the turn body's: the carry is under 1 KB and the event is passed again. A stage's history is the turn's bound plus a dozen events.

### Pausing, abandon and cancel

- **A pausing kind pauses the stage turn**, as a chat turn: the run stays `running`, the lane and the conversation are held, the first pause sends the pause notice to the run's sessions, and the timer, `cogmo turn resume <conversation-id>` or `/repair` in the run's conversation resumes it. At the 24 h ceiling or `MAX_PAUSES` the turn fails with its kind, and Fail fails the run `stage_error`. A pausing kind out of `extractStageArtifact`'s attempts fails the run: the turn is over, and nothing holds the lane to wait for.
- **`cogmo turn abandon <conversation-id>`** abandons a held stage turn: Fail `operator`, which fails the run; then `notifyStageRun(failed)`. It is the way to stop a run mid-stage ([pipelines.md](pipelines.md#run-lifecycle-confirmed) has no other).
- **A run made terminal under a running stage** (an operator's statement; a future cancel surface): the turn runs to its end, `persistTurn` commits the reply without the checkpoint and returns `run_moved`, and the stage ends `stale` after delivering it. A cancel surface cancels the run and then abandons the stage turn through `turnControl`; `cancelOn` can't reach a laned job (`temporal/flow/define.ts:111`), and the turn's own fences are the turn row, not the run.
- **A native cancel** is the turn's cancel exit, Fail `cancelled`, which fails the run.

### The lane report

`report-stage-failure` on `flow/function.failed`, `where: functionId === "pipeline-stage-runner"`, `concurrency: { scope: "turn-report", key: conversationId, limit: 1 }`, the turn report's scope and limit, so the two reports of one conversation queue together. Its activity `reportStageFailure` (30 s, 5) runs behind the conversation write: a held turn by `execution_key` gets the lane report's Fail ([turn-workflow.md → The lane report](turn-workflow.md#the-lane-report)), which fails the run; with no turn, `failRunAt(stage_error, <report reason>)` at the event's cursor; then the run's notice unless the run was already terminal or the cancel exit sent it.

## Activities

Each is a use-case file under `agent/pipeline/`, registered through `createStageActivities(deps)` and `resultActivity`. The shared turn activities keep their options (`agent/handle-message/activity-options.ts`); `pausable` wraps `prepareStageTurn` and `llmIteration`.

| Activity | Args → result | Kind, timeouts | Attempts |
|-|-|-|-|
| `loadStageRun` | cursor → `agentic { originTurnId }` \| `gate` \| `checkpointed { kind }` \| `not_at_cursor` \| `not_found` \| `unknown_stage` \| `unsupported_stage` | Local, 5 s | 3 |
| `readOriginTurn` | turn → `ready` \| `waiting` | Local, 5 s | 3 |
| `parkStageAtGate` | cursor → `parked` \| `stale { status }`; a replay finding `waiting_gate` at the cursor returns `parked` | 30 s | 5 |
| `openStageTurn` | cursor, execution key → `opened { turnId, openedAt }` \| `settled { turnId, status }` \| `checkpointed { kind }` \| `held` \| `not_at_cursor` \| `conversation_not_found` | 30 s, non-cancellable | 5 |
| `prepareStageTurn` | turn, generation → `prepared` \| `turn_failed` | Heartbeat, 10 min | 3 |
| `extractStageArtifact` | cursor, turn → `extracted` \| `invalid` (the run failed in its transaction) \| `stale { status }` | Heartbeat, 5 min | 3 |
| `advanceRun` | cursor → `advanced` \| `completed` \| `stale { status, stageIndex, iteration }` | 30 s | 5 |
| `failStageRun` | cursor, reason, detail kind → `failed` \| `already_failed` \| `stale { status }` \| `not_found` | 30 s, non-cancellable | Unlimited |
| `notifyStageRun` | run, `completed` \| `failed` → — | 30 s | 3, best-effort |
| `reportStageFailure` | report → `failed` \| `left` | 30 s | 5 |

- **`openStageTurn`** reads the run under the conversation's write lock and decides from the checkpoint: NULL opens; `turn` of its own key is its replay (`opened`, or `settled` for a terminal turn); a later kind is `checkpointed`. It writes the prompt's inbound, the turn and the checkpoint in one transaction.
- **`prepareStageTurn`** is the stage's preparation over the turn's rows, under `preparation-fence.ts`'s fences and the generation guard `prepareTurn` keeps: the profile's model, the stage's tools narrowed by `restrictToStage` and frozen, the system prompt over them, the user row (`buildStagePrompt`, set by `setTurnUserMessage`), compaction and the summary as `compactTurn` runs them, the turn context with no recall and no voice, and `turn_inputs` last with `prompt: { kind: "own" }`. A re-run writes its own user row: a stage turn of a re-driven cursor is a new turn, as a chat turn of released rows is.
- **`toolCall`** builds a pipeline turn's `Service` as the stage does today: no `pipelines` namespace ([pipelines.md → Safety](pipelines.md#safety-proposed)).
- **`failStageRun`** never runs out of attempts, inside `CancellationScope.nonCancellable`, with the exit's `lock_timeout` and `statement_timeout`; every row it can read is a value. **`extractStageArtifact`** stores the artifact before the advance reads it, so a retried advance re-bills nothing; its `invalid` writes the validator's errors in Postgres and returns only the kind. **`notifyStageRun`** builds its text from the run's rows.
- **Errors.** Each use case returns `Result` with a closed error union of kinds; `resultActivity` maps provider failures as the turn's activities do, and the stage-only activities have no pausing kind.

## Reply delivery

A stage reply is a turn's reply: `resolveReplyTargets` routes a `pipeline` turn as a `scheduled` one, by broadcast to every reachable session of the run's conversation (`turnRouting`, `agent/handle-message/inbound-batch.ts`), voice off; `persistTurn` records its `reply_deliveries` rows with the stage turn's `execution_key` as owner; `deliverToSession` sends each `owed` one through `sendToSession`. `redeliver-unstreamed` and its direct adapter `deliver` (`agent/pipeline/run-agentic-stage.ts:642`) go with the Inngest stage runner, so a stage reply that renders to nothing is refused as `nothing_to_send` like any other. The reconciler's delivery scan already reads every turn's reply rows (`agent/store/turn-reconcile.ts:145`), and `turn-retention` sweeps a stage turn's rows as any terminal turn's.

## Cutover

No `turns` row is open at the cutover ([turn-workflow.md → Cutover and deploys](turn-workflow.md#cutover-and-deploys)). The boot's pipeline guard refuses a non-terminal run whose `current_stage` is absent from its pinned definition, writing nothing ([orchestration-temporal.md → Cutover](orchestration-temporal.md#cutover-proposed)). After the migrations the re-arm:

| Row | Re-arm |
|-|-|
| `running` | `pipeline/stage.due` at its cursor. No checkpoint exists, so the stage runs again: the turn opens on the existing prompt inbound, writes a user row of its own, and re-runs its tools under their keys ([orchestration-temporal.md → Cutover residuals](orchestration-temporal.md#cutover-residuals)) |
| `waiting_gate` | The waiter under the index-form key, started through `dispatcher.startRun` with the gate's full timeout and reminders, as [orchestration-temporal.md](orchestration-temporal.md#cutover-proposed) states |

## Failure modes

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| The stage job dies before `openStageTurn` commits | Run at the cursor, no checkpoint | The workflow task retries on the same history; a terminated job's lane report fails the run |
| `openStageTurn` commits, result lost | Checkpoint `turn`, turn `open` | The replay finds its own key and returns `opened` |
| The conversation held by a turn whose workflow closed | `held` | The stage waits; the reconciler fails that turn and its rows' settlement wake follows. Past 60 min the run fails `stage_error` |
| `prepareStageTurn` or an iteration dies, or a worker dies mid-stream or mid-tool | As the turn's | [turn-workflow.md → Failure modes](turn-workflow.md#failure-modes): the stored rows replay; the iteration in flight re-bills |
| A pausing kind out of attempts | Turn `paused`, run `running` | The lane held; the timer, `cogmo turn resume` or `/repair` resumes it; the ceiling fails the turn and the run |
| `persistTurn` commits, result lost | Turn `completed`, checkpoint `replied`/`degraded`/`truncated` | Complete's replay returns the reply; the ending goes on from the checkpoint |
| Between the turn's settlement and `advanceRun`, the job terminated | Checkpoint past `turn`, deliveries maybe `owed` | The reconciler delivers the reply; the lane report finds the turn terminal and the run at the cursor, and fails it `stage_error`. Residual: a stage whose turn completed fails at its advance; `cogmo pipeline resume` before the report would resume after the checkpoint instead |
| `extractStageArtifact` commits, result lost | Checkpoint `extracted` | The replay returns `extracted`; nothing re-bills |
| `advanceRun` commits, result lost | Cursor moved, next `pipeline/stage.due` owed | The replay returns `stale` at its target, read as `advanced`; the relay delivers the event |
| Between `advanceRun` and the next `pipeline/stage.due` | The owed row | Recorded in the advance's transaction, so the relay or its retry delivers it; no strand |
| A gate resolving while a stage of the run runs | — | Unreachable: a gate resolves from `waiting_gate`, which the stage's park ends the job on, and the resolver's advance records the next stage owed, queued on the lane behind any running job. A tap and the timeout race as [pipelines.md](pipelines.md#run-lifecycle-confirmed) has it |
| The run made terminal mid-stage | Run terminal, turn running | The turn completes or fails; Complete and Fail leave the run; the stage ends `stale` |
| An abandon mid-stage | Turn `failed` (`operator`), run `failed` (`stage_error`) | One transaction; the run's notice |
| Two stage jobs for one cursor (a duplicate after retention, a resume beside a live job) | One turn | The lane runs them one at a time; the second finds the cursor moved, the checkpoint past `turn`, or its own key, or waits on `held` |
| A deploy mid-stage | Turn as the turn's | Activities retry on the new worker; the workflow replays on the new code, behind `patched()` within the released major ([temporal.md → Versioning](../.agents/rules/temporal.md#versioning)) |
| The stage job terminated with its turn held | Turn held, owner closed | The lane report, else the reconciler: Fail fails the run. Residual: the reconciler's `abandoned` sends no notice |
| The lane report out of attempts, the job lost before `openStageTurn` | Run `running`, no job | Residual: `cogmo pipeline resume` |
| `failStageRun` or the exit's Fail during a database outage | The lane held | Retried without limit; nothing else on the lane could progress |
| A chat message during a stage | Rows deferred to the stage turn | The stage turn's exit owes their settlement wake |
| The origin turn never settles its deliveries | Origin `owed` | The wait proceeds at 30 s |
| `gate.pending` relayed, its waiter never started | `waiting_gate`, no timeout | Residual: the user's tap, or `cogmo pipeline resume` |
| The cutover | Runs `running` or `waiting_gate` | [Cutover](#cutover); a stage in flight at the stop runs again |

## `cogmo pipeline resume <run-id>`

`cli/pipeline.ts` re-drives a stranded run under an identity no closed workflow holds. A `running` run gets `pipeline/stage.due` at its cursor with the resume id; its stage resumes after a checkpoint, or reports `turn_held` while its turn is held, which the reconciler settles. A `waiting_gate` run gets a replacement waiter through `dispatcher.startRun` under the one id `pipeline-gate-waiter:<gateKey>:resume`, only when the canonical waiter is closed or unknown, and with Temporal's id policies that take a closed id and refuse a running one ([Workflow Id Reuse Policy](https://docs.temporal.io/workflow-execution/workflowid-runid#workflow-id-reuse-policy)), so two resumes never run two waiters; `pipeline/gate.settled` cancels both ids. It checks `isPipelineGateParked` and doesn't post the keyboard again; the re-armed waiter restarts the timeout and reminders. A copy that meets a moved cursor or an unparked gate does nothing.

## Versioning

No release has shipped these workflows, so a change to one's commands re-records its history ([turn-workflow.md → Build order](turn-workflow.md#build-order)).

| Workflow | Change | History |
|-|-|-|
| `turnWorkflow` | The body moves into shared code; no command changes | Every turn history replays unchanged, which pins it |
| `pipelineGateWaiterWorkflow` | The index-form key and the event without names | Re-recorded |
| `pipelineGateResolverWorkflow` | The next stage owed in the resolve's transaction, no `emit` of it; notices by kind | Re-recorded |
| `pipelineStageWorkflow` | New | `pipeline-stage-agentic` (tools, then advance), `pipeline-stage-gate`, `pipeline-stage-checkpointed`, `pipeline-stage-paused`, `pipeline-stage-failed` |
| `reportStageFailureWorkflow` | New | `report-stage-failure` |

## Tests

| Test | Tier | Red against |
|-|-|-|
| Every checkpoint transition and `chk_pipeline_runs_checkpoint`, illegal ones through raw SQL; `stage_index` backfill over a `running`, a `waiting_gate`, a terminal and an `unknown_stage` run | Unit, PGlite | The current schema |
| The claim migration over a run parked at index 1 holding a slug-form claim of a gate named `1` at index 0, and the same run `running` at index 1 that later parks | Unit, PGlite | — |
| `openStageTurn`: each arm and its replay, `held`, the keyed inbound under a conflict | Unit, PGlite | — |
| Complete and Fail of a pipeline turn: own row untouched, no cooldown, deferred rows' settlement wake, the checkpoint, the run failed; a run found elsewhere left; Fail's replay reading `stageRun` back | Unit, PGlite | Today's arms: the own row moved, the cooldown armed |
| `prepareStageTurn`: the narrowed frozen tools, `prompt: { kind: "own" }`, no epoch row, the user row once per turn, the fences; `rebuildTurnView` reproduces its bytes | Unit, PGlite | — |
| `failStageRun` total over every run state; `extractStageArtifact` invalid writes no text into its result | Unit | — |
| The boot guard refuses a `running` and a `waiting_gate` run with an absent stage, writing nothing | Unit | — |
| `pipe:` and `pipe2:` taps: an old button resolves the re-armed gate, one for an earlier gate is refused (a numeric stage name included), a token equal to both forms resolves | Unit | — |
| A stage beside a chat turn on one lane: `chatStart > draftEnd` in `pipeline-run.integration.test.ts`, and a message during a stage deferred to it and answered by its settlement wake | Integration | The suspended assertion |
| A stage with tools: a retry after a committed iteration and a settled tool row re-runs neither; termination after the checkpoint resumes after it under `cogmo pipeline resume`; termination after the advance still runs the next stage | Integration | — |
| A paused stage turn resumed by the timer and by `/repair`; one at the ceiling fails the run; an abandon fails the run with its notice | Integration, short periods | Today: a provider outage fails the run |
| A degraded, truncated and invalid stage fail the run after the transcript and delivery; an `owed` stage delivery after termination is delivered by the reconciler | Integration | Today: the reconciler reads no stage reply |
| The origin wait ends at the origin's delivery; a NULL origin doesn't wait | Integration | — |
| `cogmo pipeline resume`: a closed stage id, a waiter-less gate, no second waiter beside a canonical or resumed one, a copy as a no-op | Integration | — |
| No name, slug or content in `fetchHistory()` of a stage, a gate's waiter and its resolver | Integration | Today's gate events |
| Replay histories ([Versioning](#versioning)) | Unit, `replay.test.ts` | — |

## Build order

Each PR lands on `next-major` with its tests, typechecks alone and leaves no dead export.

1. **Pipeline ids.** `stage_index` and `origin_turn_id`, with the backfill and the boot guard; the stage, gate-pending and gate-resolved contracts in the index form, all producers and consumers together; `notifyPipelineGate` by kind; the tap edge's two forms and the claim migration; `cogmo pipeline resume`; the waiter's and the resolver's histories re-recorded. The Inngest stage runner reads the new event and waits on `response/ready` for the conversation of `origin_turn_id`.
2. **The turn's body and the pipeline source.** The turn body moved into shared workflow code with the preparation and ending passed in; `turn_batch_source += 'pipeline'` with its arms (routing, Complete's and Fail's own rows, cooldown, notice, `toolCall`'s `Service`); `pins.prompt`; the cache site by source. The turn's histories replay unchanged. Parallel with 1: it touches no pipeline file.
3. **The stage's use cases.** `stage_checkpoint` and its CHECK; `openStageTurn`, `prepareStageTurn`, Complete's and Fail's run writes, `extractStageArtifact`, `advanceRun`, `failStageRun`, `parkStageAtGate`, `notifyStageRun`, `reportStageFailure`, `@public` for 4. Unit tests. After 1 and 2.
4. **The stage move.** `pipelineStageWorkflow` on `conversationTurnLane`, `report-stage-failure`, the owed `pipeline/stage.due` with start, advance and the resolver's advance and the owed `pipeline/gate.pending` with the park; the stage re-arm; replay histories; the integration tests above, `chatStart > draftEnd` restored. Deleted: the Inngest `pipeline-stage-runner`, `run-agentic-stage.ts`, its `already_terminal` arm, `ToolSpec.durable` with inngest.md's durability policy, and slice 6's concurrency exception in orchestration-temporal.md. After 3.

What the series leaves: the Inngest functions left are the channels' (`boot/runtime.ts:285`).

## Open questions

1. **Where the stage turn's rows live.** The owner chose (a2) in the chat turn's design review: iteration outcomes and tool results stored as `turn_iterations` stores them, "through a fourth table or a nullable owner on the turn tables", over (b), a `turns` row with `batch_source = 'pipeline'`, set aside because it "touches admission, routing and the Observer". Both give the same retry windows.
   - (a) A `turns` row, as designed here. Against the built code admission is untouched (a pipeline inbound is `exempt` and never claimed), routing already routes a non-`user` turn as under `queue`, and the Observer reads a stage turn's rows as it reads them today. What it touches is Complete's and Fail's arms, `turnRouting`, `pins.prompt` and the cache site. Pro: every turn activity, the pauses, abandon, the reconciler, retention, liveness and delivery, unchanged; a message sent during a stage defers to it. Con: `turns` holds a second kind of turn, and every exhaustive match over `turn_batch_source` gains an arm.
   - (b) (a2) with a stage-owned set of rows: a unit table for the stage turn, carrying its status and generation (schema beyond the approved set), and either copies of the four leased activities and their store transitions or an owner union through every guard. Pro: `turns` stays chat-only. Con: roughly the turn's store and activity layers again, or a polymorphic guard in each; its own reconciler, retention and delivery scans; a paused or abandoned stage built anew.
   - *Recommend (a).* **Irreversible** once the major ships: the enum value and the stage rows in `turns` are in a released migration. It revisits an owner decision, so it waits for the owner.
2. **Does a stage turn pause?** (a) Yes, as a chat turn: a provider outage holds the run's conversation up to the 24 h ceiling and the stage resumes with its progress. (b) No: a pausing kind fails the run, as today, and the user restarts it. *Recommend (a)*: it resolves the run pause state without a run status. Reversible.
3. **A degraded stage's apology.** (a) `degradedReply` as in a chat turn: the take-back, then a billed apology, then the run's failure notice. (b) No apology, which needs a `persistTurn` arm with no reply row for a turn that kept nothing, against `chk_turns_reply`. *Recommend (a)*. Reversible.
4. **A stage turn the reconciler abandons.** (a) Fail fails the run, as every pipeline Fail does. (b) The abandon re-drives the stage with an owed `pipeline/stage.due` keyed on the abandoned turn, so a terminated job resumes. *Recommend (a)*: a turn is abandoned only after an operator's termination or a lost report. Reversible.
5. **The prompt inbound's key.** (a) Keep `pipeline:<runId>:<stageId>:<iteration>`, a Postgres key that never reaches history, so the cutover's re-run finds the prompt row the last release wrote. (b) The index form, so a later stage rename can't matter; the cutover re-run writes a second inbound. *Recommend (a)*. **Irreversible** in practice: released rows hold the form, and a change needs a lookup over both.
