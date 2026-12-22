# User-Defined Pipelines

The user defines multi-stage agentic pipelines **in free text**; Cogmo compiles the text into a typed, reviewable pipeline definition and executes runs durably with human gates, long waits, and bounded loops.

> "On Linear issue → gather context with back-and-forth on Telegram → draft a plan → discuss the plan → implement → open PR → wait for review comments → address them → repeat until merged."

Linear is illustrative — no Linear integration is planned. The design point is a generic trigger surface; concrete trigger sources arrive independently.

## Purpose `[proposed]`

Coding delegation ([coding-delegation.md](coding-delegation.md)) is one hardcoded pipeline: trigger = chat command, stages = plan → approval gate → execute → verify → PR. This doc generalizes that shape so the user can author their own variants — different gates, different stages, different triggers — without Cogmo code changes.

In scope: the pipeline definition model, NL→definition compilation, the execution/durability model, gates, loops, safety. Out of scope: any specific trigger integration (Linear, GitHub webhooks) — each is its own follow-up with this doc defining the slot it plugs into.

## Research Base `[research]`

Surveyed June 2026: GitHub Agentic Workflows (gh-aw, public preview), Claude Code skills/subagents/hooks/workflows, Devin playbooks, Factory.ai droids, OpenHands microagents, Copilot coding agent, n8n AI builder, Zapier Agents, Lindy/Gumloop, Inngest workflow-kit/AgentKit, LangGraph, Temporal, Restate, DBOS, 12-factor-agents, StateFlow/AlphaCodium. Key findings the design below rests on:

| Finding | Evidence |
|-|-|
| Nobody ships a first-class user-defined pipeline (declared stages + typed human checkpoints). Devin playbooks and Copilot custom agents come closest but stay prompt-level — ordered NL steps with no enforced gates. | Devin playbook docs; Copilot coding-agent docs |
| **Compile the envelope, interpret the prose.** gh-aw freezes triggers/permissions/tools/guardrails into a compiled artifact; the NL body is loaded at runtime. Same split as 12-factor-agents F8 ("own your control flow"). | gh-aw compilation-process docs; GitHub Next retrospective |
| **Never let the LLM emit raw pipeline JSON.** n8n's builder LLM can only call schema-validated mutation tools — "hallucinations fail at the tool boundary." | n8n AI Workflow Builder (third-party code analysis) |
| **Deterministic outer loop, LLM quarantined inside steps.** The LLM may choose among predeclared transitions but never owns the loop's lifecycle. Near-unanimous: Anthropic, OpenAI, Temporal, Inngest, Cognition, 12-factor-agents. | "Building Effective Agents"; Temporal "deterministic but not predetermined" |
| **Visual builders are losing.** OpenAI Agent Builder shutting down (Nov 2026), LangGraph Builder archived, Copilot Workspace sunset. Text preview + conversational refinement is the converged UX. | OpenAI deprecations page |
| **The draft PR is the durable checkpoint** for review loops — comments re-trigger an agent session on the same branch with retained context. Universal across Devin Autofix, Copilot, Factory. | Devin "closing the agent loop"; Copilot docs |
| **One linear agent per PR thread, full context.** Don't decompose into parallel sub-agents that summarize at each other — "actions carry implicit decisions." | Cognition "Don't Build Multi-Agents" |
| **Bound every human wait** with a timeout + default action (remind/proceed/abort). No vendor documents an unbounded wait. | Temporal HITL tutorial (5-day auto-reject); Inngest `timeout: '7d'` examples |
| Long-lived single durable functions pin in-flight runs to old code. Temporal shipped pinned worker versioning + upgrade-on-continue-as-new (Mar 2026) specifically for "AI agent workflows with extended waits." Inngest's versioning is fail-soft (step-ID memoization, warnings not errors) — safe for short runs, silent-drift hazard across week-long waits. | Temporal changelog; Inngest versioning docs; Restate immutability critique |
| Inngest self-hosted limits: 1000 steps/run default (raisable to 10k), 32 MB run state, 4 MB step output, ~1-year wait ceiling. Sleeping/waiting runs cost nothing. The 7-day free-tier wait cap is Cloud billing, not an engine constant. | Inngest usage-limits docs; `pkg/consts/consts.go` |
| gh-aw retrospective: the hard problem was "operational trust, not technical feasibility" — declarative, reviewable, versioned guardrails; no hidden prompts. | GitHub Next retrospective |

Full source list at the bottom.

## Core Decision: Compile the Envelope, Interpret the Prose `[proposed]`

The user's free text is compiled **once, at definition time**, by an LLM with a typed contract (Zod in/out, retry + feedback injection — the existing pattern from [architecture-rules](../.agents/rules/architecture-rules.md)) into a `PipelineDefinition`. Two layers with different determinism:

- **Envelope (compiled, frozen per version):** trigger, stage sequence, gate placement, loop bounds, per-stage tool allowlists, budgets. Deterministic, reviewable, enforced by code.
- **Stage instructions (prose, interpreted per run):** each stage's `instructions` field carries the user's own words, handed to the agent loop at execution time. This preserves gh-aw's "productive ambiguity" — the user writes *what*, the agent decides *how*, the envelope decides *whether/when/with-what*.

