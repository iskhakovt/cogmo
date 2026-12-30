# Connectors

The contract, the server, the job hub and `cogmo connector` are built. No cogmo work runs on a connector yet: that is slice 2 (*Slices*).

A connector is a process outside cogmo that runs part of cogmo's work somewhere cogmo does not: a Paseo host, a remote machine, another agent runtime. It dials in to cogmo over gRPC, takes jobs, and reports their events and outcomes. cogmo keeps every state machine and every gate; a connector holds only the jobs it runs and the workspaces they use. Where a connector runs, how it is isolated and which credentials it holds are its operator's concern.

| Kind | Contract | Status |
|-|-|-|
| `coding` | the coding jobs below | contract and server built; no coding stage uses them |
| `channel` | the per-channel `Transport` that [operator-facade.md](operator-facade.md) splits out | after that split; see *Channel connectors* |

## Decisions `[confirmed]`

| Decision | Choice | Rejected |
|-|-|-|
| Wire protocol | gRPC over HTTP/2. Every mainstream language has a production gRPC library, and streaming is part of the protocol. | Connect protocol: its gains are browsers and HTTP/1.1, which no connector needs. oRPC: TypeScript only, other languages through generated OpenAPI. MCP Tasks: built for tools a model calls, and experimental in spec and SDK. REST: generated server stubs and SSE support vary by language. HTTP/3: neither Node nor grpc-go serves gRPC over it. |
| Node library | `@connectrpc/connect-node` + `@bufbuild/protobuf`, speaking gRPC. ESM output, plain generated types, and an in-memory transport (`createRouterTransport`) for tests. | `@grpc/grpc-js`: `@grpc/proto-loader`'s generated types need hand edits, and `ts-proto` brings `long.js`. Connectors see only the `.proto`, so swapping the library touches none of them. |
| Direction | Connectors dial in. One listening port, one auth model, connectors behind NAT work, and channel connectors share the session. | cogmo dialling each connector: a URL per connector, and no path to one cogmo cannot reach. |
| Contract home | `packages/connector-proto/`: `session.proto` and `coding.proto` under `proto/`, `buf.yaml`, `buf.gen.yaml`, and the generated TypeScript under `src/gen/`, committed. Ships in cogmo's release. Package `cogmo.connector.v1`; a breaking change is a `v2` package. | A separate repo with its own versioning, until a connector outside this repo needs it. |
| Contract CI | The `Connector contract` job: `buf lint`, `buf breaking` against the PR's base branch, and a check that `buf generate` leaves the tree clean. The generated code is excluded from Biome. | — |
| Credentials | cogmo sends no secret to a connector. A connector pushes with its own git credentials; cogmo opens the PR with the repo's GitHub identity. `PrepareSpec.remote_url` is the repo's remote with any password removed, and with the whole userinfo removed from an http(s) remote, where a token can sit in either position. An SSH login name such as `git@` stays. The stripping comes with slice 2, which builds the first `PrepareSpec`. | A PAT in a job: the identity would leave cogmo's custody for a process cogmo does not run. |
| Process model | One cogmo process serves connectors. The hub is process memory: a second process, such as a rolling deploy's overlap, holds no session or job of the first. | — |
| Syntax | proto3, with `optional` for presence ([protobuf.md](../.agents/rules/protobuf.md)). It compiles in every connector language's library. | Editions: explicit presence by default, but prost, the main Rust library, does not support them. Converting to Edition 2023 keeps the wire format, so the choice is revisited once prost or a successor supports Editions. |
| Field validation | protovalidate annotations in the `.proto` files, enforced with `@bufbuild/protovalidate`, from slice 3 with the contract suite. Until then the hub's checks cover what reaches it. | Hand-written checks only: each connector language would repeat them. |

## Wire contract `[confirmed]`

One server-streaming call carries cogmo's messages to the connector; unary calls carry the connector's side back. Each unary call is acknowledged on its own and is idempotent, so a dropped stream loses nothing the connector already sent, and an error belongs to one call. The server speaks only the gRPC protocol; a Connect or gRPC-Web request gets HTTP 415. It reads messages up to 4 MiB, gRPC's default; a larger one fails `RESOURCE_EXHAUSTED`. A connector may have the same limit, and `coding.proto` promises that cogmo keeps a `Job` under it, which the hub doesn't check yet (`todo.md`, slice 2).

