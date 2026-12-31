# Temporal: workflows replay, activities run at least once

A worker that rebuilds a workflow (a cache eviction, a restart, a deploy)
re-runs its code from the start against the recorded history. A different
command, or a different order, fails the workflow task, and the server retries
it indefinitely: the workflow, and every job queued behind it, stalls until a
deploy fixes it. Activities run once per attempt and at least once overall.
The design is [design/orchestration-temporal.md](../../design/orchestration-temporal.md).

## Where code lives

- **A domain workflow is `<name>.workflow.ts` in the module that owns its
  work**, beside the use cases it calls, re-exported from
  `src/temporal/workflows.ts`: the worker registers only what that entry
  exports. `src/temporal/` holds infrastructure only.
- **An activity is a use case with its deps bound at boot:**
  `createXActivities(deps)` returns `{ name: (args) => useCase(deps, args) }`,
  and the workflow reaches it through `proxyActivities<XActivities>()` over an
  `import type`. Activity names share one namespace per worker, so name each
  for its use case. Boot hands the worker each module's `activityGroups(...)`,
  never one object spread from several, and `createTemporalWorker` refuses a
  name two groups define, the flow layer's own included.

## Workflow code

- **Imports are `@temporalio/workflow`, `@temporalio/common`, pure modules
  and types.** Zod, Remeda and ts-pattern run in the sandbox
  (`sandboxStackWorkflow`, `src/temporal/test/handlers.workflow.ts`); anything
  reaching `node:*`, pino, the env or a store is `import type` or absent.
  `src/temporal/bundle.test.ts` bundles the production entry and fails on a
  violation.
- **No I/O, in `catch` and `finally` too:** every read and write is an
  activity. So is anything expensive, billable or non-deterministic, an LLM
  call above all. An activity's body may stream to a channel or post a banner:
  replay reuses its recorded result, but an attempt that died before it stored
  one is paid for again, so bound its attempts. Cleanup runs as activities inside
  `CancellationScope.nonCancellable`, so a cancelled workflow still releases
  what it holds. Log through the SDK's `log`.
- **A counter counts once.** Workflow code has no metrics, so they are recorded
  in activities, where a repeated attempt counts again. Record after the write
  that only one attempt can win, or say in the metric's comment that it counts
  attempts (`src/metrics.ts`).
- **Time and randomness come from the sandbox**, where `Date`, `Math.random`,
  `uuid4()`, `sleep` and `condition`'s timeout are deterministic. A value the
  code branches on (a period, a limit) is an argument, never read mid-history:
  a changed cap applies to lanes and windows started after it, and a continued
  run keeps its caps.

## Activities

- **Idempotent on durable state.** A crash after the commit and before
  Temporal records the result leaves the outcome unknown, and Temporal may run
  the activity again, within its attempts and timeouts. A write that isn't
  idempotent by itself is a keyed insert ([store-pattern.md](store-pattern.md)
  → Keyed inserts). An effect no key can dedup takes one attempt, and the
  workflow settles the unknown outcome when it is lost: `completeIteration`
  records a `once` call whose row is still `started` as `unknown`, and a coding
  run fails the task it still owns, keeping a worktree it can't prove is free.
- **Ids in, verdicts out, no secrets.** Arguments and results are stored in
  history in the clear, each payload under the server's 2 MB limit. Content
  and credentials stay in Postgres, object storage and the secrets store; the
  activity loads them by id. No personal data reaches Temporal: message text,
  memory content, names, addresses and anything else a user wrote or that
  describes them. History records workflow and activity arguments, activity
  results, signal payloads, failure messages and details, and so every event
  that triggers a function or that a workflow emits. Workflow state
  is rebuilt from that history, and a query hands what its handler returns
  to any client of the namespace, so neither holds any. A label the user
  chose (a skill's name, a compartment, a profile class) passes as its row's
  id. `src/temporal/history-content.test.ts` fails on a recorded history with
  a field that names such text.
- **Every `proxyActivities` sets `startToCloseTimeout` and
  `retry.maximumAttempts`.** The SDK's default is unlimited, which only `emit`,
  `startRun`, `failTurnAndArm` and `interruptTurn` keep. `emit` and
  `startRun` depend on nothing but the Temporal server. The turn's two exit
  writes depend on nothing but Postgres. Each runs in
  `CancellationScope.nonCancellable` and writes in one transaction whose every
  outcome, a turn already terminal included, is a value; `interruptTurn` reads
  the turn first and reads again if it moved. Every transaction opens with `SET
  LOCAL lock_timeout` and `statement_timeout` as per-statement safeguards
  (design/turn-workflow.md → Activities).
- **Long work heartbeats.** An activity that streams or runs for minutes sets
  `heartbeatTimeout`, calls `heartbeat()` (`@temporalio/activity`) on a timer
  and aborts on `cancellationSignal()`, except teardown work run only inside
  a non-cancellable exit scope, which takes no cancellation
  ([coding-delegation.md](../../design/coding-delegation.md) →
  `teardownTaskWorktree`). Without heartbeats a dead worker shows only at
  `startToCloseTimeout`, and a cancel never reaches the activity.
- **A tool call's attempts follow its `ToolSpec.retry`:** 3 for `safe`, where
  a second run returns or converges on the first's effect (a downstream key,
  an idempotent write, a read); 3 for `in_settle`, where the handler's only
  effect is rows written in the call's settle transaction; 1 for `once`. A
  tool is `in_settle` only when every `Service` method its handler calls is
  scoped to that transaction (`ToolRegistry.register` refuses a tool that isn't
  on its list of those).