```typescript
// All schemas are Zod; the compiler LLM produces this via structured output.
interface PipelineDefinition {
  name: string;                       // user-facing handle
  trigger: Trigger;
  stages: Stage[];                    // execution order; ids are stable + unique
}

type Trigger =
  | { kind: "event"; source: string; filter?: string }   // source = inbound event name, e.g. "github/pr.review_submitted"
  | { kind: "cron"; schedule: string; timezone: string } // dispatched by the scheduled_tasks ticker
  | { kind: "command"; phrase: string };                 // chat-invoked, e.g. "run the release pipeline"

interface Stage {
  id: string;                         // stable slug — run state and resume keys hang off it
  kind: "agentic" | "gate" | "wait";
  instructions?: string;              // the user's prose, interpreted at run time. Required for agentic/gate (validation pass enforces); optional annotation on wait stages, which have nothing to interpret.
  tools?: string[];                   // allowlist globs resolved against the tool registry (envelope, not prose)
  output?: StageOutput;               // typed handoff to later stages
  gate?: {                            // kind: "gate" — human checkpoint on Telegram
    timeout: string;                  // ms-style duration, grammar ^\d+(\.\d+)?(m|h|d|w)$ — Zod-enforced. `parseDurationMs` turns it into whole milliseconds with a tiny unit-multiplier table (no `ms` dep); the gate waiter sleeps `${timeoutMs}ms`. No months/years: excludes the M-ambiguity and engine waits cap at ~1y anyway.
    onTimeout: TimeoutAction;
  };
  wait?: {                            // kind: "wait" — external event, e.g. PR review submitted
    event: string;
    filter?: string;                  // CEL expression, evaluated with @marcbachmann/cel-js (zero-dep, actively maintained) — the same dialect as Inngest `if` expressions, so short waits pass the filter through to waitForEvent's `if` verbatim and parked waits evaluate it locally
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
// at most maxReminders times, then falls through to a terminal action. No unbounded waits.
// The ~1-year park ceiling bounds the checkpoint's TOTAL effective park — timeout ×
// (maxReminders + 1), not per re-arm — so "no parked run older than a year" holds as a global
// invariant the ticker and cleanup can rely on. Zero-duration timeouts are rejected.
type TimeoutAction =
  | { kind: "proceed" }
  | { kind: "abort" }
  | { kind: "remind"; maxReminders: number; finalAction: "proceed" | "abort" };

// Built-in artifact kinds are the shapes the orchestrator can act on deterministically
// (safe-outputs). "json" carries a compiler-emitted JSON Schema validated structurally at
// run time — user-shaped handoffs need no Cogmo code change, keeping the Purpose promise.
type StageOutput =
  | { kind: "plan" }
  | { kind: "pr_metadata" }
  | { kind: "text" }
  | { kind: "json"; schema: JsonSchema };
```