The contract is two files in package `cogmo.connector.v1`, under [`packages/connector-proto/proto/cogmo/connector/v1/`](../packages/connector-proto/proto/cogmo/connector/v1/), which are its source of truth:

- **`session.proto`** holds the service, the session's messages, and the job envelopes (`Job`, `JobEvent`, `JobResult`, `JobError` and its codes), whose oneofs name each kind's payloads.
- **`coding.proto`** holds the coding jobs' payloads: each phase's spec, an agent turn's events, and each phase's result.

Both follow [protobuf.md](../.agents/rules/protobuf.md). From `session.proto`:

```proto
service ConnectorService {
  // The connector's session: cogmo sends jobs and cancels down it while it is open.
  rpc Connect(ConnectRequest) returns (stream ConnectResponse);
  // Connector to cogmo.
  rpc AcceptJob(AcceptJobRequest) returns (AcceptJobResponse);           // idempotent on job_id
  rpc ReportEvents(ReportEventsRequest) returns (ReportEventsResponse);  // idempotent on (job_id, seq)
  rpc FinishJob(FinishJobRequest) returns (FinishJobResponse);           // idempotent on job_id
}

message ConnectResponse {
  oneof message {
    SessionAccepted accepted = 1;     // first message
    Job job = 2;
    CancelJob cancel = 3;
    Heartbeat heartbeat = 4;
  }
}

message Job {
  string job_id = 1; // "<task_id>/<phase>/<spec digest>"; opaque to connectors
  string task_id = 2;
  oneof spec {
    PrepareSpec prepare = 10;
    PlanSpec plan = 11;
    ExecuteSpec execute = 12;
    VerifySpec verify = 13;
    PublishSpec publish = 14;
    ReleaseSpec release = 15;
  }
}

message FinishJobRequest {
  string job_id = 1;
  oneof outcome {
    JobResult completed = 2;
    JobError failed = 3;
    Cancelled cancelled = 4;
  }
  optional uint64 last_seq = 5; // the last event seq it reported; absent if none
}
```

A verify that runs and fails is a `completed` verdict, not a `failed` job.