- **A local activity only for a call that takes seconds.** It can't
  heartbeat, holds the workflow's signals until it ends, and re-runs if the
  workflow task fails before its marker is recorded, even at one attempt.

## Errors

- **Use cases return `Result`; `resultActivity` converts it once**
  (`src/temporal/activity.ts`), with a disposition per error kind: `outcome`
  returns `{ ok: false, error }` for the workflow to branch on; `retryable`
  (network, 5xx, 429) and `non_retryable` (a 4xx, missing config) throw an
  `ApplicationFailure` typed with the kind. A throw out of the use case is a
  bug, retried untyped to `maximumAttempts`, except as below.
- **A domain row that records its own failures records a bug too.** Where the
  row is the lifecycle of record and needs the failure's text, which only the
  worker holds (a coding task), a wrapper inside `resultActivity` catches the
  use case's throw, writes its text to the row under the run's claim, logs it
  (a database error without its text, as below) and throws a non-retryable
  `ApplicationFailure` whose type is its first detail's `kind`, so
  `readActivityFailure` parses it. Once the activity's `cancellationSignal`
  has aborted, the wrapper rethrows a `CancelledFailure` or an abort error
  untouched, so the scrub interceptor reports the cancellation; any other
  throw is recorded as a bug. The use case throws a `CancelledFailure` on that
  abort, never its I/O's own error. Reference:
  `recordingActivity` ([coding-delegation.md](../../design/coding-delegation.md#activities)).
  A write that is safe to repeat under the run's token may go through
  `resultActivity` alone, so its throw is retried and the workflow records the
  failure once the attempts are out.
- **A workflow reads a failure with `readActivityFailure(error, Schema)`**
  (`src/temporal/activity-failure.ts`): the error union the schema parses, or
  `{ kind: "internal" }`, for an exhaustive match. It catches only
  where the value it maps to is the designed failure channel for everything
  the activity can throw; any other broad catch swallows the failure.
- **An activity's error union holds kinds, ids, counts and statuses only.**
  The worker's activity interceptor (`src/temporal/scrub-failures.ts`) logs
  the class, codes and stack frames of what an activity's execution threw,
  with its ids, and replaces the message with the failure's type, dropping
  the cause and stack, which can quote a query's parameters. A typed error's
  type and details reach history unchanged, so they must hold no text from a
  user, a provider or a parser. A result the SDK fails to encode after the
  activity returns is outside the interceptor, so a result holds ids and
  verdicts too.
- **The flow layer, the chat turn, the Observer, `src/llm/`, `src/mcp/`,
  `src/memory/` and `src/voice/` log a thrown error through `loggableError`**
  (`src/util/loggable-error.ts`): its class, known codes and script frames,
  never its text. In their directories
  `biome-plugins/no-raw-logged-error.grit` fails a raw error under `err`, or
  under `error` in a log call; it goes by the key, so review covers the rest.
  Elsewhere, and in the SDK's own logger (`src/temporal/client.ts`), a raw
  `err` keeps its text unless it is or holds a database error, which the
  logger reduces itself (`serializeErr`, `src/logger.ts`).
- **The workflow's own cancellation is never swallowed.** A catch that can
  see it rethrows on `isCancellation(error)` once it has mapped the failures
  it is designed for (`report` in `src/temporal/flow/lane.workflow.ts`). A
  child's or an activity's failure caused by a cancellation is one of those:
  `isCancellation` is true for it too, so `runJob` maps a cancelled child to
  the `cancelled` reason before that check.

## State and messages

- **A workflow whose unit moves through phases keeps them as a discriminated
  union**, moved through `.exhaustive()` matches and readable through a query
  (`Phase` and `windowStateQuery`, `src/temporal/flow/window.workflow.ts`). The
  unit follows [state-machines.md](state-machines.md) → Workflow-internal
  units. State with no phases, such as the lane's queue and counters, is
  plain data behind a query (`laneStateQuery`).
- **Signal handlers are synchronous:** they update state, and the main loop
  acts on it through `condition`. An `await` in a handler interleaves it with
  the loop.
- **`await condition(allHandlersFinished)` before returning or continuing as
  new, and never continue as new inside a handler.** The server refuses a
  completion while a signal is buffered and redelivers it; the lane's
  buffered-signal test (`src/temporal/flow/lane.integration.test.ts`) pins it.
- **A long-lived workflow continues as new** on
  `workflowInfo().continueAsNewSuggested` and well below the server's 10,000
  signals per run: by default (`FLOW_CAPS`, `src/temporal/flow/dispatcher.ts`)
  the lane and the window at 2,000 signals, the lane also at 200 started jobs.
  An oversized continue-as-new input fails the task and stalls the workflow,
  so the lane carries a queue only while it fits (`carryLimitBytes`) and
  otherwise keeps running.

## Versioning

- **A deploy replays every open workflow on the new code.** A change to the
  commands a workflow issues, or their order, goes behind `patched(id)`,
  retired with `deprecatePatch(id)` once no open run predates it. A workflow
  no release has shipped needs no patch; re-record its history instead
  ([testing.md](testing.md) → Temporal Tests).
- **Contracts with work in flight change additively:** job, signal, query and
  activity argument schemas, recorded results, events held in windows and
  pending emits, failure types and details. Add optional fields; never rename,
  retype or remove one.
- **A removed or renamed workflow type or activity stays registered** until
  no lane holds a job of it and no open workflow can call it.

## Ids and events

- **Every id derives from durable state**, never a clock, model output or a
  fresh uuid: an edge's event from its committed row
  (`inbound-arrived-<inboundMessageId>`), a workflow's emit as
  `<trigger event id>:<functionId>:<emit name>` or a row id, a cron run's from
  `cronTriggerId` (`src/temporal/flow/cron.workflow.ts`), and an orderless
  window's run emits as `<run id>:<emit name>` (`src/agent/debounce.workflow.ts`).
- **A request edge with no row mints one id per intent**, before its first send
  and outside anything retried, and reuses it on every retry: a one-shot CLI
  command (`cogmo model refresh`). An edge whose caller can retry across
  invocations (HTTP, the web UI) takes the caller's key, scoped by actor and
  operation, and refuses a reused key with a different payload. A request
  that promises recovery after acceptance, a status, or dedup past retention
  writes its row first and derives the id from it.
- **Workflow ids come from the dispatcher** (`runId`, `flowWorkflowId` in
  `src/temporal/flow/dispatcher.ts`, and the `runKey` an orderless window
  hands to `startRun`). Start a function only by emitting its
  trigger: a start built by hand gets an id no retry or redelivery lands on.
  A function with a cron and no trigger is the exception: its Schedule starts
  it, and its run id is the Schedule's, `cron:<functionId>` plus the time
  suffix the server appends (`src/temporal/flow/schedules.ts`).
- **Retention is the idempotency window.** `REJECT_DUPLICATE` blocks a closed
  id only while the namespace retains it; dedup past that is a domain key.
- **An edge or an activity emits through the publisher, a workflow through
  the `emit` activity.** `createPublisher` (`src/temporal/publisher.ts`)
  drops an event no function concerns and refuses any other without a
  non-empty id. So give every event an id, consumed or not: the change that
  adds an event's first consumer makes each emitter without one throw. An emit
  whose loss a retry can't repair is recorded in the committing transaction
  instead ([owed-events.md](../../design/owed-events.md) → Decision rule).

## Functions

- **Declare a function with `defineFunction`**
  (`src/temporal/flow/define.ts`). It refuses at boot each config the flow
  layer can't honour, with the reason, such as `cancelOn` with `concurrency`
  (a cancel can't reach a queued job); `createRegistry` refuses one lane scope
  with two limits. Change the function's shape, not the check.
- **Functions that must not overlap on a key share one lane:** they name the
  same scope and key with `limit: 1`, as `handle-message` and
  `pipeline-stage-runner` do through `conversationTurnLane`
  (`src/agent/turn-functions.ts`). A higher limit lets that many overlap, and
  two scopes don't see each other.
- **An `entity` workflow drives one row, and reads it again on every wake.**
  Any other writer makes a guarded transition and owes the wake in its
  transaction ([owed-events.md](../../design/owed-events.md)). The workflow
  clears the wake flag before each read and ends only on a terminal row; its
  owner sweeps the open rows and re-arms them in a Temporal rebuild
  ([design/orchestration-temporal.md](../../design/orchestration-temporal.md#entity-workflow)).
- **A cancellable function decides from domain state when it fires.** Cancels
  and starts are separate, retried operations, so the ordered cancel is an
  optimization and the fire-time check is the source of truth.
