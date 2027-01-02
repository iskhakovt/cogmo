# User-Defined Pipelines

The user defines multi-stage agentic pipelines **in free text**; Cogmo compiles the text into a typed, reviewable pipeline definition and executes runs durably with human gates, long waits, and bounded loops.

> "On Linear issue → gather context with back-and-forth on Telegram → draft a plan → discuss the plan → implement → open PR → wait for review comments → address them → repeat until merged."

That is where the design is heading; no Linear integration is planned. Built today: compiling, previewing and activating a definition, and running it from chat through `agentic` and `gate` stages. Not built: loops, `wait` stages, cron and event triggers, admission, budgets, and coding delegation as a stage.

Coding delegation ([coding-delegation.md](coding-delegation.md)) is one hardcoded pipeline: a chat command, then plan → approval gate → execute → verify → PR. This page generalizes that shape so the user can author variants without a code change. A specific trigger source (GitHub webhooks, Linear) is its own follow-up.

## Research Base `[research]`

A survey of June 2026 (GitHub Agentic Workflows, Devin, Copilot, n8n, Temporal and others). What the design rests on:

| Finding | Source |
|-|-|
| Compile the envelope, interpret the prose: triggers, permissions and guardrails are frozen in a compiled artifact, the text is read at run time | [gh-aw](https://github.github.com/gh-aw/), [12-factor agents](https://github.com/humanlayer/12-factor-agents) |
| A model never emits the pipeline's JSON unchecked; it goes through a validated boundary that rejects what it invents | n8n's workflow builder |
| The outer loop is code. The model may choose among declared transitions and never owns the loop | [Building Effective Agents](https://www.anthropic.com/engineering/building-effective-agents), Temporal |
| Text preview with conversational changes beats a visual builder; several of those were shut down | OpenAI, LangGraph, Copilot Workspace |
| The PR is the durable checkpoint of a review loop, with the agent's context kept | Devin, Copilot |
| One agent per thread with the full context, not parallel agents summarizing to each other | [Cognition](https://cognition.ai/blog/dont-build-multi-agents) |
| Every human wait is bounded, with a default action | Temporal's human-in-the-loop tutorial, which rejects after 5 days |
| A long-lived function pins its open runs to old code | Temporal, [Restate](https://www.restate.dev/blog/solving-durable-executions-immutability-problem) |

## Core Decision: Compile the Envelope, Interpret the Prose `[confirmed]`, except where marked

The user's free text is compiled **once, at definition time**, by an LLM with a typed contract (Zod in/out, retry + feedback injection — the existing pattern from [architecture-rules](../.agents/rules/architecture-rules.md)) into a `PipelineDefinition`. Two layers with different determinism:

- **Envelope (compiled, frozen per version):** trigger, stage sequence, gate placement, loop bounds, per-stage tool allowlists; budgets are `[proposed]`. Deterministic, reviewable, enforced by code.
- **Stage instructions (prose, interpreted per run):** each stage's `instructions` field carries the user's own words, handed to the agent loop at execution time. This preserves gh-aw's "productive ambiguity" — the user writes *what*, the agent decides *how*, the envelope decides *whether/when/with-what*.

```typescript
// Zod in src/agent/pipeline/types.ts. Caps: 20 stages, 10 reminders, 50 loop iterations;
// in pipelines-service.ts, 8,000 characters of source and 500 stored versions a user, inactive ones included (concurrent inserts can pass it).
// `event`, `wait` and `loop` parse but don't run yet.
interface PipelineDefinition {
  name: string;                       // user-facing handle
  trigger: Trigger;
  stages: Stage[];                    // execution order; ids are stable + unique
}

type Trigger =
  | { kind: "event"; source: string; filter?: string }   // source = inbound event name, e.g. "github/pr.review_submitted"
  | { kind: "cron"; schedule: string; timezone: string } // [proposed] fired by the scheduled_tasks ticker
  | { kind: "command"; phrase: string };                 // chat-invoked, e.g. "run the release pipeline"

interface Stage {
  id: string;                         // stable slug — run state and resume keys hang off it
  kind: "agentic" | "gate" | "wait";
  instructions?: string;              // the user's prose, interpreted at run time. Required for agentic and gate.
  tools?: string[];                   // allowlist (envelope, not prose): names, or globs over Cogmo's own tools; absent = the reading tools (Safety)
  output?: StageOutput;               // typed handoff to later stages
  gate?: {                            // kind: "gate" — human checkpoint, in a chat or the web UI
    timeout: string;                  // ms-style duration, ^\d+(\.\d+)?(m|h|d|w)$: easier to read in a preview than ISO 8601. No months or years: "M" is ambiguous, and one waiter's sleep is capped at 366 days (below).
    onTimeout: TimeoutAction;
  };
  wait?: {                            // kind: "wait" — external event, e.g. PR review submitted
    event: string;
    filter?: string;                  // [proposed] CEL expression, evaluated with @marcbachmann/cel-js (zero-dep, actively maintained), against the event a parked wait receives
    timeout: string;                  // same duration grammar as gate.timeout
    onTimeout: TimeoutAction;
  };
  loop?: {                            // optional back-edge: "address comments, repeat"
    backTo: string;                   // earlier stage id
    until: string;                    // prose condition an LLM step evaluates ("all review threads resolved")
    maxIterations: number;            // hard code-owned cap; the LLM cannot extend it
  };
}

// Every timeout resolves to a terminating action — "remind" re-arms the deadline and notifies
// at most maxReminders times, then falls through to a terminal action.
// The 366-day ceiling bounds one waiter's total sleep: timeout × (maxReminders + 1). A resume or
// a rebuild starts a new waiter with the full budget, and a gate whose waiter is lost stays parked,
// so a run's age has no bound. Zero-duration timeouts are rejected.
type TimeoutAction =
  | { kind: "proceed" }
  | { kind: "abort" }
  | { kind: "remind"; maxReminders: number; finalAction: "proceed" | "abort" };

// Built-in artifact kinds are the shapes the orchestrator can act on deterministically
// (safe-outputs). "json" carries a compiler-emitted JSON Schema validated structurally at
// run time — user-shaped handoffs need no Cogmo code change.
type StageOutput =
  | { kind: "plan" }
  | { kind: "pr_metadata" }
  | { kind: "text" }
  | { kind: "json"; schema: JsonSchema };
```

Compiler hardening (n8n's lesson): the LLM never emits the definition as freeform JSON to be trusted — it goes through Zod structured output with retry + feedback, then a deterministic validation pass (stage ids unique, `loop.backTo` references an earlier stage, loop scopes neither nest nor cross — back-edge ranges are disjoint, `instructions` present on `agentic`/`gate` stages, every entry of a tool list covers a tool, trigger source exists, every gate/wait has a timeout with a terminating action). Validation failures feed back into the retry loop; persistent failure surfaces to the user as "I couldn't compile this — here's what's ambiguous."

## Definition Lifecycle `[confirmed]`

1. **Author.** User describes the pipeline in free text on any channel (or edits an existing definition's source text).
2. **Compile.** Typed LLM contract produces a candidate `PipelineDefinition`.
3. **Preview.** `renderPipelinePreview` writes the compiled pipeline as plain text: trigger, numbered stages with their instructions, tools, output and timeouts, loop bounds. A stage without a tool list shows the tools it gets, a JSON output its whole schema, and an invisible character its code point. The gist:
   > Trigger: you say "start the issue pipeline".
   > 1. Gather context — read the issue and the code around it.
   > 2. Draft a plan → **gate: your approval, 3d timeout, reminds ×3 then aborts**.
   > 3. Implement (coding delegation) → open PR. `[proposed]`
   > 4. Wait for review comments (14d timeout) → address them → back to 4, max 5 rounds. `[proposed]`: a `wait` stage doesn't compile yet.
4. **Activate.** Only the owner activates a version; the agent can only ask. `activate_pipeline`, in a user's turn, posts the preview with an Activate button to the conversation's chats, as a `post_question` channel action ([transport/adapters.md](transport/adapters.md) → Channel actions). The preview is the contract, with no hidden prompts: gh-aw found that the hard part was trust in what runs, not feasibility.
   - The button (`pipeact:`) carries the definition's id and a 16-hex token over that id, the pipeline's newest and active versions and the preview's text (`activation-request.ts`). The tap recomputes it in the transaction that activates (`activate-shown-version.ts`), and a tap that no longer matches is refused: another version has been defined or activated since, or this build reads the definition differently. A tap on the version that is active changes nothing. `[residual]` The token names a state, not a moment: a button works again whenever the same versions are newest and active as when it was posted. With v1 active and v2 newest, a tap that activated v2, delivered again after the owner went back to v1, activates v2 once more. A tap on another user's pipeline answers as one that isn't there.
   - A conversation none of whose channels performs the action gets no button, and the tool says so. `cogmo pipeline activate <name>` on the server prints the same preview with a code, and activates with `--code`.
   - `[residual]` A repeated `activate_pipeline` call posts the preview twice. Both buttons do the same.
5. **Version.** `pipeline_definitions` rows are immutable in every column except `active` and `tools_notice` (fits the prefer-immutable-rows rule — both are status transitions, like `coding_tasks.status`). Activation flips the old version off and the new one on in a single tx, deactivate-then-activate so the partial unique index holds throughout. The original free text is stored alongside the compiled JSON as the editable source. Editing recompiles into a new version; **in-flight runs keep the version they started with** (the only safe choice given week-long waits). New runs use the latest active version.

## Execution Model `[confirmed]`

**DB-backed run state + one short workflow per stage, chained by events** — not one long-lived durable function per run.

| Why not one big function with waits | |
|-|-|
| Mid-flight code/definition drift | A deploy replays every open workflow on the new code, so a run sleeping a week inside one workflow would need every change to its commands in between behind `patched()`. Stage boundaries as event seams keep the open histories short. |
| Unbounded review loops | Each loop iteration would grow a single workflow's history toward its limit; event-chained stages give every stage its own. |
| Observability & admin | `pipeline_runs.current_stage` is queryable without going through Temporal's API; no command or page shows runs yet (`todo.md`). |
| Fit | Matches the event-decoupling philosophy and the immutable-rows rule. |

Shape:

- `pipeline_runs` row is the source of truth: definition version FK, current stage, per-stage typed outputs, loop counters, status.
- A generic `pipeline-stage-runner` function is triggered by `pipeline/stage.due { runId, stageIndex, iteration, conversationId }`, `stageIndex` being the stage's position in the pinned definition, on the lane of the run's conversation. Its workflow loads the run by id, runs the stage as a turn, then finishes it in one activity, whose transaction persists the typed output with the transition and records the next stage's `pipeline/stage.due` owed ([stage-workflow.md](stage-workflow.md)). The last stage completes the run, and a notice follows.
- **Gates park in the DB.** A `gate` stage sets `status = 'waiting_gate'` and records `pipeline/gate.pending` owed in the same transaction, keyed on the gate key `<runId>:<stageIndex>:<iteration>` and the waiter's number, 0 at the park. The event carries ids, indexes and the timeout policy: no pipeline name, stage slug or notice text enters an event, an activity's arguments or a workflow id ([stage-workflow.md → Ids and events](stage-workflow.md#ids-and-events)). Three Temporal functions take it from there (`agent/pipeline/gate-functions.ts`, `transport/pipeline-gate-prompt.ts`).
  - `pipeline-gate-prompt` runs for waiter 0 alone. It reads the gate's names, instructions and deadline from the run's pinned definition while the run is parked there, and asks Approve or Cancel under the whole text as a `post_question` channel action on every active session of the run's conversation ([transport/adapters.md](transport/adapters.md) → Channel actions), tried once. Its buttons (`pipe3:`) carry the run id and an 8-hex token of the gate key, so a leftover button from an earlier gate is refused. An older button, `pipe2:` or `pipe:` with its token over the stage's slug, still settles the same gate; where its message had cut the text, its Approve asks again in full instead.
  - `pipeline-gate-waiter` is one-shot, run id `pipeline-gate-waiter:<gateKey>:w<waiter>`. It sleeps once before each reminder and once more, then emits `pipeline/gate.resolved` keyed `<pending id>:pipeline-gate-waiter:emit-timeout-resolution`. Before each reminder and before the emit it reads whether the run is still parked on its gate at its waiter number, and ends as `left_gate` when it isn't; `gate.settled` cancelling it is the fast path. A check that fails after its attempts skips that reminder and lets the timeout through, which the resolver applies only from the run's current waiter. It is the one gate function in flight for days, so across deploys.
  - `pipeline-gate-resolver` runs on the run's lane, one resolution at a time per run. A tap emits the same event as the timeout, keyed on the gate and the decision (`buildPipelineGateTapEvent`), so a tap and a timeout, or the two buttons, are different events. One activity applies it: the locked flip out of `waiting_gate` records `gate_resolution`, the gate key and the resolver's workflow id. One resolution wins and the others read `stale`, as does a timeout from a waiter another has replaced. A stale outcome whose claim is its own is a post-commit retry, which re-sends the notice while the run hasn't moved; otherwise it stays silent, except that a losing tap whose decision did not stand is told. The claim records `pipeline/gate.settled` for the waiter it found, and an advance the next stage's `pipeline/stage.due`, both owed in the same transaction ([owed-events.md](owed-events.md)). If the resolve activity fails after its three attempts, `inspectFailedResolution` (two attempts) checks the park and fails a timed-out run in one transaction. Still parked: a tap is told the checkpoint resolves on its timeout, and a timeout fails the run. Moved on, or parked at another waiter: it sends the notice the stale path would (`gate-resolver.ts`).
  - `cogmo pipeline resume <run-id>` moves a parked run to its next waiter, owing that waiter's `pipeline/gate.pending` in the same transaction. The new waiter runs the gate's full timeout and reminders, and no second keyboard is posted. A run that has moved to another gate or waiter since the command read it is reported and left alone. A `running` run gets its stage's `pipeline/stage.due` again under the resume's id, unless a turn holds the stage, which is refused as `turn_held`; any other run is refused as `not_resumable` ([stage-workflow.md](stage-workflow.md#cogmo-pipeline-resume-run-id)).
- Every gate declares a **timeout and a default action**, slept out by `pipeline-gate-waiter`. `[residual]` A gate whose waiter ended without a resolution stays parked until a resume, a tap or a rebuild. A [Temporal rebuild](temporal-rebuild.md#the-steps) moves every parked run to its next waiter, with the gate's full timeout and reminders and no new keyboard.
- **Waits and admission `[proposed]`.** Multi-day `wait` stages park in the DB with a `wait_key` correlation column, resumed when the matching inbound event arrives. Their `wait_deadline` fires via the existing 1-minute ticker (same `FOR UPDATE SKIP LOCKED` scan as `scheduled_tasks`). One run at a time per definition by default (`max_concurrent_runs = 1`), in the admission-control spirit of [coding-delegation.md](coding-delegation.md) → Admission & Rate Limiting.

### Stage kinds

| Kind | Executes as | Notes |
|-|-|-|
| `agentic` | Agent-loop turn with the stage's `instructions`, tool allowlist, and prior-stage outputs in context. `[proposed]` Coding delegation as a stage | A declared `json` output comes from a tools-free prompted call validated with Ajv |
| `gate` | A message with an inline keyboard (Approve / Cancel) on the run's conversation, on each channel whose adapter performs `post_question` (Telegram), and on that conversation's page in the web UI ([web-ui.md](web-ui.md#what-waits-for-an-answer)) | A tap emits `pipeline/gate.resolved`; the resolver then owes `pipeline/stage.due`. Revise — re-running the prior stage with the user's feedback — is itself a back-edge, so it arrives with loop execution |
| `wait` `[proposed]` | DB-parked wait on an external event | e.g. `github/pr.review_submitted` filtered to the run's PR |

### Starting a run and running a stage `[confirmed]`

- **Start.** `start_pipeline(name)` pins the active definition version and refuses, with the list, any envelope using features the engine can't run yet (a cron trigger, loops, `plan` / `pr_metadata` artifacts), so such a definition can compile, preview and activate before it is runnable. `event` triggers and `wait` stages are refused here too, though none gets this far: with no known event source, validation refuses them at compile. A pipeline with gates also needs a reachable channel whose adapter shows gates (`AdapterModule.questions`; Telegram and the web UI). It creates the run's own conversation, moves the user's reachable chats onto it (the same rotation a scheduled fire performs, which leaves a group chat where it is, and a Web UI tab too unless nothing else reaches the user), opens the run on its first stage, and records its `pipeline/stage.due` owed in the same transaction. The run records the turn that started it (`origin_turn_id`), and the first stage waits (15 polls, 2 s apart) for that turn to end with no delivery of its reply still owed (a failed one doesn't hold it) before streaming into the same chat. The reply that acknowledges the start goes to the chat or tab that asked, [following it](transport/sessions.md#replies-follow-a-move-confirmed) where the start moved it. A chat that asked in the starting turn and that its user has since left (`/new`, `/resume`, `/end`, an idle reset) is not taken back: the run moves the user's other chats. When none that someone reads is left, or a pipeline has gates and only a left chat still on the profile could show them, nothing starts (`chat_left`) and the tool's answer says so. A tab that asked never counts as left, since its session closes whenever its stream drops. The tool is keyed: the run row carries the call's idempotency key, and a retry looks the run up before anything else, since the active version may have changed, and returns it with nothing more to send.
- **Agentic stage.** The stage is a turn driven by the chat turn's body, under stage policy ([stage-workflow.md](stage-workflow.md#decision-the-stage-turn-is-a-turn)). The stage's prose and earlier artifacts become the user message. It is persisted as a `source='pipeline'` inbound keyed `pipeline:<runId>:<stageId>:<iteration>`, whose id is the messages' cursor. The stage allowlist narrows the profile's composed tools. `[proposed]` Stage turns move to the conversation's full tool definitions and system prompt, with the allowlist stated in the stage prompt and enforced at dispatch, so chat and stage turns share one cached prefix — see [prompt-caching.md](prompt-caching.md) → One Prefix per Conversation. Output streams by broadcast to every session on the run conversation.
- **Cursor isolation.** `source='pipeline'` inbounds are `exempt` from turn batching (CHECK), so admission never claims one ([turn-batching.md](turn-batching.md#schema)), and `getLastAssistantMessage` skips assistant rows cursored on one. Chat input sent around a stage is neither dropped as already answered nor batched with the stage prompt.
- **JSON artifacts.** A `json` output schema must be a top-level `"type": "object"`, checked at definition and at run time. The artifact comes from a tools-free call with the schema in the prompt: it is user-written JSON Schema in any draft ajv takes, which each provider's structured output takes only in part, and ajv is the authority on the result. Ajv validates it through the compile path the definition check uses (drafts 07, 2019-09 and 2020-12; draft-06 against its meta-schema on the draft-07 class; see `output-schema.ts`; `format` is advisory). A failing result gets one retry with the errors fed back.
- **Handoffs.** Earlier artifacts follow the stage's instructions and output contract. They sit in blocks marked as data, with any handoff tag in their content neutralised (text escaped, JSON as `\u003c`). The prompt closes by restating the contract. This mitigates injected text; the stage allowlist is the boundary.
- **Failure.** A degraded loop, a reply cut off at the output cap, or a result that still fails its JSON Schema fails the run with the reason. A degraded turn takes back the output its dropped iteration streamed and apologises, as a chat turn does; a cut-off reply stays in the transcript and is delivered, but no artifact is extracted from it.
- **Turn serialization.** Stage and chat turns on one conversation run one at a time, in arrival order, on the `conversation-turn` lane (`pipeline/stage.due` carries the run's `conversationId`). A chat message that arrives during a stage is deferred to the stage's turn and answered once it ends ([turn-batching.md](turn-batching.md)).

### Run lifecycle `[confirmed]`

The unit is the run, `pipeline_runs.id`; its cursor is `(status, stage_index, iteration)`, `current_stage` being the slug at `stage_index`. Where the run is within its stage is `stage_phase` and `stage_checkpoint` ([stage-workflow.md → Storage](stage-workflow.md#storage)): `gate` while parked, `none` otherwise; `turn` and `ended` while an agentic stage runs ([stage-workflow.md → States](stage-workflow.md#states)). A transition locks the row (`SELECT … FOR UPDATE`), checks its guard, and writes by id in the same transaction, rather than one conditional UPDATE: under the row lock and REPEATABLE READ the two are equivalent — a concurrent writer waits, then either raises `40001`, which the transactor retries, or finds the guard false — and the read supplies the cursor the guard reports. A terminal status is final whatever a caller asks.

```
start_pipeline ──► running ──advance──► running ─ … ──complete──► completed
                     │ ▲                                             ▲
                park │ │ claim: approved / timeout_proceed ──────────┘ advance, or complete at the last stage
                     ▼ │
                 waiting_gate ──claim: cancelled / timeout_abort──► cancelled
                     │
                     └─ timeout resolution fails for good ─────────► failed
                 running ──stage fails for good / unrunnable stage──► failed
```

| Transition | From → To | Guard | Writes |
|-|-|-|-|
| Start (`insertOrRecoverRun`) | — → `running` | keyed insert on `idempotency_key`: `new`, or the existing row as `recovered` | first stage, `stage_index = 0`, `iteration = 0`, `stage_outputs = {}`, `origin_turn_id` |
| Stage advance (`advanceStage`) | `running` → `running` | `status = running`, `stage_index = from`, after a gate's claim | `current_stage`, `stage_index`; a gate has no artifact |
| Complete (`completeRun`) | `running` → `completed` | as advance | the cursor stays on the final stage |
| Park at gate (`parkAtGate`) | `running` → `waiting_gate` | `running` in phase `none` at the delivery's `(stage_index, iteration)` | `status`, phase `gate` with waiter 0 |
| Next waiter (`nextGateWaiter`): `cogmo pipeline resume`, or a handover's re-arm | `waiting_gate` → `waiting_gate` | `waiting_gate` at the `(stage_index, iteration)` and waiter the caller read before the transaction; another gate reads `gate_moved`, another waiter `superseded` | waiter + 1; the owed `pipeline/gate.pending` for it |
| Gate claimed (`claimGate`) | `waiting_gate` → `running` | `waiting_gate` at the gate key; a timeout only from the run's waiter | one UPDATE: `running`, `gate_resolution = { gateKey, resolverRunId }`, phase `none`; the owed `pipeline/gate.settled`; the same transaction then advances, completes or cancels. A tap and a timeout are both this transition, differing in the decision |
| Cancel (`cancelRunIfActive`) | any non-terminal → `cancelled` | not terminal; the caller has read the run in the same transaction | `failure_reason ∈ {cancelled_by_user, gate_timeout}`, `failure_detail` null; the cursor stays. Called only from a gate claim — a run mid-stage has no cancel surface (todo.md) |
| Open the stage's turn (`openStageTurn`) | `running` in phase `none` → phase `turn` | at the cursor, on an agentic stage, the conversation's turn slot free | the prompt's inbound, the turn, and the checkpoint naming it |
| End with the stage's turn (`endStageTurn`) | `running` in phase `turn` → phase `ended`, or `failed` | the checkpoint names the completed turn; in the turn's Complete, after its own writes | phase `ended` on a reply; else `turn_degraded` with the degrade reason or `turn_truncated`, and the phase stays `turn` |
| Restart the stage (`restartStage`), in a handover's re-arm ([stage-workflow.md → States](stage-workflow.md#states)) | `running` in phase `turn` → phase `none` | the handover's row still `rearming`; the checkpoint names a held turn | the turn `failed` `abandoned`, with Fail's writes on its rows and the settlement wake it owes; phase `none` with no checkpoint; the owed `pipeline/stage.due` under the handover's id. The cursor and `stage_outputs` stay |
| Finish a stage (`finishStage`) | `running` in phase `ended` → the next stage in `none`, `completed`, or `failed` | at the cursor, the checkpoint naming the turn whose reply it converted | the stage's artifact, when it declares one, into `stage_outputs[<slug>]`; the checkpoint cleared on an advance; the cursor as above. Or `artifact_invalid` and the validator's errors |
| Fail outside the turn (`failStageRun`) | `running` in phase `none` or `ended` → `failed` | at the cursor; a held turn's run is its Fail's to end, and a `spent` job, whose own turn is terminal and isn't the checkpoint's, leaves the run ([stage-workflow.md → Run ownership](stage-workflow.md#run-ownership)) | `failure_reason`, a closed kind as detail; the cursor and the phase stay |
| Fail with the stage's turn (`failStageTurn`) | `running` in phase `turn` → `failed` | the checkpoint names the failed turn; in the turn's Fail, after its own writes, so both fail or neither does | `stage_error`, the turn's `failure_kind` as detail; the cursor and the phase stay |
| Fail from a gate check (`failRun`) | any non-terminal → `failed` | not terminal; `inspectFailedResolution` has read the park, at the failed timeout's waiter, in the same transaction | `gate_resolution_error`, with the resolution failure's type as detail when there is one; the gate's checkpoint stays |
| Loop iteration `[proposed]` | `running` → `running` | `iteration < maxIterations` | `current_stage = backTo`, `iteration + 1`; the advance guard then keys on `(stage, iteration)` |

`failure_reason` is set by the terminal flip and null in every other status; `failure_detail` is optional free text (the schema's column comment below lists what it carries). Two columns rather than one JSONB blob: the reason is a `pgEnum`, so it is queryable and the CHECK can pin it to its status, and the detail has one shape for every reason.

Every reason ends the run. A provider outage or an expired credential in a stage's preparation or a model iteration pauses its turn, the run staying `running`, except in the summary call, whose failure falls back to truncation ([stage-workflow.md → Pausing, abandon and cancel](stage-workflow.md#pausing-abandon-and-cancel)); once the pauses run out the run fails `stage_error`. Converting the reply into an artifact comes after the turn and never pauses: out of attempts, it fails the run `stage_error` too, and the user restarts with `start_pipeline`.

A repeated stage failure (`failStageRun`) reads `already_failed` for any failure at its cursor, whoever wrote it. A timeout's inspection recognises its own by reason, cursor and waiter. Neither goes by the detail's wording.

A stage's crash points are [stage-workflow.md → Failure modes](stage-workflow.md#failure-modes). The gates' and the run's own:

| Crash point | Row left | Outcome |
|-|-|-|
| Crash between the stage output write and the advance | — | they are one UPDATE |
| `resolvePipelineGate` commits, Temporal never records its result | moved as the resolution left it, `gate_resolution` this resolver's | the activity's retry reads `stale` with `appliedByThis` (the claim is the workflow id) and the workflow re-sends the notice; `gate.settled` and the next stage are owed with the claim |
| A tap and the timeout race for one gate | one claim, under the row lock | both queue on the run's lane; the second reads `stale`; a losing tap whose decision did not stand is told, a losing timeout stays silent; `gate.settled` cancels the waiter, or finds it finished |
| A resolution fails after its three attempts | as the inspection finds it | `inspectFailedPipelineGate`, with two attempts of its own, reads the park and acts in one transaction: still parked, a tap is told the checkpoint resolves on its timeout and the current waiter's timeout fails the run (`gate_resolution_error`, the failure's type as detail); parked at another waiter, nothing is written; moved on, the notice is re-sent. It runs in the same workflow, on the run's lane |
| `inspectFailedPipelineGate` commits its failure, Temporal never records its result | `failed` on the gate | the retry reads `failed` by reason, cursor and waiter and sends the notice |
| The run leaves its gate with no `gate.settled` reaching the waiter (a cancel that failed, a run moved by hand) | not `waiting_gate` on this gate | the waiter's check before each reminder and before the timeout reads it and ends as `left_gate`, so nothing is reminded or emitted; a check that fails for good sends no reminder and lets the timeout through, which the resolver reads as `stale`. Residual: a reminder for a closed gate, when it settles between the check and the notice |
| Two waiters of one gate alive, after a resume | `waiting_gate` at the newer waiter | the older one ends at its next check; a timeout it had already emitted reads `stale` |
| A tap repeated after its resolution failed | `waiting_gate` | the same gate and decision make the same event id, which the server refuses while it retains the first resolver's run; the timeout applies, as the failure notice says |
| The inspection of a timeout's failed resolution runs out of its attempts | `waiting_gate`, its waiter finished | nothing more runs. The run moves by `cogmo pipeline resume`, or by a tap on its keyboard, which a tap whose own resolution failed has already lost |
| A `stage.due` replay after `failed` / `cancelled` | the terminal row, cursor unchanged | `loadStageRun` reads `failed` for a run that failed at this cursor, and `stale` for a cancelled or moved one; a delivery loaded before the flip meets the `running` guard of the open or the finish |
| The user leaves the asking chat while `start_pipeline` runs | the user's session active | [sessions.md → Failure modes](transport/sessions.md#failure-modes) |
| Two `start_pipeline` attempts share a key | one row | the keyed insert returns it to the second; a conflict with a row committed after the loser's snapshot is a `40001` the transactor retries, rolling back the loser's conversation and session swaps, and the retry finds the run by key before creating anything |
| A deploy while a run is in flight | a waiter asleep, or a stage mid-turn | both workflows replay on the new build, whose changes sit behind `patched()` ([temporal.md → Versioning](../.agents/rules/temporal.md#versioning)). |

### Loops `[proposed]`

The back-edge is code-owned: the runner checks `iteration < maxIterations` and emits `pipeline/stage.due` for `backTo`. Loop scopes are flat — the validation pass rejects nested or crossing back-edges — so the single `iteration` counter on the run suffices; it resets to 0 when the run advances past the loop's back-edge stage (exits the scope). The `until` condition is evaluated by an LLM step (structured `{ done: boolean, reason: string }`), but the LLM cannot raise `maxIterations` — exhausting the cap surfaces to the user as a gate ("5 review rounds done, threads still open — continue?").

### Context handoff

Typed `output` artifacts flow forward in each later stage's prompt. Each run also owns a conversation that its stages append to and that keeps every transcript. A later stage reads it as a chat turn does, so a long one arrives summarized or cut, at worst without the summary: what must reach a later stage whole belongs in an artifact. Within a loop, `stage_outputs` keeps only the latest iteration's artifact per stage (latest-wins, intentional) — earlier iterations' reasoning survives in the run conversation, which is where decision history belongs. For review loops specifically `[proposed]`: same branch, same coding session resumed via `--resume <sid>` — the PR is the durable checkpoint.

## Safety `[proposed]`

- **Per-stage tool allowlists** `[confirmed]` compile into the envelope. `restrictToStage` (`stage-tools.ts`) filters the profile's composed `ToolRegistry` by the stage's list, so a stage can only narrow what the profile allows. What a list means is in one place, `stage-tool-list.ts`, which the compiler, the validation, the preview and the runner share:
  - **No list:** `get_current_time`, `memory_recall`, `memory_reflect`, `core_memory_read`, `read_file` and `list_files`, Cogmo's own tools that read its own stores. The web tools aren't among them, since a request can carry out what the stage has read.
  - **A name** covers that tool. **A glob** covers Cogmo's own tools only: a tool server's tool or a skill is in a stage only by its exact name, so one added later is in none unasked.
  - A stage turn's tools are frozen when it is prepared, each with whose it is, and a call binds only to a tool of that source, so none that takes the name later stands in. `[residual]` A stage turn already prepared at the upgrade to these rules finishes with the tools it was offered.
  - The compiler is told to list every tool a stage's work needs beyond the reading ones.
  - The pipeline tools (`define_pipeline` / `activate_pipeline` / `list_pipelines` / `start_pipeline`) are always removed, and a stage's `Service` carries no `pipelines` namespace. A run must not define, activate or start pipelines; that needs a user's turn.
- **Definitions stored under the earlier rules** `[confirmed]`. Where a stage without a list had every tool, or a glob covered tool servers and skills, the migration marks each version that is active or held by a run in flight `tools_notice = 'owed'`. At start, `tellNarrowedStages` marks a user's `sent`, posts them one `post_notice` in a private chat, naming the pipelines and stages, and marks them `owed` again when no chat takes it.
  - `[residual]` A crash between the mark and the post tells them nothing. With no chat in reach, each start logs a warning with the ids and tries again.
- **Turn authority** `[confirmed]`. A stage turn has `pipeline` authority, which dispatch enforces whatever the allowlist names; the allowlist only narrows it ([agents.md → Turn Authority](agents.md#turn-authority-confirmed)). Validation refuses an entry that covers no tool a stage may call. A glob can also match refused ones, and dispatch rejects those calls.
- **The coding stage's grant** `[proposed]`. A coding stage needs `delegate_coding`, through a third `ToolSpec.requires` value admitting a stage whose allowlist names the tool exactly (no glob), so the preview shows the grant the user confirms. The confirmation is recorded on the definition version: a version activated before the grant existed holds none, even if its allowlist names the tool. The grant puts the stage's allowlist, from the run's pinned definition version, into the `pipeline` `TurnAuthority`, since `authorize(authority, spec)` has no other input for it.
- **Writes as safe outputs:** `[proposed]` agentic stages never hold "open PR" / "push" capabilities — they produce artifacts; the orchestrator executes the side effects deterministically, exactly as coding delegation's CLI is told "do NOT open a PR." Today only tools that need a user's turn, such as `delegate_coding`, are refused: an MCP tool or a skill that pushes or opens a PR is callable from a stage whose allowlist names it. A sub-agent is callable too, but has no tools and returns only text.
- **Risk-rated tools** `[proposed]` (read-only, reversible, irreversible). Irreversible tools in a stage allowlist force an implicit gate before that stage unless the user explicitly waived it in the definition (and the preview says so).
- **Budgets** `[proposed]`: per-run token/wall-time caps and per-definition daily run quotas, enforced like coding delegation's admission checks. A runaway pipeline pauses with backoff, never silently retries forever.

## Triggers `[proposed]`

One generic surface; sources arrive independently:

| Kind | Mechanism | Status |
|-|-|-|
| `command` | `start_pipeline` agent tool — the model routes the user's request, by phrase or paraphrase, to it; `trigger.phrase` is prose the model matches, not a literal matcher | Built |
| `cron` | A `scheduled_tasks` row owned by the definition; the fire handler emits `pipeline/run.requested` instead of a synthetic turn | `[proposed]` |
| `event` | Inbound external events normalized onto the event bus as `<source>/<entity>.<action>` | `[proposed]`, one source at a time |

External event sources are deliberately out of scope here; parked findings for when they're wanted `[research]`:

- **GitHub PR review events** (the "wait for review" stage): webhook through a named Cloudflare Tunnel (production-grade, free, needs a domain) with signature check (`X-Hub-Signature-256`, constant-time compare), **plus** an ETag reconciliation poller — GitHub does not retry failed deliveries. Pure polling is also viable at personal scale: conditional requests returning 304 are rate-limit-free; 5k req/hr budget dwarfs a handful of open PRs at 60s cadence. Avoid the Events API (30s–6h latency). Relevant webhook events: `pull_request_review` (submitted), `pull_request_review_comment`, `issue_comment` (PR conversation), `pull_request` (`synchronize`, `closed` + `merged: true`). ([Webhooks](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks), [REST](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api).)
- **Linear**: personal API key + UI-created webhook (workspace admin) covers issue/comment triggers — no OAuth app needed. The Agents API (sessions, activities, @-mention UX) requires an `actor=app` OAuth installation; only worth it if Cogmo should appear as a delegable agent inside Linear. ([Webhooks](https://linear.app/developers/webhooks), [agents](https://linear.app/developers/agents).)

## Data Model `[confirmed]`

```sql
CREATE TYPE pipeline_run_status AS ENUM (
  'queued', 'running', 'waiting_gate', 'waiting_event', 'completed', 'failed', 'cancelled'
);
-- 'queued' (admission control) and 'waiting_event' (wait stages) are declared and unused.

CREATE TYPE pipeline_run_failure_reason AS ENUM (
  'stage_error', 'unknown_stage', 'unsupported_stage', 'turn_degraded', 'turn_truncated',
  'artifact_invalid', 'gate_resolution_error',   -- failed
  'cancelled_by_user', 'gate_timeout'            -- cancelled
);

CREATE TYPE pipeline_tools_notice AS ENUM ('owed', 'sent');

pipeline_definitions (
  id            UUID v7 PK,
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  version       INT NOT NULL,                   -- UNIQUE(user_id, name, version); all columns except active and tools_notice are immutable
  source_text   TEXT NOT NULL,                  -- the user's free text — the editable source
  compiled      JSONB NOT NULL,                 -- PipelineDefinitionSchema (jsonbZod)
  active        BOOLEAN NOT NULL,               -- partial unique index (user_id, name) WHERE active enforces one active version
  tools_notice  pipeline_tools_notice,          -- whether its user has been told that its stages have fewer tools (Safety); null = nothing to tell
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
)

pipeline_runs (
  id                 UUID v7 PK,
  definition_id      UUID NOT NULL REFERENCES pipeline_definitions(id),  -- pins the version
  conversation_id    UUID NOT NULL REFERENCES conversations(id),  -- the run's thread; gates and progress land here (ON DELETE no-action — conversations are not pruned)
  status             pipeline_run_status NOT NULL,
  current_stage      TEXT NOT NULL,             -- stage id from the pinned definition; user content, so never in an event or a log line
  stage_index        INT NOT NULL,              -- current_stage's position in the pinned definition, written with it; CHECK >= 0
  iteration          INT NOT NULL,              -- loop counter for current_stage's loop scope; 0 until loops land
  stage_outputs      JSONB NOT NULL,            -- StageOutputsSchema: stageId → typed artifact; latest loop iteration wins (see Context handoff)
  failure_reason     pipeline_run_failure_reason,  -- why the run ended (Run lifecycle); set with the flip to failed / cancelled, null otherwise
  failure_detail     TEXT,                      -- optional free text: an error class, a degrade reason, schema errors, or free text on a failed row from before 2.15.0; null on a cancelled run
  gate_resolution    JSONB,                     -- GateResolutionSchema: { gateKey, resolverRunId } of the resolution that claimed the latest gate; null until one does, kept while the run moves on
  idempotency_key    TEXT UNIQUE,               -- the start_pipeline tool call's key, so a retried call recovers its run; null when opened outside a retrying context
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
  origin_turn_id     UUID REFERENCES turns(id), -- the turn whose tool call started the run; null when none did
  stage_phase        stage_phase NOT NULL,      -- none | gate | turn | ended: where the run is within its stage (stage-workflow.md → Storage)
  stage_checkpoint   JSONB,                     -- StageCheckpointSchema: the phase's data with the cursor it belongs to; null exactly in none
  -- chk_pipeline_runs_stage_phase: phase, checkpoint, cursor and status agree
  -- chk_pipeline_runs_failure_reason_by_status: failed ⇒ a failed reason, cancelled ⇒ a cancelled reason, otherwise reason and detail null
  -- chk_pipeline_runs_parked_gate_unclaimed: a run at waiting_gate never holds the claim on the gate it is parked on
)
```

`[proposed]` Wait stages add `wait_key TEXT` (correlation key, with a partial index `WHERE status = 'waiting_event'` for event-resume lookups) and `wait_deadline TIMESTAMPTZ` (the ticker applies `onTimeout` once it passes). A gate's deadline lives in its waiter workflow's `sleep`, so gates need neither column.

No `user_id` on `pipeline_runs`, deliberately. The pinned definition carries `user_id`, and a read that needs the owner or the stages joins it; a check of the cursor or the waiter reads the run alone. The run lookups (by id, and by `idempotency_key` on a retried start) are not user-keyed, and the proposed wait-stage lookups and admission quotas aren't either. Denormalize only if a user-keyed hot path materializes.

Owned by the `agent/pipeline/` domain folder (pipelines are agent work items, like `coding_tasks`). Listed in [data-model.md](data-model.md) → Table Index.

## Relationship to Existing Concepts `[proposed]`

| Concept | Relationship |
|-|-|
| Coding delegation | First built-in pipeline. Near-term it stays as-is; an `agentic` stage can *invoke* it (goal in, PR metadata out). Re-expressing its orchestrators as a built-in `PipelineDefinition` is a later refactor, attempted only once user-defined pipelines prove the model. |
| `scheduled_tasks` | Cron triggers ride it `[proposed]`. `start_pipeline` routes sessions onto the run's conversation with the same rotation a scheduled fire performs. |
| Skills | Orthogonal: a skill is a capability inside a stage; a pipeline is the spine across stages. A stage's tool allowlist can include skills. |
| Steering rules | Apply per-profile as usual inside `agentic` stages; pipeline definitions are not steering rules (different lifecycle: versioned artifacts vs. accumulated guidance). |
| Evolution | Stage-1 corrections during pipeline runs graduate into steering rules normally. A later evolution stage could propose pipeline edits — gated like code changes, since a definition is executable configuration. |

## Implementation Plan `[proposed]`

What is left, in order (`progress.md`, Phase 8): loops, parked waits, cron triggers and admission control, with `@marcbachmann/cel-js` as the one new runtime dependency; then coding delegation as a stage, and the first external event source. The compile contract has an eval set, `compile-eval.integration.test.ts`.

## Open Questions

- Compiler model/prompt: how much pipeline-design knowledge (gate placement, loop bounds) does the compile contract encode vs. ask the user about during preview?
- Revise-at-gate semantics: does "Revise" at a gate re-run the prior stage with feedback (cheap) or allow editing the remaining pipeline mid-run (powerful, but mutates a pinned version)? A gate has Approve and Cancel only; the question reopens with back-edges.
- Where event-source normalization lives (`src/transport/` adapter vs. a new `src/events/` edge) once the first external webhook/poller source lands.
- Whether a stage should ever be able to ask the user something. An `agentic` stage is one turn, which is what makes termination structural — the turn ends, the stage ends. A stage that converses would end on an explicit tool call instead, and would need a turn budget to stay bounded. A gate placed *before* a stage covers much of the same ground (ask, approve, then run) without giving that up. It is in `todo.md`.