**The job id is the idempotency key `[proposed]`.** Nothing computes it until slice 2. cogmo computes `<spec digest>` as the SHA-256 of the spec's proto3 JSON (protobuf-es `toJson`, default options) in RFC 8785 canonical form: `sha256(canonicalJson(…))` from `src/util/canonical-json.ts`. Only cogmo computes it, and connectors treat the id as opaque, so the digest must only stay the same across cogmo's builds: the proto3 JSON mapping is specified, and no library promises that for the binary encoding. A re-sent job therefore keeps its key, and a different spec for the same task and phase gets a new one ([store-pattern.md](../.agents/rules/store-pattern.md#keyed-inserts) → key the request, not the slot).

**Connector rules**, which the contract suite (*Testing*) checks:

1. **Accept, then start.** The connector persists a job, calls `AcceptJob`, and starts the job only once that call succeeds. It retries a call that fails in transit. When the hub refuses `AcceptJob` with `NOT_FOUND`, because the job has ended or is unknown, the connector drops the job unstarted.
2. **Reattach.** A `Job` whose `job_id` it holds is not new work. It re-sends `FinishJob` if the job has ended, and otherwise keeps reporting from where it was. It may forget a job once cogmo has acknowledged its `FinishJob`, or answered it `NOT_FOUND`; an id it no longer holds is new work.
3. **Conflict.** A `Job` for a task and phase it holds under another running `job_id` fails with `JOB_CONFLICT`.
4. **Restarts.** It keeps persisted jobs across its own restarts and lists them in `held_job_ids`, and lists the tasks whose workspaces it holds in `held_task_ids`. An accepted job it cannot recover is left out, and cogmo reads it as lost.
5. **Not awaited.** It stops a held job that `awaited_job_ids` omits, or whose `AcceptJob` or report comes back `NOT_FOUND`, and keeps that job's workspace until `release`.
6. **Reports.** `seq` rises strictly from 1, and a retried report re-sends the same `seq`. Each request stays under the 4 MiB limit: a larger report is split across calls, a single event stays far below the limit, and a plan that would not fit is truncated. The connector calls `FinishJob` only once every report for the job has been acknowledged, and passes the last `seq` it sent.
7. **Cancel.** Cancelling is cooperative: it answers with `FinishJob(cancelled)`, or with the job's real outcome if that came first.
8. **Workspaces.** `prepare` adopts an existing workspace for the task on `work_branch`. `release` stops the task's running job first, is idempotent, succeeds for a task it never prepared, and keeps the workspace when the salvage push fails. After a `kept` or failed release, the connector stops listing the task in `held_task_ids`, and the workspace becomes the operator's.
9. **Liveness.** It reconnects when its stream has carried no message for 90 s, which is three missed `Heartbeat`s.
10. **Unknown values.** It ignores a `ConnectResponse` case it does not know. A `Job` whose spec case or `agent` it does not support is accepted, then finished `failed` with `UNSUPPORTED`.

**Auth.** Each call carries `authorization: Bearer <token>`.
- `cogmo connector add <name> --kind coding` mints a 32-byte token, prints it once and stores its SHA-256, as `web_sessions` does. `rotate` replaces the token. `revoke` moves the connector to `revoked`, and tasks running on it lose their jobs; slice 2 makes it refuse while a repo points at the connector. `list` shows the connectors.
- Each call checks its token against the hub's cache of active connectors. A 30 s hub timer refreshes the cache from the table, as does a token the cache does not recognise (at most once every 5 s), so a new token works within seconds. The timer also ends each session whose token is no longer active, so a revoke or rotate normally ends it within 30 s. A call that needs a refresh joins the one in flight, waiting at most until 5 s after it started, and an unknown token gets `UNAVAILABLE` while the last refresh failed. The hub runs at most one timer refresh at a time. Once three refreshes in a row have failed or stalled (90 s since the last good load started), the cache fails closed: every call gets `UNAVAILABLE`, and within 5 s every session ends. So a revoked token's session normally ends within 95 s even when the table can't be read. `[residual]` That is no hard limit: a refresh a call asked for renews the cache without checking open sessions, so if the timer's own refreshes then stall, the 90 s count from that load. The stream closes when the session ends, or 2 s later, reset, if its peer has stopped reading.
- A job belongs to the connector it was dispatched to. A call naming another connector's job fails with `PERMISSION_DENIED`, and one naming a job this process does not know fails with `NOT_FOUND`.

**Serving.** cogmo serves plaintext HTTP/2 (h2c) on `CONNECTOR_HOST`:`CONNECTOR_PORT`. When `CONNECTOR_PORT` is unset, no server starts; slice 2 adds a boot warning when a repo points at a connector. `CONNECTOR_HOST` defaults to `0.0.0.0`, the container convention `WEB_HOST` follows ([web-ui.md](web-ui.md) → Auth and bind). As there, the boundary is the publish layer: the token crosses h2c in cleartext, so the port is published on host loopback, or reached through a tailnet or a TLS proxy. A bare-metal run with no such layer sets `CONNECTOR_HOST=127.0.0.1`. cogmo sends a `Heartbeat` down the stream every 30 s, which proves the stream alive end to end, since a proxy answers HTTP/2 pings for its own hop. Both sides also send HTTP/2 keepalive pings; cogmo pings every 30 s and closes a connection that has not answered within 20 s. On shutdown the connector server closes after the Temporal worker stops, so an activity that finishes inside the worker's grace still receives its `FinishJob`.

When cogmo ends a session, nothing more is sent on it, and the stream closes with a status that says why: `ABORTED` when a newer session for the connector replaced it, `UNAUTHENTICATED` when its token was rotated or revoked, and `UNAVAILABLE` on shutdown or a stale cache. A stream that has not closed 2 s after its session ended, because its peer stopped reading, is reset. Closing the server destroys any connection whose streams are still open after 2 s. A heartbeat is skipped while other messages wait to be sent, so a stream its peer has stopped reading queues nothing more than its jobs.

## Data model `[proposed]`

The `connectors` table is built. The other rows are slice 2.

| Table / column | Shape | Why |
|-|-|-|
| `connectors` | `id`; `name TEXT NOT NULL`, unique among `active` rows; `kind connector_kind NOT NULL` (`coding`); `status connector_status NOT NULL` (`active`, `revoked`); `token_hash TEXT NOT NULL UNIQUE`; `revoked_at TIMESTAMPTZ`, set exactly when `revoked` (CHECK); `created_at` | Registry and auth. A revoked row stays, so the tasks that ran on it keep their foreign key, and its name can be added again. Whether a connector is connected is process memory, not a column. |
| `coding_repos.connector_id` | `uuid` FK → `connectors.id`, nullable, `ON DELETE RESTRICT` | Null runs the repo's tasks in the built-in sandbox. |
| `coding_tasks.connector_id` | `uuid` FK → `connectors.id`, nullable, `ON DELETE RESTRICT` | Copied from the repo at insert, so repointing a repo never moves a running task. |
| `coding_tasks.session_id` | unchanged column | Holds `PlanResult.agent_session_id`, which execute passes back as `ExecuteSpec.agent_session_id`. |
| `WorktreeAssignmentSchema` | new variant `{ type: "connector", branch }` | The work branch. The workspace path is the connector's. |
| `chk_coding_tasks_connector_no_container` | `connector_id IS NULL OR container_id IS NULL` | A connector task has no cogmo container. |
| `chk_coding_tasks_connector_assignment` | `worktree_assignment IS NULL OR ((connector_id IS NOT NULL) = (worktree_assignment->>'type' = 'connector'))` | The variant follows where the task runs. |

The module is `src/connector/`: the gRPC server, auth, the session hub, and the `connectors` store. It is a transport edge in the AGENTS.md sense. The coding stages will depend on a port in `src/agent/coding/connector-jobs.ts`. The hub implements it, and boot wires the two together in slice 2. The port takes the `Job` a stage builds, whose spec the job id digests, and returns plain, readonly, frozen values, which the hub translates from the wire messages (`src/connector/translate.ts`). They can hold text (a plan, an output tail, an error message), so an activity writes that to the task row and returns ids and verdicts only ([temporal.md](../.agents/rules/temporal.md) → Activities):

```ts
interface ConnectorJobs {
  run(connectorId: string, job: Job, handlers: { onEvent(event: JobReport): void }): Promise<Result<JobOutcome, JobRunError>>;
}
type JobOutcome =
  | { kind: "completed"; result: JobCompletion }       // one variant per phase, checked against the spec
  | { kind: "failed"; code: JobFailureCode; message: string }
  | { kind: "cancelled" };
type JobRunError =
  | { kind: "unavailable" }
  | { kind: "lost" }
  | { kind: "timed_out"; cap: "total" | "idle" | "token_budget" }
  | { kind: "invalid_result"; message: string };      // a result that doesn't fit the job's spec
```

`JobFailureCode` names each `JobErrorCode`, plus `unknown` for a code this build does not know. `JobReport` is a text delta, a tool call, a tool result or the usage so far; an event of a kind this build does not know is skipped, though its `seq` counts.

`run` on a `job_id` the hub already holds sends nothing new. An id in flight joins the existing wait, and an id that ended `completed`, `failed` or `cancelled` returns the stored outcome. Only an id that ended in a `JobRunError` is dispatched again. The hub keeps its own copy of each `Job`, so a caller changing one after dispatch changes nothing.

## Jobs `[proposed]`

The state machine, the caps, the lease and the token budget are built (`src/connector/hub.ts`, `caps.ts`). The held tasks and the release sweep are slice 2: the server ignores `held_task_ids` until then.

The unit is the job, keyed on `job_id`, which carries the task's id and so is unique across connectors. The hub records the connector's id with it and refuses another's. The connector owns the job's durable state (rule 4). cogmo's view of the job lives in process memory. It sits inside one activity's execution, which has one attempt, so a process that loses a job also loses the activity, and the run records `run_terminated` and takes its exit. No row would outlive the activity that reads it. The durable outcome is the `coding_tasks` row.

```text
dispatched ──► accepted ──► completed | failed | cancelled | invalid_result
    │              ├──────► lost
    │              └──────► timed_out
    ├──────────────────────► completed | failed | cancelled | invalid_result
    ├──────────────────────► unavailable
    └──────────────────────► timed_out
```

| Transition | Trigger | Guard and effect |
|-|-|-|
| → `dispatched` | a stage's activity calls `run` | sent on the connector's session, now or when one opens |
| `dispatched → dispatched` | a new session whose `held_job_ids` omit the job | sent again: never persisted, so never started (rule 1) |
| `dispatched → dispatched` | a new session whose `held_job_ids` name the job | not sent again; the connector's retried `AcceptJob` moves it on |
| `dispatched → accepted` | `AcceptJob` | — |
| `dispatched / accepted → accepted` | `ReportEvents` (on `dispatched` it implies acceptance) | events with a new `seq` go to `onEvent`; resets the idle cap |
| `timed_out / lost / unavailable / invalid_result → dispatched` | `run` on the same id | — |
| `dispatched / accepted → completed / failed / cancelled` | `FinishJob` (on `dispatched` it implies acceptance) | the first one wins; a `last_seq` beyond the events received is logged as a gap |
| `dispatched / accepted → invalid_result` | `FinishJob(completed)` whose result case does not match the job's spec, or misses the outcome it must carry (a verify verdict's or a release's) | the call gets `INVALID_ARGUMENT` |
| unchanged | `FinishJob` with no outcome | the call gets `INVALID_ARGUMENT` |
| `dispatched → unavailable` | no session accepts it within `CONNECTOR_LEASE_SECONDS` (default 120) of its dispatch | a reconnect does not restart the lease |
| `accepted → lost` | no session holding the job opened within the lease of its session closing, or of an acceptance (`AcceptJob`, or the `ReportEvents` that implies it) that arrived with none open; or a new session's `held_job_ids` omitted it | — |
| `dispatched / accepted → timed_out` | the job kind's total or idle cap, or a report whose usage passes the turn's `token_budget` | `CancelJob` sent when a session is open; on the budget, the job ends before the report's handlers run, and the report is still delivered to them |
| any terminal state | a late `FinishJob` or `ReportEvents` | acknowledged and dropped; the hub keeps the id until a `release` of the task ends `completed` or `failed`, and keeps that release's id, so a retried `FinishJob` is acknowledged and a repeated `run` returns the outcome. That last entry is kept for the life of the process, one per task (`todo.md`, slice 2) |
| any terminal state | a late `AcceptJob` | refused with `NOT_FOUND`; the connector drops the job unstarted (rule 1) |

| Job | Total cap | Idle cap |
|-|-|-|
| `prepare` | 10 min | — |
| `plan`, `execute` | 30 min, the CLI session's cap | 5 min without a report |
| `verify` | the repo's `verify_timeout_seconds` + 60 s, at most a Node timer's maximum (about 24.8 days) | — |
| `publish` | 5 min | — |
| `release` | 10 min | — |

A job run again after `timed_out` keeps its `job_id`, so a connector that still holds it goes on reporting if it never got the cancel, or re-sends its recorded outcome (rule 2), usually `cancelled`, and that sticks. One run again after `invalid_result` gets the same bad result back, so the release sweep could loop on it. Slice 2 settles this first (`todo.md`).

The connector enforces `token_budget` inside the turn. The hub also cancels a turn whose reported input and output tokens together pass it, which resolves `timed_out` with `cap: "token_budget"`. `Usage.input_tokens` counts input not read from or written to the prompt cache, as the Claude CLI's `result.usage.input_tokens` does, so both paths store the same figures. An absent budget is none, and an absent count adds nothing.

**Session.** A session is one open `Connect` stream. When it closes, its accepted jobs wait out the lease for a new session. A new `Connect` by the same connector (its row's id, so not one re-added under a revoked name) replaces the old session and closes its stream; its `held_job_ids` decide which jobs carry over.

**Release converges.** A workspace is freed by the first of these:
- the stage that ends the task dispatches `release`;
- when a session opens, the session's held tasks are released if they are terminal;
- every 10 minutes, the session's held tasks are released if they have become terminal.

The session's held tasks are its `held_task_ids` plus the tasks it prepared since. The use case `release-ended-workspaces.ts` in `src/agent/coding/` reads their status, picks the salvage ref and dispatches through `ConnectorJobs`; the hub calls it on connect and on its timer, wired by boot. A held task with no row is released too. One that belongs to another connector is released once it is terminal, and until then only dropped from the held set. The salvage ref is `refs/cogmo-wip/<task-id>` unless the task reached `pr_open`.

A release's result is logged, like the sandbox path's teardown result, and never becomes a `TaskFailure`. The hub updates the held set on every release result, whichever path dispatched it. A `removed_clean` or `salvaged_and_removed` outcome drops the task. A `kept` outcome or a failed release also drops the task from the held set, and the connector stops listing it (rule 8): the workspace is the operator's, as `wip_push_failed_kept` is on the sandbox path, and nothing retries it. A release that resolves with a hub error, `invalid_result` included, stays held and is dispatched again at the next connect or sweep.

## Coding on a connector `[proposed]`

Nothing in this section is built.

The `coding_tasks` state machine and its claims are unchanged, along with the plan gate, the progress stream, `openPullRequest`, the failure channel and `reconcileCodingRun` ([coding-delegation.md](coding-delegation.md)). When `connector_id` is set, the activities that touch the execution environment change. The workspace lives on the connector from `prepare` to `release`, so plan, execute and verify share it.

| Sandbox activities | On a connector |
|-|-|
| the plan run's `checkTaskCredentials`, `allocateTaskWorktree`, `ensureTaskImage` and `createTaskSandbox` | one activity writes the `connector` assignment (the branch is `cogmo/<taskId>`), then dispatches `prepare`. Only the plan run prepares. |
| the execute run's `tryResumeTaskSandbox`, and the execute and verify runs' `checkTaskCredentials`, `ensureTaskImage` and `createTaskSandbox` | none; they find the workspace by task id |
| `runPlanSession` | dispatches `plan`. Text deltas go to the plan stream; the activity writes the result's plan to `plan` and its `agent_session_id` to `session_id`. |
| `runExecuteSession` | dispatches `execute` with `session_id` as its `agent_session_id`; text deltas and tool calls go to the progress stream; the activity writes the result's usage |
| `handOffToVerify` | the transition and the owed `coding/task/cli-done`, with no containers to remove |
| `runVerify` | dispatches `verify` |
| `publishTree` | dispatches `publish` to `cogmo/<taskId>`; `branchSha` comes from the result |
| `stageTree` | open; see below |
| `releaseVerifySandbox` | none |
| `openPullRequest`, `recordPrOpened`, the other transitions and owed events | unchanged; verify resolves the GitHub identity for `openPullRequest`, and for the skills repo's `runPresubmit`, which stays between the push and the PR and fetches the branch itself |
| the exit's `releaseTaskSandbox` and `teardownTaskWorktree` | one activity dispatches `release` |

**Open: the install step and fix passes.** On the sandbox path verify is three container sessions: `stageTree` runs the repo's `verify_install_command`, if it has one, and commits the tree; the suite runs without credentials, and without a network when there was an install command; `publishTree` pushes. An install that exits 75 is repeated after waits of 2 minutes to 2 hours. After the last wait it fails `install_unavailable`, and one that exits 78 fails `install_failed` at once. Any other failed install, a failed suite or a refused pre-submit goes back to the author for a fix pass while one is left, which is a fresh agent session; the same tip refused again under the same release fails at once ([coding-delegation.md](coding-delegation.md)). `VerifySpec` carries one command and a timeout, so the contract has no place for the install command, for its retries, for fix passes, or for the promise that the suite sees no credentials, and `ExecuteSpec` can only resume the plan's session. Settle that before slice 2.

Each dispatch is an activity of its own, since workflow code does no I/O. Before the exit, a dispatch heartbeats, watches the task row and has one attempt, as the session activities do. A job does not survive a cogmo restart: the next process has no record of it, so a second attempt would find the job stopped (rule 5), or run it twice on a connector that has forgotten it (rule 2).

**Failure reasons.** `coding_task_failure_reason` gains four values: `connector_unavailable`, `connector_job_lost`, `connector_job_timed_out` and `connector_job_failed`. Every reason ends the task, as every coding failure reason does. `connector_unavailable` and `auth_failed` are pause-class failures, so they belong to the pausing-state follow-up in coding-delegation.md → Failure reasons. The table maps every job's outcome except `release`'s, which is only logged.

| Outcome | Reason | Detail |
|-|-|-|
| `unavailable` | `connector_unavailable` | connector name and lease |
| `lost` | `connector_job_lost` | job id |
| `timed_out` | `connector_job_timed_out` | job kind and cap |
| `AGENT_FAILED` | `cli_exit_error` | the connector's message |
| `NO_PLAN` | `no_plan_produced` | — |
| `BRANCH_CONFLICT`, `PUSH_AUTH_FAILED`, `PUSH_FAILED` | `branch_conflict`, `auth_failed`, `push_failed` | the connector's message |
| `SESSION_LOST`, `WORKSPACE_FAILED`, `JOB_CONFLICT`, `UNSUPPORTED`, `UNSPECIFIED`, and `unknown` | `connector_job_failed` | code and message |
| `cancelled` that the hub did not request | `connector_job_failed` | "cancelled by the connector" |
| verify verdict, with no fix pass left | `verify_failed` / `verify_timed_out` | the exit code or the timeout, and the output tail (at most 8 KiB) |
| `invalid_result` | `connector_job_failed` | the hub's message |

**Failure modes.**

| Crash point or race | State left | Why safe, or the residual |
|-|-|-|
| The stream drops mid-job, and the connector reconnects within the lease | job `accepted` | `held_job_ids` carries it over; reports resume and re-sent `seq`s are dropped (rules 2, 6) |
| The stream drops after cogmo wrote a `Job` and before `AcceptJob` | job `dispatched` | sent again on the next session if the connector had not persisted it; otherwise the connector's retried `AcceptJob` takes it (rule 1) |
| `AcceptJob` reaches cogmo after the job ended (`timed_out`, `unavailable`) | job unchanged | refused with `NOT_FOUND`; the connector drops it unstarted (rule 1) |
| `FinishJob` overtakes an in-flight report | job terminal | a conforming connector cannot do this (rule 6). Otherwise the events past the hub's last `seq` are logged as a gap and the outcome stands. |
| The connector restarts and has lost an accepted job | task `failed`, `connector_job_lost` | rule 4 |
| The connector lost the plan's agent session before execute (a restart or archive while the task waited at the gate) | task `failed`, `connector_job_failed` (`SESSION_LOST`) | the execute job reports it |
| The connector stays away past the lease | task `failed`, `connector_job_lost` or `connector_unavailable` | its workspace is released when it next connects |
| A unary call's response is lost | unchanged | the connector retries; every unary call is idempotent |
| `FinishJob` arrives after the stage gave up (`timed_out`, `lost`) | task `failed` | acknowledged and dropped; the failure exit's `release` stops the job first (rule 8) |
| The in-run `release` and the sweep dispatch the same release | one release | the same `job_id` joins the wait or returns the stored outcome; rule 8 makes a second connector-side release a no-op |
| cogmo stops mid-job, by a crash or a deploy | task `failed`, `run_terminated` | the activity is cancelled when the worker's grace runs out, or its heartbeat times out after a crash. The workflow goes on in the next process: it records the failure, and its exit dispatches `release`. The restarted hub awaits nothing, so the connector stops the job (rule 5). While the connector is away, the sweep is the fallback for the release. A CLI session in flight across a deploy ends the same way. |
| A dispatch activity's result is lost | task `failed`, `run_terminated` | with one attempt, nothing dispatches the job again, and the run takes its exit |
| Cancel during a job | task `cancelled` | the dispatching activity's watch of the row sees it within 10 s and ends the run's wait, and the exit's `release` stops the job (rule 8). If no run is there to see it, the sweep releases the workspace within 10 minutes. **Residual:** `ConnectorJobs.run` takes no signal, so the hub's own wait can't be aborted (`todo.md`: `CancelJob` on Cancel) |
| Cancel during `publish` | task `cancelled` | **Residual:** `cogmo/<taskId>` may already be on the remote, as on the sandbox path |
| Cancel at `awaiting_approval` or `pending_verify` | task `cancelled` | the sweep releases the workspace within 10 minutes |
| The connector is revoked mid-job | task `failed`, `connector_job_lost` | the session normally ends within 30 s (*Wire contract → Auth*) and the token is refused, so the lease runs out |
| The token is rotated mid-job | job `accepted`, if the connector reconnects with the new token within the lease | otherwise as revoked |
| Two connector processes under one name | the newer session | each `Connect` replaces the other's session, and jobs missing from the newer `held_job_ids` are lost. **Residual:** two live processes flap until one stops |
| A call names another connector's job | unchanged | `PERMISSION_DENIED` |

## Paseo connector `[research]`

`connectors/paseo/` is a TypeScript workspace member in cogmo's release, running on the Paseo host. It maps jobs onto `@getpaseo/client`, and runs `verify`, `publish` and the salvage push itself in the worktree, so it gets exit codes and uses the host's git credentials. Its config (cogmo URL and token, Paseo URL and password, a local checkout for each remote, and the Paseo provider for each `agent` a `PlanSpec` or `ExecuteSpec` names) is the operator's.

| Job | Paseo |
|-|-|
| `prepare` | fetch the mapped checkout, then `workspaces.create({ source: { kind: "worktree", action: "branch-off", ... } })`, or adopt the existing one |
| `plan` | `agents.create({ config: { modeId: "plan" }, idempotencyKey: job_id, labels: { cogmoTaskId } })`; timeline events map onto `JobEvent`s; the agent id is the session handle |
| `execute` | approve the plan request, or switch to `bypassPermissions` and send the execute prompt |
| `verify`, `publish` | the connector's own process, in the worktree |
| `release` | stop the agent, salvage, then archive the agent and the workspace |

Check in a spike before building:
- How a plan-mode turn ends: idle, or a `permission` request whose kind is `plan`.
- How `idempotencyKey` and a caller-chosen `agentId` behave across a client reconnect.
- Whether the public API can switch modes. The SDK handle offers only `sessionMode` on `send`, and `setAgentMode` sits in `./internal/daemon-client`.
- Whether agents survive a daemon restart, which rule 4 depends on.

## Channel connectors `[proposed]`

A channel connector exposes the per-channel `Transport` from [operator-facade.md](operator-facade.md) on the same session, with its messages in `channel.proto`. Inbound messages arrive as a unary `Receive`, idempotent on the platform's message id; deliveries and edits go down the `Connect` stream, as `ConnectResponse` cases of their own rather than a reused `Job`, whose `task_id` and specs are coding's. Its design follows that doc's split slice.

## Testing `[proposed]`

The unit tier is built, apart from the mapping onto `TaskFailure`s. The rest comes with its slice.

- **Unit:** the hub and server over `createRouterTransport` with a fake connector. Cover a matrix of the ten rules, the transition table, the caps, lease expiry, a session replaced under one name, revoke and rotate, and the mapping onto `TaskFailure`s.
- **Contract suite:** a TypeScript kit that drives any connector over gRPC through the ten rules. The Paseo connector runs it in CI.
- **Integration:** one coding task end to end against the fake connector, over a real h2c socket bound to port 0.
- **Paseo connector:** against the official Paseo image (a `dev/containers.ts` factory), with the Claude provider's `ANTHROPIC_BASE_URL` pointed at llmock. Whether replay holds across Paseo's provider launch is a spike item.

## Slices `[proposed]`

1. **Built:** the contract and its CI checks, `src/connector/`, `cogmo connector add | rotate | revoke | list`, and the unit tier.
2. Coding on a connector: the columns, the CHECKs and the assignment variant; `revoke` refusing while a repo points at the connector; the dispatching activities; the four reasons; the session's held tasks and the release sweep; the integration test. Docs: `coding-delegation.md`'s schema block, activity table and failure-reason table.
3. The Paseo spike, then `connectors/paseo`, the contract suite, and the protovalidate annotations.
4. Channel connectors, after operator-facade slice 3.

## Open questions

- Should the Paseo connector ship as a subcommand of the cogmo image (`cogmo connector run paseo`), or as its own image?
- `PlanSpec.agent` and `ExecuteSpec.agent` carry `coding_tasks.backend` (`claude`, `codex`). Should a repo be able to name a model too, or is that the connector's config?