Compiler hardening (n8n's lesson): the LLM never emits the definition as freeform JSON to be trusted — it goes through Zod structured output with retry + feedback, then a deterministic validation pass (stage ids unique, `loop.backTo` references an earlier stage, loop scopes neither nest nor cross — back-edge ranges are disjoint, `instructions` present on `agentic`/`gate` stages, tool globs resolve, trigger source exists, every gate/wait has a timeout with a terminating action). Validation failures feed back into the retry loop; persistent failure surfaces to the user as "I couldn't compile this — here's what's ambiguous."

## Definition Lifecycle `[proposed]`

1. **Author.** User describes the pipeline in free text on any channel (or edits an existing definition's source text).
2. **Compile.** Typed LLM contract produces a candidate `PipelineDefinition`.
3. **Preview.** Cogmo echoes the compiled pipeline as a readable stage list — trigger, numbered stages, gates bolded, loop bounds explicit:
   > Trigger: you say "start the issue pipeline".
   > 1. Gather context — read the issue and the code around it.
   > 2. Draft a plan → **gate: your approval, 3d timeout, reminds ×3 then aborts**.
   > 3. Implement (coding delegation) → open PR.
   > 4. Wait for review comments (14d timeout) → address them → back to 4, max 5 rounds.
4. **Confirm.** Explicit user approval activates the definition. The preview *is* the contract — no hidden prompts (gh-aw's trust lesson).
5. **Version.** `pipeline_definitions` rows are immutable in every column except `active` (fits the prefer-immutable-rows rule — `active` is a status transition, like `coding_tasks.status`). Activation flips the old version off and the new one on in a single tx, deactivate-then-activate so the partial unique index holds throughout. The original free text is stored alongside the compiled JSON as the editable source. Editing recompiles into a new version; **in-flight runs keep the version they started with** (Temporal's stance — the only safe choice given week-long waits). New runs use the latest active version.

## Execution Model `[confirmed]`

**DB-backed run state + one short Inngest function per stage transition, chained by events** — not one long-lived durable function per run.

| Why not one big function with waits | |
|-|-|
| Mid-flight code/definition drift | Inngest versioning is fail-soft: step-ID memoization, warnings not errors. A run sleeping a week inside one function while Cogmo redeploys risks silent drift. Stage boundaries as event seams make every deploy safe. |
| Unbounded review loops | Each loop iteration consumes steps from a single 1000-step budget; event-chained stages give every stage its own budget. |
| Observability & admin | `pipeline_runs.current_stage` is queryable for `/status` and the web UI without going through Inngest's API. |
| Fit | Matches the event-decoupling philosophy and the immutable-rows rule. |

Shape:

- `pipeline_runs` row is the source of truth: definition version FK, current stage, per-stage typed outputs, loop counters, status.
- A generic `pipeline-stage-runner` Inngest function is triggered by `pipeline/stage.due { runId, stageIndex, iteration, conversationId }`, `stageIndex` being the stage's position in the pinned definition. It loads the run + pinned definition, executes the stage, persists the typed output and transition in one tx inside a `step.run`, then emits the next `pipeline/stage.due` via a separate `sendEvent` step. The Temporal stage workflow makes the same transitions through its own use cases, which finish a stage in one activity ([stage-workflow.md → Activities](stage-workflow.md#activities)). On the last stage, `advance-run` calls `completeRun` and a `notify-completed` notice follows. Persist and emit are separate steps, as in coding delegation's `emit-cli-done`, so a retry after the commit replays only the emit, never the transition. If the transition step itself re-runs after its commit, it finds the run already at its target and re-sends the follow-up event (deduped on the run cursor) rather than stopping. The store reports the run's cursor from the same locked read that decided `stale`, so the step decides without a second read. Stage-internal work uses normal `step.run` durability.
- **Gates park in the DB.** A `gate` stage sets `status = 'waiting_gate'` and emits `pipeline/gate.pending`, keyed on the gate key `<runId>:<stageIndex>:<iteration>` and the waiter's number, 0 at the park. The event carries ids, indexes and the timeout policy: no pipeline name, stage slug or notice text enters an event, an activity's arguments or a workflow id ([stage-workflow.md → Ids and events](stage-workflow.md#ids-and-events)). Three Temporal functions take it from there (`agent/pipeline/gate-functions.ts`, `transport/pipeline-gate-prompt.ts`). The stage runner, on Inngest, and the gates meet through the publisher, which sends every event to both engines.
  - `pipeline-gate-prompt` runs for waiter 0 alone. It reads the gate's names and instructions from the run's pinned definition while the run is parked there, and posts the Approve / Cancel keyboard as a `post_pipeline_gate` channel action on every active session of the run's conversation ([transport/adapters.md](transport/adapters.md) → Channel actions), tried once. Its buttons (`pipe2:`) carry the run id and an 8-hex token of the gate key, so a leftover button from an earlier gate is refused. A `pipe:` button, posted before the move to Temporal, carries a token over the stage's slug in place of its index, and settles the same gate.
  - `pipeline-gate-waiter` is one-shot, run id `pipeline-gate-waiter:<gateKey>:w<waiter>`. It sleeps once before each reminder and once more, then emits `pipeline/gate.resolved` keyed `<pending id>:pipeline-gate-waiter:emit-timeout-resolution`. Before each reminder and before the emit it reads whether the run is still parked on its gate at its waiter number, and ends as `left_gate` when it isn't; `gate.settled` cancelling it is the fast path. A check that fails after its attempts skips that reminder and lets the timeout through, which the resolver applies only from the run's current waiter. It is the only gate function in flight across a deploy, like coding plan approval, which parks at `awaiting_approval` and resumes in a separate function.
  - `pipeline-gate-resolver` runs on the run's lane, one resolution at a time per run. A tap emits the same event as the timeout, keyed on the gate and the decision (`buildPipelineGateTapEvent`), so a tap and a timeout, or the two buttons, are different events. One activity applies it: the locked flip out of `waiting_gate` records `gate_resolution`, the gate key and the resolver's workflow id. One resolution wins and the others read `stale`, as does a timeout from a waiter another has replaced. A stale outcome whose claim is its own is a post-commit retry, which re-sends the next stage and notice while the run hasn't moved; otherwise it stays silent, except that a losing tap whose decision did not stand is told. The claim records `pipeline/gate.settled` for the waiter it found, owed in the same transaction ([owed-events.md](owed-events.md)). If the resolve activity fails after its three attempts, `inspectFailedResolution` (two attempts) checks the park and fails a timed-out run in one transaction. Still parked: a tap is told the checkpoint resolves on its timeout, and a timeout fails the run. Moved on, or parked at another waiter: it sends the follow-ups the stale path would (`gate-resolver.ts`).
  - `cogmo pipeline resume <run-id>` moves a parked run to its next waiter, owing that waiter's `pipeline/gate.pending` in the same transaction. The new waiter runs the gate's full timeout and reminders, and no second keyboard is posted. A run that has moved to another gate or waiter since the command read it is reported and left alone. Any other run is refused as `not_resumable`.
- Every gate is **bounded**: timeout + declared default action, slept out by `pipeline-gate-waiter`. The cutover to Temporal re-arms the waiter of every run parked before it with the gate's full timeout and reminders, as waiter 1, so the keyboard isn't posted again ([orchestration-temporal.md](orchestration-temporal.md) → Cutover).
- **Waits and admission `[proposed]`** (slice 3). Multi-day `wait` stages park in the DB with a `wait_key` correlation column, resumed when the matching inbound event arrives. Their `wait_deadline` fires via the existing 1-minute ticker (same `FOR UPDATE SKIP LOCKED` scan as `scheduled_tasks`). One run at a time per definition by default (`max_concurrent_runs = 1`), in the admission-control spirit of [coding-delegation.md](coding-delegation.md) → Admission & Rate Limiting.

### Stage kinds

| Kind | Executes as | Notes |
|-|-|-|
| `agentic` | Agent-loop turn with the stage's `instructions`, tool allowlist, and prior-stage outputs in context. Coding delegation as a stage is slice 4 `[proposed]` | A declared `json` output comes from a tools-free prompted call validated with Ajv |
| `gate` | A message with an inline keyboard (Approve / Cancel) on the run's conversation, on each channel whose adapter performs `post_pipeline_gate` (Telegram) | A tap emits `pipeline/gate.resolved`; the resolver then emits `pipeline/stage.due`. Revise — re-running the prior stage with the user's feedback — is itself a back-edge, so it arrives with loop execution |
| `wait` `[proposed]` | DB-parked wait on an external event | e.g. `github/pr.review_submitted` filtered to the run's PR |

### Starting a run and running a stage `[confirmed]`

- **Start.** `start_pipeline(name)` pins the active definition version and refuses, with the list, any envelope using features the engine can't run yet (non-command triggers, `wait` stages, loops, `plan` / `pr_metadata` artifacts) — so a definition can compile, preview and activate before it is runnable. A pipeline with gates also needs a reachable channel whose adapter posts gate keyboards (`AdapterModule.pipelineGates`; Telegram today). It creates the run's own conversation, routes the user's reachable channel sessions onto it (the same rotation a scheduled fire performs), opens the run on its first stage, and emits `pipeline/stage.due`. The run records the turn that started it (`origin_turn_id`), and the first stage waits (up to 30s) for a `response/ready` of that turn's conversation before streaming into the same chat. The tool is durable and keyed: the run row carries the call's idempotency key, and a retry looks the run up before anything else — the active version may have changed since — and resumes it against its pinned definition, re-sending the first stage under its bus-dedup id.
- **Agentic stage.** The stage runner executes the stage as an agent turn built from the primitives `handle-message` composes, under stage policy. The stage's prose and earlier artifacts become the user message. It is persisted as a `source='pipeline'` inbound keyed `pipeline:<runId>:<stageId>:<iteration>`, whose id is the messages' cursor and the loop's `turnKey`. The stage allowlist narrows the profile's composed tools. `[proposed]` Stage turns move to the conversation's full tool definitions and system prompt, with the allowlist stated in the stage prompt and enforced at dispatch, so chat and stage turns share one cached prefix — see [prompt-caching.md](prompt-caching.md) → One Prefix per Conversation. Output streams by broadcast to every session on the run conversation.
- **Cursor isolation.** `source='pipeline'` inbounds are `exempt` from turn batching (CHECK), so admission never claims one ([turn-batching.md](turn-batching.md#schema)), and `getLastAssistantMessage` skips assistant rows cursored on one. Chat input sent around a stage is neither dropped as already answered nor batched with the stage prompt.
- **JSON artifacts.** A `json` output schema must be a top-level `"type": "object"`, checked at definition and at run time. The artifact comes from a tools-free call with the schema in the prompt: it is user-written JSON Schema in any draft ajv takes, which each provider's structured output takes only in part, and ajv is the authority on the result. Ajv validates it through the compile path the definition check uses (drafts 07, 2019-09 and 2020-12; draft-06 against its meta-schema on the draft-07 class; see `output-schema.ts`; `format` is advisory). A failing result gets one retry with the errors fed back.
- **Handoffs.** Earlier artifacts follow the stage's instructions and output contract. They sit in blocks marked as data, with any handoff tag in their content neutralised (text escaped, JSON as `\u003c`). The prompt closes by restating the contract. This mitigates injected text; the stage allowlist is the boundary.
- **Failure.** A degraded loop, a reply cut off at the output cap, or a result that still fails its JSON Schema fails the run with the reason. A degraded turn first retracts the output its dropped iteration streamed (`retract-degraded-output`), as `handle-message` does before its apology; a cut-off reply stays in the transcript and is delivered, but no artifact is extracted from it.
- **Turn serialization.** Stage turns on one conversation run one at a time under an env-scoped concurrency key on the conversation id (`conversationTurnConcurrency`; `pipeline/stage.due` carries the run's `conversationId`). The limit counts executing steps, ordered best-effort by run age: a first stage parked in its origin-turn wait frees the slot. A step retried after an error can run between two steps of a younger run. The chat turn runs on the Temporal turn lane, which this key does not see, so a chat turn and a stage turn can overlap in one conversation until the stage moves to the same lane ([turn-workflow.md → Build order](turn-workflow.md#build-order)).

### Run lifecycle `[confirmed]`

The unit is the run, `pipeline_runs.id`; its cursor is `(status, stage_index, iteration)`, `current_stage` being the slug at `stage_index`. Where the run is within its stage is `stage_phase` and `stage_checkpoint` ([stage-workflow.md → Storage](stage-workflow.md#storage)): `gate` while parked, `none` otherwise; `turn` and `ended` are the stage workflow's ([stage-workflow.md → States](stage-workflow.md#states)). A transition locks the row (`SELECT … FOR UPDATE`), checks its guard, and writes by id in the same transaction, rather than one conditional UPDATE: under the row lock and REPEATABLE READ the two are equivalent — a concurrent writer waits, then either raises `40001`, which the transactor retries, or finds the guard false — and the read supplies the cursor the guard reports. A terminal status is final whatever a caller asks.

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
| Stage advance (`advanceStage`) | `running` → `running` | `status = running`, `stage_index = from` | `stage_outputs[<from's slug>]`, `current_stage`, `stage_index` |
| Complete (`completeRun`) | `running` → `completed` | as advance | `stage_outputs[<from's slug>]`; the cursor stays on the final stage |
| Park at gate (`parkAtGate`) | `running` → `waiting_gate` | `running` in phase `none` at the delivery's `(stage_index, iteration)` | `status`, phase `gate` with waiter 0 |
| Next waiter (`nextGateWaiter`): `cogmo pipeline resume`, or the cutover's re-arm from waiter 0 only | `waiting_gate` → `waiting_gate` | `waiting_gate` at the `(stage_index, iteration)` and waiter the caller read before the transaction; another gate reads `gate_moved`, another waiter `superseded` | waiter + 1; the owed `pipeline/gate.pending` for it |
| Gate claimed (`claimGate`) | `waiting_gate` → `running` | `waiting_gate` at the gate key; a timeout only from the run's waiter | one UPDATE: `running`, `gate_resolution = { gateKey, resolverRunId }`, phase `none`; the owed `pipeline/gate.settled`; the same transaction then advances, completes or cancels. A tap and a timeout are both this transition, differing in the decision |
| Cancel (`cancelRunIfActive`) | any non-terminal → `cancelled` | not terminal; the caller has read the run in the same transaction | `failure_reason ∈ {cancelled_by_user, gate_timeout}`, `failure_detail` null, backfilled rows included (their text named only the gate, which the cursor holds); the cursor stays. Called only from a gate claim — a run mid-stage has no cancel surface (todo.md) |
| Fail from a stage (`failRunAt`) | `running` on the stage → `failed` | `running` at the delivery's `(stage_index, iteration)`, so a committed park survives its job's failure; `already_failed` when it is `failed` there with the same reason | `failure_reason`, `failure_detail`; the cursor stays |
| Open the stage's turn (`openStageTurn`) | `running` in phase `none` → phase `turn` | at the cursor, on an agentic stage, the conversation's turn slot free | the prompt's inbound, the turn, and the checkpoint naming it |
| End with the stage's turn (`endStageTurn`) | `running` in phase `turn` → phase `ended`, or `failed` | the checkpoint names the completed turn; in the turn's Complete, after its own writes | phase `ended` on a reply; else `turn_degraded` with the degrade reason or `turn_truncated`, and the phase stays `turn` |
| Finish a stage (`finishStage`) | `running` in phase `ended` → the next stage in `none`, `completed`, or `failed` | at the cursor, the checkpoint naming the turn whose reply it converted | as Stage advance and Complete; or `artifact_invalid` and the validator's errors |
| Fail outside the turn (`failStageRun`) | `running` in phase `none` or `ended` → `failed` | at the cursor; a held turn's run is its Fail's to end | `failure_reason`, a closed kind as detail; the cursor and the phase stay |
| Fail with the stage's turn (`failStageTurn`) | `running` in phase `turn` → `failed` | the checkpoint names the failed turn; in the turn's Fail, after its own writes, so both fail or neither does | `stage_error`, the turn's `failure_kind` as detail; the cursor and the phase stay |
| Fail from a gate check (`failRun`) | any non-terminal → `failed` | not terminal; `inspectFailedResolution` has read the park, at the failed timeout's waiter, in the same transaction | as above |
| Loop iteration (slice 3) | `running` → `running` | `iteration < maxIterations` | `current_stage = backTo`, `iteration + 1`; the advance guard then keys on `(stage, iteration)` |

`failure_reason` is set by the terminal flip and null in every other status; `failure_detail` is optional free text (the schema's column comment below lists what it carries). Two columns rather than one JSONB blob: the reason is a `pgEnum`, so it is queryable and the CHECK can pin it to its status, and the detail has one shape for every reason.

Every reason ends the run. A provider outage or an expired credential during a stage turn exhausts the stage runner's two retries and lands as `stage_error`; the user restarts with `start_pipeline`. At single-user scale a run that stops and says why costs less than a paused state, which needs resume machinery and a surface to resume from (todo.md).

Both failure handlers recognise a failure they committed by reason and cursor, and the gate's by its waiter too, never by the detail's wording.

| Crash point | Row left | Outcome |
|-|-|-|
| A stage's function fails after retries while the run is still on the stage — `load-run` or the turn's steps failing every attempt | `running` on the stage | `onFailure` → `failRunAt(stage_error)` and a notice |
| `emit-gate-pending` fails after `park-on-gate` committed | `waiting_gate`, no waiter and no keyboard | `failRunAt` reads `stale` and the park stands. Residual: `cogmo pipeline resume` starts a waiter, whose reminders and timeout stand in for the keyboard |
| A `park-on-gate` attempt repeated once the run has moved on | on a later stage | its guard is the delivery's cursor, so it reads `stale` and parks nothing |
| A stage's function fails after retries once the run has moved on — `emit-next-stage` fails after `advance-run` committed | `running` on the next stage, no `stage.due` sent | `failRunAt` reads `stale` and leaves the run; it is stranded. Residual: a periodic scan re-sending `stage.due` for runs `running` with nothing in flight (todo.md → reconcile) |
| `fail-run` commits, Inngest never records it | `failed` on the stage | the re-run reads `already_failed` and still sends the notice |
| `advance-run` commits, Inngest never records it | `running` on the next stage | the re-run reads `stale` with the cursor at its target and sends `stage.due` |
| Crash between the stage output write and the advance | — | they are one UPDATE |
| Two deliveries of one `stage.due`, or two stage runs at once | one execution | the event id is the cursor, so the bus drops a duplicate; `conversationTurnConcurrency` runs one stage of a run at a time; `load-run` skips a delivery whose cursor no longer matches, and the advance under the row lock refuses the second |
| A step throws and Inngest re-invokes the function | unchanged | every write is in a memoized step; the bare body gates on `load-run`'s snapshot, never on a live read of state the run's own steps mutate |
| `resolvePipelineGate` commits, Temporal never records its result | moved as the resolution left it, `gate_resolution` this resolver's | the activity's retry reads `stale` with `appliedByThis` (the claim is the workflow id) and the workflow re-sends the next stage and the notice; `gate.settled` is owed with the claim |
| A tap and the timeout race for one gate | one claim, under the row lock | both queue on the run's lane; the second reads `stale`; a losing tap whose decision did not stand is told, a losing timeout stays silent; `gate.settled` cancels the waiter, or finds it finished |
| A resolution fails after its three attempts | as the inspection finds it | `inspectFailedPipelineGate`, with two attempts of its own, reads the park and acts in one transaction: still parked, a tap is told the checkpoint resolves on its timeout and the current waiter's timeout fails the run (`gate_resolution_error`, the failure's type as detail); parked at another waiter, nothing is written; moved on, the follow-ups are re-sent. It runs in the same workflow, on the run's lane |
| `inspectFailedPipelineGate` commits its failure, Temporal never records its result | `failed` on the gate | the retry reads `failed` by reason, cursor and waiter and sends the notice |
| A resolver's follow-up emit fails | `running` on the next stage, no `stage.due` sent yet | `emit` retries a transient failure without limit; a contract error fails the workflow, which the lane reports as `flow/function.failed`, and the run is stranded (todo.md → reconcile) |
| The run leaves its gate with no `gate.settled` reaching the waiter (a cancel that failed, a run moved by hand) | not `waiting_gate` on this gate | the waiter's check before each reminder and before the timeout reads it and ends as `left_gate`, so nothing is reminded or emitted; a check that fails for good sends no reminder and lets the timeout through, which the resolver reads as `stale`. Residual: a reminder for a closed gate, when it settles between the check and the notice |
| Two waiters of one gate alive, after a resume | `waiting_gate` at the newer waiter | the older one ends at its next check; a timeout it had already emitted reads `stale` |
| A tap repeated after its resolution failed | `waiting_gate` | the same gate and decision make the same event id, which the server refuses while it retains the first resolver's run; the timeout applies, as the failure notice says |
| A failure handler's own transition step fails after its retry — the stage runner's `fail-run`, or the resolver's inspection for a timeout, out of its attempts | stage runner: `running` on the stage, nothing scheduled; resolver: `waiting_gate`, its waiter finished | nothing more runs. A parked run moves by `cogmo pipeline resume`, or by a tap on its keyboard, which a tap whose own resolution failed has already lost; a `running` one is stranded (todo.md → reconcile) |
| A `stage.due` replay after `failed` / `cancelled` | the terminal row, cursor unchanged | `load-run` skips it (status is not `running`); a delivery loaded before the flip meets the `running` guard in the advance |
| Two `start_pipeline` attempts share a key | one row | the keyed insert returns it to the second; a conflict with a row committed after the loser's snapshot is a `40001` the transactor retries, rolling back the loser's conversation and session swaps, and the retry finds the run by key before creating anything |
| A deploy while a run is in flight | a waiter asleep, or a stage turn mid-function | the waiter's workflow replays on the new build (its history is in the replay test) — its waiter key and `cancelOn` are stable; a stage turn replays each step's stored result into the new code, and each step accepts what an earlier build stored (`fail-run`'s `already_terminal`) ([crash-recovery.md](crash-recovery.md) → Turn inputs are frozen). A migration runs in one transaction before the new build serves: a failure rolls it back and the next boot retries, and a parked row already holding its own gate's claim would fail the file on every boot. No store path produces one |

### Loops `[proposed]`

The back-edge is code-owned: the runner checks `iteration < maxIterations` and emits `pipeline/stage.due` for `backTo`. Loop scopes are flat — the validation pass rejects nested or crossing back-edges — so the single `iteration` counter on the run suffices; it resets to 0 when the run advances past the loop's back-edge stage (exits the scope). The `until` condition is evaluated by an LLM step (structured `{ done: boolean, reason: string }`), but the LLM cannot raise `maxIterations` — exhausting the cap surfaces to the user as a gate ("5 review rounds done, threads still open — continue?"). Temporal's "deterministic but not predetermined."

### Context handoff

Typed `output` artifacts flow forward (Anthropic's delegation guidance: objective, format, boundaries), **and** the full prior-stage transcripts stay retrievable — each run owns a conversation, stages append to it, so later stages can read everything (Cognition: don't summarize away decisions; actions carry implicit decisions). Within a loop, `stage_outputs` keeps only the latest iteration's artifact per stage (latest-wins, intentional) — earlier iterations' reasoning survives in the run conversation, which is where decision history belongs. For review loops specifically `[proposed]`: same branch, same coding session resumed via `--resume <sid>` — the PR is the durable checkpoint.

## Safety `[proposed]`

- **Per-stage tool allowlists** `[confirmed]` compile into the envelope. `restrictToStage` (`stage-tools.ts`) filters the profile's composed `ToolRegistry` by the stage's globs, so a stage can only narrow what the profile allows. A "gather context" stage gets read tools only. The pipeline tools (`define_pipeline` / `activate_pipeline` / `list_pipelines` / `start_pipeline`) are always removed, and a stage's `Service` carries no `pipelines` namespace. A run must not define, activate or start pipelines; that path always goes through the user-facing preview/confirm gate.
- **Turn authority** `[proposed]`. A stage turn has `pipeline` authority, which dispatch enforces whatever the allowlist names; the allowlist only narrows it ([agents.md → Turn Authority](agents.md#turn-authority-proposed)). Slice 4's coding stage needs `delegate_coding`, through a third `ToolSpec.requires` value admitting a stage whose allowlist names the tool exactly (no glob), so the preview shows the grant the user confirms. The grant puts the stage's allowlist, from the run's pinned definition version, into the `pipeline` `TurnAuthority`, since `authorize(authority, spec)` has no other input for it.
- **Writes as safe-outputs** (gh-aw's flagship pattern, already Cogmo's shape): agentic stages never hold "open PR" / "push" capabilities — they produce artifacts; the orchestrator executes the side effects deterministically, exactly as coding delegation's CLI is told "do NOT open a PR."
- **Risk-rate tools** (read-only / reversible / irreversible — OpenAI's guide). Irreversible tools in a stage allowlist force an implicit gate before that stage unless the user explicitly waived it in the definition (and the preview says so).
- **Budgets**: per-run token/wall-time caps and per-definition daily run quotas, enforced like coding delegation's admission checks. A runaway pipeline pauses with backoff, never silently retries forever.

## Triggers `[proposed]`

One generic surface; sources arrive independently:

| Kind | Mechanism | Status |
|-|-|-|
| `command` | `start_pipeline` agent tool — the model routes the user's request, by phrase or paraphrase, to it; `trigger.phrase` is prose the model matches, not a literal matcher | Shipped (slice 2) |
| `cron` | A `scheduled_tasks` row owned by the definition; the fire handler emits `pipeline/run.requested` instead of a synthetic turn | Rides existing ticker |
| `event` | Inbound external events normalized onto the event bus as `<source>/<entity>.<action>` | Per-source follow-ups |

External event sources are deliberately out of scope here; parked findings for when they're wanted `[research]`:

- **GitHub PR review events** (the "wait for review" stage): webhook through a named Cloudflare Tunnel (production-grade, free, needs a domain) with signature check (`X-Hub-Signature-256`, constant-time compare), **plus** an ETag reconciliation poller — GitHub does not retry failed deliveries. Pure polling is also viable at personal scale: conditional requests returning 304 are rate-limit-free; 5k req/hr budget dwarfs a handful of open PRs at 60s cadence. Avoid the Events API (30s–6h latency). Relevant webhook events: `pull_request_review` (submitted), `pull_request_review_comment`, `issue_comment` (PR conversation), `pull_request` (`synchronize`, `closed` + `merged: true`).
- **Linear**: personal API key + UI-created webhook (workspace admin) covers issue/comment triggers — no OAuth app needed. The Agents API (sessions, activities, @-mention UX) requires an `actor=app` OAuth installation; only worth it if Cogmo should appear as a delegable agent inside Linear.

## Data Model `[confirmed]`

```sql
CREATE TYPE pipeline_run_status AS ENUM (
  'queued', 'running', 'waiting_gate', 'waiting_event', 'completed', 'failed', 'cancelled'
);
-- 'queued' (admission control) and 'waiting_event' (wait stages) are declared for slice 3 and unused.

CREATE TYPE pipeline_run_failure_reason AS ENUM (
  'stage_error', 'unknown_stage', 'unsupported_stage', 'turn_degraded', 'turn_truncated',
  'artifact_invalid', 'gate_resolution_error',   -- failed
  'cancelled_by_user', 'gate_timeout'            -- cancelled
);

pipeline_definitions (
  id            UUID v7 PK,
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  version       INT NOT NULL,                   -- UNIQUE(user_id, name, version); all columns except active are immutable
  source_text   TEXT NOT NULL,                  -- the user's free text — the editable source
  compiled      JSONB NOT NULL,                 -- PipelineDefinitionSchema (jsonbZod)
  active        BOOLEAN NOT NULL,               -- partial unique index (user_id, name) WHERE active enforces one active version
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
  failure_detail     TEXT,                      -- optional free text: an error class, a degrade reason, schema errors, or the message a backfilled failed row recorded; null on a cancelled run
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

`[proposed]` Wait stages (slice 3) add `wait_key TEXT` (correlation key, with a partial index `WHERE status = 'waiting_event'` for event-resume lookups) and `wait_deadline TIMESTAMPTZ` (the ticker applies `onTimeout` once it passes). A gate's deadline lives in its waiter's `step.sleep`, so gates need neither column.

No `user_id` on `pipeline_runs`, deliberately. Every run load also fetches the pinned definition (the stages live in its `compiled` blob), and that row carries `user_id`. The run lookups (by id, and by `idempotency_key` on a retried start) are not user-keyed, and the proposed wait-stage lookups and admission quotas aren't either. Denormalize only if a user-keyed hot path materializes.

Owned by the `agent/pipeline/` domain folder (pipelines are agent work items, like `coding_tasks`). Listed in [data-model.md](data-model.md) → Table Index.

## Relationship to Existing Concepts `[proposed]`

| Concept | Relationship |
|-|-|
| Coding delegation | First built-in pipeline. Near-term it stays as-is; an `agentic` stage can *invoke* it (goal in, PR metadata out). Re-expressing its orchestrators as a built-in `PipelineDefinition` is a later refactor, attempted only once user-defined pipelines prove the model. |
| `scheduled_tasks` | Cron triggers ride it `[proposed]`. `start_pipeline` routes sessions onto the run's conversation with the same rotation a scheduled fire performs. |
| Skills | Orthogonal: a skill is a capability inside a stage; a pipeline is the spine across stages. A stage's tool allowlist can include skills. |
| Steering rules | Apply per-profile as usual inside `agentic` stages; pipeline definitions are not steering rules (different lifecycle: versioned artifacts vs. accumulated guidance). |
| Evolution | Stage-1 corrections during pipeline runs graduate into steering rules normally. A later evolution stage could propose pipeline edits — gated like code changes, since a definition is executable configuration. |

## Implementation Plan `[confirmed]`

Phased as **progress.md → Phase 8**, four slices mirroring coding delegation's thin-slice precedent: (1) definitions spine — compile → preview → activate, no execution, plus the compile-quality eval set; (2) run engine MVP — command trigger, linear `agentic`/`gate` stages; (3) loops, DB-parked waits, cron triggers, admission control; (4) integration breadth — coding delegation as a stage, first external event source. The only new runtime dependency is `@marcbachmann/cel-js`, deferred to slice 3. Durations use the ms-style grammar above (decision: legibility in previews beat ISO-8601's standardness; the Zod regex removes ms-style's ambiguity, and `parseDurationMs` converts to milliseconds for `step.sleep`).

## Open Questions

- Compiler model/prompt: how much pipeline-design knowledge (gate placement, loop bounds) does the compile contract encode vs. ask the user about during preview?
- Revise-at-gate semantics: does "Revise" at a gate re-run the prior stage with feedback (cheap) or allow editing the remaining pipeline mid-run (powerful, but mutates a pinned version)? Slice 2 ships Approve / Cancel only; the question reopens with back-edges.
- Where event-source normalization lives (`src/transport/` adapter vs. a new `src/events/` edge) once the first external webhook/poller source lands.
- Whether a stage should ever be able to ask the user something. An `agentic` stage is one turn, which is what makes termination structural — the turn ends, the stage ends. A stage that converses would end on an explicit tool call instead, and would need a turn budget to stay bounded. A gate placed *before* a stage covers much of the same ground (ask, approve, then run) without giving that up. See todo.md → User-defined pipelines.

## Sources `[research]`

gh-aw: <https://github.github.com/gh-aw/> · <https://githubnext.com/projects/agentic-workflows/> — Anthropic: <https://www.anthropic.com/engineering/building-effective-agents> · <https://www.anthropic.com/engineering/multi-agent-research-system> — OpenAI: <https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf> · <https://developers.openai.com/api/docs/deprecations> — Devin: <https://docs.devin.ai/product-guides/creating-playbooks> · <https://cognition.ai/blog/dont-build-multi-agents> — Copilot: <https://docs.github.com/copilot/concepts/agents/coding-agent/about-coding-agent> — Inngest: <https://www.inngest.com/docs/learn/versioning> · <https://www.inngest.com/docs/usage-limits/inngest> · <https://www.inngest.com/docs/reference/functions/step-wait-for-event> · <https://agentkit.inngest.com/advanced-patterns/human-in-the-loop> — Temporal: <https://temporal.io/blog/very-long-running-workflows> · <https://docs.temporal.io/production-deployment/worker-deployments/worker-versioning> — Restate: <https://www.restate.dev/blog/solving-durable-executions-immutability-problem> — 12-factor agents: <https://github.com/humanlayer/12-factor-agents> — n8n: <https://docs.n8n.io/advanced-ai/ai-workflow-builder/> — StateFlow: <https://arxiv.org/html/2403.11322v1> — Linear: <https://linear.app/developers/webhooks> · <https://linear.app/developers/agents> — GitHub webhooks: <https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks> · <https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api>
