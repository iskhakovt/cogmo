# State Machines

A unit that changes status, waits or can stop halfway — a task, a run, a turn under observation, an approval — is an explicit state machine. No transaction spans Postgres, Hindsight, an LLM and Temporal's history, so every crash point leaves the work in *some* state. Name all of those states up front; one nobody named grows later as a boolean or a string outcome. A write-once fact alone needs no status. Work needs no states only if an interruption leaves nothing owed, decided or visible, so that a rerun from the start is enough.

## Design before code

The design doc carries, before any implementation:

- **The unit and its durable id.** Every write is keyed on it. A unit whose bounds can shift on a re-plan (a token-budget chunk, "the next N messages") has no identity, and nothing keyed on it survives a retry.
- **The states**, as a `pgEnum`, with a diagram.
- **A transition table**: each legal transition, its guard, and its writes. Transitions not in the table are illegal.
- **A failure-mode table**: every crash point (inside an activity before Temporal records its result, between two writes, an activity out of attempts, a second run of the function, a workflow in flight across a deploy, two runs at once) × the state it leaves × why that state is safe, or that it is an accepted rare case (AGENTS.md → Refine before you add).

`[proposed]` until that review passes.

## In the schema

- **Status is a `pgEnum` column**, never `text`, never inferred from which nullable columns are set.
- **Per-state data** lives in a JSONB column with a Zod schema whose variants follow the status, and a CHECK ties the two together, so a row can't hold a state's data without being in that state. Grouping atomic fields this way is already the rule in [architecture-rules.md](architecture-rules.md).
- **A failed or skipped state records why**, as an enum, not a log line. An outcome nobody can query is invisible.

## In the code

- **Each transition is a conditional UPDATE** — `WHERE id = $1 AND status = <from>` — returning whether it happened, as in `DrizzleCodingStore.transitionTaskStatus` (`{ kind: "transitioned" } | { kind: "stale"; status; claimedByRunId } | { kind: "not_found" }`). Branch on the result; never read the status in one activity and write it in a later one. A claim is such an UPDATE, made before the run's failure and teardown handling, so a duplicate trigger that then fails can't mark a row it doesn't own.
- **Outcomes are discriminated unions** matched with ts-pattern's `.exhaustive()`, so an unhandled state or outcome is a compile error. Not booleans, not string flags compared with `===`, not a `switch` — `biome-plugins/no-discriminant-switch.grit` flags `switch (x.kind)` and `switch (x.status)`.
- **Expected failures are values** — `Result<T, E>` with a sealed error union that says which failures are terminal for the unit and which only pause the work (auth, billing, an unreachable provider). Exceptions stay for bugs.
- **Idempotency keys come from durable state**: the unit id, a phase, a position in workflow state. Never from model output, a clock or a fresh uuid ([store-pattern.md](store-pattern.md) → Keyed inserts).
- **One use-case file per transition** ([store-pattern.md](store-pattern.md)), not one orchestrator that owns every state.

## Workflow-internal units

A unit whose state lives in Temporal workflow history (a lane, a debounce window, a fan-out) follows the rules above, mapped ([temporal.md](temporal.md)):

- **Durable id:** the workflow id, derived from an event id or a key in event data.
- **Status:** the server's execution status plus a workflow-local discriminated union, readable through a query handler (`laneStateQuery`, `windowStateQuery` in `src/temporal/flow/messages.ts`).
- **The guard:** the id plus a start policy (`REJECT_DUPLICATE`, `signalWithStart`), decided by the server atomically; the caller branches on what it returns.
- **Per-state data:** workflow arguments and signal payloads, Zod-parsed in the dispatcher before they are sent.
- **Why it failed:** a failed job is reported as `flow/function.failed` with a `reason` from a closed union, which the domain row it concerns maps to its own enum.

History holds orchestration state only: a queue, a timer, a loop position, ids and verdicts. The namespace deletes it after retention and nothing else can query it, so every domain lifecycle stays a Postgres row.

## Review

Review the state machine as a whole, not commit by commit: a per-commit review sees each new state alone and misses the combinations, which is where these bugs live.
