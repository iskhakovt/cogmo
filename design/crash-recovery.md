# Crash Recovery `[confirmed]`

How an agent turn, a chat turn's or a pipeline stage's, survives a worker crash, what runs again, and what a new piece of work in it must keep. Both are Temporal workflows over one body ([turn-workflow.md](turn-workflow.md), [stage-workflow.md](stage-workflow.md)); the rules for workflow and activity code are [temporal.md](../.agents/rules/temporal.md)'s.

## The model in one paragraph `[confirmed]`

A workflow replays: a worker that rebuilds one re-runs its code against the recorded history, and an activity whose result is recorded isn't called again. An activity can run more than once: after a crash between its write's commit and Temporal recording the result, it runs again if it has attempts left. So a turn's content and progress live in Postgres rows each activity finds again by the turn's id and its position in it, and history holds ids, kinds and counts.

## Where each part's durability is `[confirmed]`

| Part | What a crash runs again | Where |
|-|-|-|
| Opening the turn | Nothing: the turn is found by its execution key | [turn-workflow.md → Failure modes](turn-workflow.md#failure-modes), [stage-workflow.md → Run ownership](stage-workflow.md#run-ownership) |
| Preparation | What was not yet stored; `turn_inputs` is written last and ends it | [Turn inputs are frozen](#turn-inputs-are-frozen-confirmed) |
| A model iteration | The iteration in flight, billed again under a larger lease; a stored one is read back | [turn-workflow.md → Activities](turn-workflow.md#activities) |
| A tool call | By the tool's `retry` class; a settled call never | [turn-workflow.md → Tools under activities](turn-workflow.md#tools-under-activities) |
| Streaming | The stream resumes in a new message, and final delivery covers the session | [turn-workflow.md → Per-process state a restart loses](turn-workflow.md#per-process-state-a-restart-loses) |
| The ending | Nothing: Complete, Interrupt and Fail replay from the turn's row | [turn-workflow.md → Failure modes](turn-workflow.md#failure-modes) |
| Delivery | A send whose settle was lost, once more | [stage-workflow.md → Reply delivery](stage-workflow.md#reply-delivery) |
| A stage's conversion and advance | The conversion, billed again, until its transaction commits | [stage-workflow.md → Failure modes](stage-workflow.md#failure-modes) |

## Turn inputs are frozen `[confirmed]`

The profile's id, the model and the summarization model, the limits and compaction policy, the core-memory scope, the tool table, the voice mode, the previous reply's token counts and the view's pins are stored in the turn's `turn_inputs` row ([turn-workflow.md → Storage](turn-workflow.md#storage)), so every later activity builds the requests its first iteration sent, over a deploy, a settings change or a pause. The profile's permissions aren't frozen: each tool call reads the profile again and applies what it allows now.

- **The tool table** is each spec's data half, the provider-facing definition plus `parallelSafe`, `sideEffectful`, `invocationBudget` and `retry`, kept as JSON text (`agent/turn-tools.ts`). `toolCall` builds the live catalog, where a skill whose source is unreadable is skipped, and `bindFrozenTools` attaches its handlers, `requires` and input normalization to the frozen table. Preparing a turn builds it too, and reads the live `requires` for the refused tools the turn context lists. The later activities that only send or read the definitions bind the table to no handlers. A frozen tool missing from the live catalog answers with an `is_error` result, as does one whose live tool may run only once where the frozen class repeats it; a live tool the turn didn't freeze isn't offered. A tool edited mid-turn keeps its frozen definition while the live handler serves the call.
- **The turn context** is rendered once and stored in `turn_contexts`, keyed on the turn's user row ([prompt-caching.md → Turn Context](prompt-caching.md#turn-context-confirmed)).

## A failed summarization falls back to truncation `[confirmed]`

`compactMessages` catches a failed summarization, logs a warning and goes on to truncation, which cuts only a view past its own trigger: degraded context beats a failed turn. A failed token count, or a summarization model that doesn't resolve while the turn is prepared, fails preparation with its provider kind instead. A stored summary is reused by every later attempt ([context-management.md → Durable summaries](context-management.md#durable-summaries-confirmed)).

## Per-tool idempotency `[confirmed]`

A retried call hands its handler the same `ToolCallContext.idempotencyKey`, derived from the batch's first inbound, the iteration, the position and a digest of the call, never from the model's `tool_use_id`, which a re-run iteration mints anew. The digest covers the arguments as the running build's `normalizeInput` canonicalizes them, or as the model sent them where the tool has none or it fails. So a deploy between two attempts that changes what those arguments normalize to, by a new schema default for example, changes the key, and the downstream dedup misses. The table of tools, their `retry` classes and the keys downstream is [turn-workflow.md → Tools under activities](turn-workflow.md#tools-under-activities). A rejection is a result ([agents.md → Handler signature](agents.md#handler-signature-confirmed)): it settles like a success and isn't run again.

## Adding work to a turn `[confirmed]`

- Expensive, billable or non-deterministic work, and every read or write, is an activity, never workflow code.
- An activity is idempotent on durable state: it finds what an earlier attempt committed by the turn's id and a position, and it says what a retry after the commit does.
- Its arguments and result are ids, kinds and counts. Image payloads, transcripts and model output stay in Postgres and object storage.
- A read whose output can change during the turn and reaches the model is stored before the model sees it, as a tool's result and the turn's inputs are.
- A test covers the lost result: the activity commits, its result is lost, and the retry changes nothing.
