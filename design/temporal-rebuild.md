# Rebuilding from an Empty Temporal `[proposed]`

Temporal's databases are not backed up. When they are lost, or when cogmo's database is restored from a backup and Temporal is ahead of it, the operator gives Temporal an empty start and runs `cogmo temporal rebuild`; the next `serve` re-arms the work from Postgres.

The rebuild is a second kind of [cutover](orchestration-temporal.md#cutover-proposed): the same table, runner, steps and place in the boot. The owner decided to build it before the major ships (2026-12-22). It assumes the stage on Temporal ([stage-workflow.md → Build order](stage-workflow.md#build-order) item 4). Paths are relative to `apps/server/src/`.

## Decision

- **One mechanism.** An `orchestration_cutovers` row says "this database's work was handed to this Temporal namespace". The move from Inngest is the first row, each rebuild another.
- **Keyed on the namespace's id.** The server mints it at registration (`Id: uuid.NewString()`, [`namespace_handler.go`, v1.32.2](https://github.com/temporalio/temporal/blob/v1.32.2/service/frontend/namespace_handler.go)) and `describeNamespace` returns it as `namespaceInfo.id`. A namespace created again under the same name has another id, so the boot can tell an empty Temporal from the one it knows.
- **`serve` refuses a namespace it wasn't handed to.** It doesn't rebuild by itself: a wrong `TEMPORAL_ADDRESS` or `TEMPORAL_NAMESPACE` looks the same as a lost Temporal ([Open questions](#open-questions) 1).
- **The command records, the boot re-arms.** The steps need the boot's sandbox, secrets and dispatcher, and must run while nothing is admitted, which the boot already guarantees.
- **Temporal is never restored from a dump.** A dump keeps the namespace's id, so nothing detects it, and its workflows resume at positions Postgres has passed.

## The unit

One handover, `orchestration_cutovers`, durable id `namespace_id`.

| Column | Type | Change |
|-|-|-|
| `kind` | pgEnum `cutover_kind`, NOT NULL | `+ 'temporal_rebuild'` |
| `status` | pgEnum `cutover_status`, NOT NULL | `+ 'superseded'` |
| `namespace_id` | text NOT NULL | New. The id Temporal gave the namespace |

```sql
UNIQUE (namespace_id)                                                        -- a namespace is handed to once
CREATE UNIQUE INDEX uq_orchestration_cutovers_inngest ON orchestration_cutovers (kind)
  WHERE kind = 'inngest_to_temporal';                                        -- replaces UNIQUE (kind)
CREATE UNIQUE INDEX uq_orchestration_cutovers_current ON orchestration_cutovers ((true))
  WHERE status IN ('rearming', 'done');                                      -- one current row
```

The predicates name no added enum value, so one migration holds everything. No release has the table, so `namespace_id` needs no backfill: an upgrade creates the table and alters it empty. The migration fails on a train build's database that holds a row.

`turns:open` reads its cutover by `kind = 'inngest_to_temporal'` ([liveness.md](liveness.md#open-turns-confirmed)) and keeps doing so. A row a rebuild leaves waiting past its bound therefore warns `stale`, which is how the operator finds it.

## States

```mermaid
stateDiagram-v2
  [*] --> rearming: first boot, or cogmo temporal rebuild
  rearming --> rearming: a boot after a crash
  rearming --> done: the boot, every step returned
  rearming --> superseded: a rebuild onto another namespace
  done --> superseded: a rebuild onto another namespace
```

The **current** row is the one in `rearming` or `done`. N is the namespace the process is connected to.

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `rearming` (`inngest_to_temporal`) | The boot | The table is empty | The row, `namespace_id = N`: the keyed insert |
| — | `rearming` (`temporal_rebuild`) | `cogmo temporal rebuild` | A current row exists and names another namespace; no row names N; N is empty and unpolled ([The command](#the-command)) | In one transaction: the current row `superseded`, `WHERE id = $1 AND status IN ('rearming', 'done')`; the new row, `ON CONFLICT (namespace_id)` |
| `rearming` | `rearming` | The boot | The current row names N | The steps again |
| `rearming` | `done` | The boot, once the steps return | `WHERE id = $1 AND status = 'rearming'` | `status` |

Every transition runs under the bootstrap lock. Any other is illegal; `superseded` is terminal, so a namespace once left is never used again.

**What the boot does**, read once with the Temporal check, before the sandbox stage, and again under the lock before the steps:

| Current row | The boot |
|-|-|
| None, table empty | Inserts the cutover's row and re-arms: an upgrade or a fresh install |
| Names N, `rearming` | Re-arms |
| Names N, `done` | Starts |
| Names another namespace | Refuses, before anything is sent: `this Temporal namespace is not the one this database's work was handed to`, with both ids, then the two causes: the address or namespace is wrong, or Temporal was created again and needs `cogmo temporal rebuild` |

A one-shot command that publishes to Temporal (`withPublisher`) refuses the last case the same way, so it can't start a workflow in a namespace waiting for its rebuild.

## The steps

Both kinds run one list. Every step reads rows created before the cutover row, and what it finds in a cutover from Inngest is what it finds today.

| # | Step | Re-arm | On the cutover from Inngest |
|-|-|-|-|
| 1 | **Held chat turns** (`turns` `open` or `paused`, `batch_source <> 'pipeline'`) | `abandonTurn`, as the reconciler does: `failed` `abandoned`, no cooldown, and the owed `turn-settled-<turnId>` wake, which admits the turn's own and deferred rows | None exist |
| 2 | **Idle timers** | `response/ready`, `response-ready-<messageId>` | Unchanged |
| 3 | **Waiting inbounds** | `inbound/arrived` for each conversation's newest, `inbound-arrived-<inboundId>` | Unchanged |
| 4 | **Scheduled fires** still `owed` | `agent/scheduled-task.fire`, `<taskId>:<slot>`, recorded owed; admission skips an expired one | None exist |
| 5 | **Parked gates** | `gate(w)` → `gate(w + 1)` with its owed `pipeline/gate.pending`, where w is the waiter the step read, unless `owed_events` already holds waiter w's event | w is 0, the migration's, with no owed event |
| 6 | **Coding tasks** | By status ([coding-delegation.md → Cutover re-arm](coding-delegation.md#cutover-re-arm)) | Unchanged |
| 7 | **Running stages** | By phase, below | Every run is `none` |

After `done` come the owed-event relay, the channels, the Schedules' reconcile and the worker, in today's order.

**Order.** No worker runs until `done`, so only the order of signals to one window matters: idle before inbound, so an inbound newer than the reply cancels its timer. Turns go first so that a rebuild that dies early has freed the conversations. The rest is independent.

**Bounds.** The cutover keeps its loss policy: an hour before the stop for inbounds, the idle timeout for replies, and at most 24 hours. Its stop is the newest message before the row, which is wrong for a rebuild: `serve` can accept messages for hours after Temporal is lost, and the hour would slide past what was waiting at the loss. So a rebuild uses the 24 hours alone for steps 2 and 3, and the runner passes each step its bound. The other steps have none. A message accepted during the outage has its `inbound/arrived` in `owed_events`, so the relay publishes it whatever its age.

**Step 7, stages.** A run in `running` is owed `pipeline/stage.due`:

| Phase | Event id | What the job does |
|-|-|-|
| `none` | The cursor's, `pipeline-stage-due-<runId>-<stageIndex>-<iteration>` | Opens the stage's turn, or parks a gate stage |
| `ended` | The cursor's | `finishStage`: a conversion that hadn't committed is billed again |
| `turn` T | The id in T's `execution_key`, after `pipeline-stage-runner:` | Continues T from its stored iterations |

A turn answers `opened` only to the workflow whose id is its `execution_key`; under the cursor's id, a turn opened by `cogmo pipeline resume` reads `held` for an hour and is then abandoned, which fails its run. The key holds the event id as it is: the longest is under 200 characters, so the dispatcher never hashes it (`flowWorkflowId`). A key that doesn't parse is a bug, and throws.

T also needs a transition of its own, **take over**, in the transaction that owes the event, unless `owed_events` already holds that id:

| From | To | Guard | Writes |
|-|-|-|-|
| `open`, `paused` | `open` | Behind the conversation write; the run in `turn` naming T | `pauses = pauses + 1`, `pause_reason = NULL`; T's `started` tool calls `settled` `unknown` |

- The generation moves because a lease is `10 × generation + attempt` ([turn-workflow.md → Units](turn-workflow.md#units)): a new execution's first attempt is 1, below or equal to the lost one's lease on an `open` iteration, which would read `stale` and fail the turn `internal`.
- A paused turn is opened because only the execution that paused a turn resumes it.
- A `started` call may have had its effect, and a new execution would run it again even where the tool is `once`.

Chat turns are abandoned, not taken over: what is lost is one answer's progress, not a run's finished stages, and a chat turn's execution key can be hashed, so its event can't be read back from it.

### What else recovers

| Lost with Temporal | Recovers through |
|-|-|
| Events recorded and not published | The relay |
| A settlement wake | The reconciler, which treats an unknown owner as closed after 15 minutes and re-drives it once |
| **An `owed` reply delivery** | The reconciler, changed: it leaves an unknown owner today. Its scan reads only rows younger than the namespace's retention, and Temporal knows the owner of each of those unless it lost it, so an unknown owner past the 15-minute grace is treated as closed, and the reply is sent |
| Boundary holds; skill runs | `boundary-janitor`; `skill-runs-sweeper` |
| Schedules and cron ticks | The Schedules' reconcile at boot; the tickers read due rows |
| Observer fires | The conversation's next idle timer |

A step can't send the deliveries itself: the channels start after `done`.

## The command

`cogmo temporal rebuild`, run while `serve` is stopped, right after the namespace is created. It takes no option and sends nothing. It reads the namespace's id, checks in this order under the bootstrap lock, and writes one row:

| Finding | Answer | Exit |
|-|-|-|
| Temporal unreachable, or no such namespace | The boot check's message | 1 |
| No row at all | Refused: nothing was handed over yet; start `serve` | 1 |
| The current row names N, `rearming` | `already recorded; start serve` | 0 |
| The current row names N, `done` | Refused: this namespace holds this database's live work. If the database was restored from a backup, or Temporal's state is not trusted, create the namespace again first ([Procedure](#procedure)) | 1 |
| A `superseded` row names N | Refused: this namespace was left by an earlier rebuild; create it again | 1 |
| A worker polled cogmo's task queue in N | Refused: a `cogmo serve` is running; stop it, create the namespace again | 1 |
| N holds any workflow or Schedule | Refused, with the counts: another deployment's namespace, or one that has taken work | 1 |
| Otherwise | The row; prints the counts below and `start serve to re-arm` | 0 |

The counts come from the steps' own queries, so the operator sees the size of it: turns to abandon, conversations to wake, timers, fires, gates, tasks by outcome, stages. Ids and counts only, here and in the boot's `cutover re-arm done` line, which gains the kind.

- **Harm it prevents.** A re-arm beside live workflows would abandon turns that are running and answer their messages twice; that is why `done` and a non-empty namespace refuse, and there is no `--force`.
- **Emptiness** needs two reads, `countWorkflowExecutions` with no filter and a Schedule list, since a plain count leaves Schedules' own workflows out (`converter.go`, v1.32.2, filters on `TemporalNamespaceDivision`). It is checked only at the insert. Visibility "can briefly return stale results" ([docs](https://docs.temporal.io/visibility)): residual, a workflow started seconds before the command goes unseen.
- **Pollers** are from `describeTaskQueue`, which remembers one for 5 minutes (`matching.PollerHistoryTTL`). A `serve` that lost its connection may not show, so the procedure still says to stop it.

## Failure modes

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| The command dies before its commit | The old current row | Nothing happened; run it again |
| The command commits, its output is lost | `rearming` on N | Run again: `already recorded`. `serve` re-arms either way |
| Two commands at once | One row | The second waits on the lock, then reads `rearming` |
| `serve` boots on an empty Temporal, no rebuild | Refused, nothing written or sent | The message names the command. A container that restarts on failure loops on it |
| The boot dies between steps, or inside one | `rearming`; some items re-armed | The next boot runs every step again. Turns: none held. Windows: the same ids land on the open window, and no worker has fired one. Gates and stages: the owed event is there, so nothing moves twice. Tasks: each status's guard. Dispatcher starts: `REJECT_DUPLICATE` |
| Every step returned, `done` not written | `rearming` | The same |
| A step is refused by the dispatcher | `rearming`, boot failed | A contract bug; the next release's boot re-arms |
| The lock's connection dies mid-re-arm, another boot finishes | `done` | This boot's move finds the row moved and fails the boot, as the cutover's does |
| Temporal is lost again during the re-arm, or after `done` | Current row on the old namespace | Create it, run the command: the old row is superseded and every step runs for the new namespace. A second loss of a stage turn takes it over once more |
| A rebuild supersedes a cutover still `rearming` | A `temporal_rebuild` row | The same steps with the wider bounds do the cutover's work |
| The rebuild runs against a Temporal that isn't empty | Refused | [The command](#the-command) |
| An old `serve` still runs, on a client that outlived the old namespace | Two processes | The poller check catches one that polls. Residual of any two `serve` processes ([cutover residuals](orchestration-temporal.md#cutover-residuals)), and its running turns are abandoned |
| Live traffic during the re-arm | — | None: channels, web UI, connectors, relay and worker start after `done`. Telegram holds updates for up to 24 hours ([Bot API](https://core.telegram.org/bots/api#getting-updates)); Direct and web clients get a connection error and retry |
| Temporal's databases restored from a dump | `done`, same namespace id | **Undetected.** Old workflows resume; Postgres's guards refuse most of what they write, not all of it. The procedure forbids it |
| cogmo's database restored, Temporal kept, `serve` started | `done`, same namespace id | **Undetected.** [Restored database](#a-restored-cogmo-database) says what it breaks; `cogmo temporal rebuild` refuses and says to create the namespace again |

**Cost.** One pass of queries over open work. It then bills one turn for each conversation with a held turn or a message waiting under 24 hours, one Observer run, usually finding nothing, for each conversation answered in the last 24 hours, and what each stage and task re-runs.

## What can happen twice, and what is lost

| Sent or done twice | When |
|-|-|
| A chat answer | The turn had streamed part or all of it: the user sees that, then a full answer. Tool calls run again; those with a key return the first's effect |
| A reply | It landed and its delivery row still read `owed`: the reconciler sends it again |
| A paused notice, a cooldown notice, a run's or task's failure notice | The first was sent and its record lost |
| A plan keyboard | Unapproved `user` tasks get a second; either tap approves once |
| Gate reminders | From the first again, with the full timeout |
| A stage iteration | The one in flight streams and bills again |

| Lost | Then |
|-|-|
| Work in a `planning`, `executing`, `verifying` or `pushed` coding task | `failed` `cutover_abandoned`, announced; its tree stays, and a `pushed` task's open PR is attached |
| A message waiting over 24 hours | `turns:open` warns; the next message or `cogmo turn wake <conversation-id>` |
| A gate tap accepted and not resolved; a gate's keyboard published and not posted | Its timeout, or a tap on a keyboard that is there |
| A skill cron fire its ticker had advanced and published | The next slot |
| An event published and not acted on whose row shows nothing owed: a task's failure notice, a skill deploy notice, a boundary prompt's edit | The row still says what happened |
| Workflow history | Rows, logs and traces |

`cutover_abandoned` keeps its name; its user-facing text changes from "The upgrade abandoned the run" to one true of both kinds.

## A restored cogmo database

**It needs nothing more from the mechanism than an empty Temporal first.** The empty start is required, not advised: ids derived from rows recur. After a restore the same run reaches `pipeline-stage-due-<runId>-…`, the same task `task-start-<taskId>`, the same schedule `<taskId>:<slot>`, and a Temporal that kept them refuses each for the 720 hours of retention (`REJECT_DUPLICATE`), silently: the run, the task or the fire never happens. Its open workflows would meanwhile write to rows that don't exist yet or read earlier states. Ids from UUIDv7 rows inserted after the restore don't recur.

The restored database carries the old namespace's row, so `serve` refuses the new namespace until the rebuild, and the rebuild re-arms the state as of the backup. What the operator accepts is the outside world being ahead of it:

| Already seen the future | After the rebuild |
|-|-|
| **Replies, notices** | Chats show messages cogmo has no record of. What was held, or waiting under 24 hours, at the backup is answered again; an `owed` delivery is sent again. A held turn has no age bound, so its message is answered however old the backup |
| **Older keyboards** | Gate and plan buttons name the run or task and not the message, so one posted after the backup works again once the restored run or task reaches that point, and decides on text the user may not have read. A button for a row that is gone answers as unknown |
| **Telegram's offset** | Kept by Telegram: updates confirmed since the backup are not redelivered, so those messages are lost. Unconfirmed ones arrive, up to 24 hours old |
| **Direct clients** | Reply positions restart from the backup's, and a client polls past its own last position, so it sees no reply until the feed catches up. It must poll from 0, or from its position at the backup |
| **Scheduled tasks, skill crons** | The latest slot since the backup fires again, subject to `lateness`; a one-off with `none` always does |
| **Sandbox containers** | The orphan pass removes those of an instance this database doesn't know; the re-arm removes a re-run task's |
| **Branches and PRs** | A task re-run from `queued`, an approval or a fix commits on its branch and pushes without force: over a branch that moved it fails `branch_conflict`; an open PR is adopted. A task or a merge since the backup is unknown to cogmo. Connector jobs have ids from the task, phase and spec, so a finished one returns its result |
| **Hindsight** | Ahead, and kept: facts of turns the database lost stay. A turn observed again replaces its own documents, whose ids come from the turn |
| **Object storage** | Objects newer than the backup are orphans, which nothing deletes. A row whose object was deleted since renders its placeholder |
| **The skills repo** | Restored from the same backup: the database records commits on its `main`. A remote mirror that is ahead reads `diverged` until the owner resolves it |
| **Access** | A client token, connector, web session or allowed user revoked since the backup is valid again, and a rotated provider key is the old one. The operator revokes and rotates again |

**Rows older than the bounds.** With a backup over 24 hours old, waiting messages and idle timers are all past the cap: the messages warn on `turns:open` and wait for the next arrival or `cogmo turn wake`; a conversation is observed after its next reply. Events still in the backup's `owed_events` are published whatever their age, and their guards decide. Gates, stages, tasks and held turns have no bound. Fires follow `lateness`.

**A backup from before the cutover** has no row: that is the [upgrade](orchestration-temporal.md#cutover-proposed) again, on an empty Temporal, with its guards. The command refuses it, and `serve` does it.

## Procedure

The wording the build adds to `deploy.md`.

**Under Temporal → Databases:**

> Don't back these databases up, and never restore them from a dump: cogmo rebuilds what they hold from its own database ([Losing Temporal's databases](#losing-temporals-databases)), and an old copy resumes work cogmo has already finished. Back up cogmo's database and the skills repo (`COGMO_SKILLS_PATH`) together.

**A section after Updating:**

> ### Losing Temporal's databases
>
> Use this when Temporal's databases are lost or damaged, and after [restoring cogmo's database](#restoring-cogmos-database).
>
> 1. Stop every `serve`.
> 2. Give Temporal an empty start. If it serves Cogmo alone, stop it, drop `temporal` and `temporal_visibility`, and set up the databases, server and namespace again ([Temporal](#temporal)). If other applications share it and it is healthy, delete only Cogmo's namespace (`temporal operator namespace delete`) and create it again.
> 3. Run `cogmo temporal rebuild` before any other command. It checks that the namespace is empty, records the rebuild, and prints what will be re-armed. It changes nothing else.
> 4. Start `serve`. It re-arms before it takes messages. Until step 3 is done, it refuses to start on a new namespace.
> 5. Confirm: the log has `cutover re-arm done` and `temporal worker running`, and a message is answered.
>
> If `serve` refuses the namespace and you did not recreate Temporal, check `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE` instead.
>
> Expect some repeats: an answer that was being written is written again, an undelivered reply is sent within about 20 minutes, a waiting plan or checkpoint starts its timers over. Coding tasks that were running fail and say so. A message that had waited over a day needs another message, or `cogmo turn wake <conversation-id>`.
>
> ### Restoring Cogmo's database
>
> 1. Stop every `serve`.
> 2. Restore the database and the skills repo from the same backup.
> 3. Follow [Losing Temporal's databases](#losing-temporals-databases) from step 2, even if Temporal is healthy: it remembers work the restored database has yet to do, and would refuse it as already done.
>
> Everything since the backup is gone from Cogmo and not from the world: sent messages, pushed branches and pull requests, and stored memories stay. Some work runs again, including the latest run of each schedule due since the backup and one-off tasks that already ran. Then:
>
> - Revoke again every client, connector, web session and user you revoked since the backup, and set again every key you rotated.
> - Tell each Direct client to poll replies from position 0.
> - Ignore approval buttons on messages sent since the backup; use the newest.

**In Subcommands:** `temporal rebuild` — Record that a new, empty Temporal namespace replaces the last one; the next `serve` re-arms unfinished work.

## Tests

| What | Tier |
|-|-|
| The indexes: one current row, one Inngest cutover, one row per namespace; the supersede and insert commit together | Unit, PGlite |
| The boot's four cases by current row; a refusal runs no step and starts nothing | Unit |
| Each row of the command's table, its exit code, and that a refusal writes nothing | Unit |
| `withPublisher` refuses a namespace not handed to, and publishes when the table is empty | Unit |
| Bounds: the cutover's as they are; a rebuild's 24 hours with messages accepted after the loss | Unit |
| Held chat turns: `open`, `paused` and with an interrupt request abandoned, wake owed, no cooldown; a pipeline turn untouched; a second run writes nothing | Unit, PGlite |
| Gates at waiter 0 and 3 move once; one with its event still owed stays; a second run writes nothing | Unit, PGlite |
| Stages in each phase, by the event id owed; a turn a resume opened keeps the resume's id; take over from `open` and `paused`, its `started` calls `unknown`; a second run writes nothing | Unit, PGlite |
| An iteration left `open` at attempt 3 is claimed by the new execution's first attempt | Unit, PGlite |
| Fires: an `owed` one recorded, an expired one skipped by admission | Unit, PGlite |
| The reconciler's delivery scan: an unknown owner kept inside the grace, sent past it, ignored past retention | Unit |
| End to end: a held chat turn, a stage turn mid-loop, a parked gate and an owed fire; a second namespace; `serve`'s boot refuses, the command records, the boot re-arms; each finishes once. Then the same with a boot killed between two steps | Integration, namespaces of its own |
| The restore: a database copied, work advanced, the copy put back on a new namespace; the recurring stage and fire ids run | Integration |
| Emptiness and pollers: a Schedule alone, a closed workflow alone, and a live worker each refuse | Integration |
| No planted message text in any history the rebuild starts | Integration |

## Build order

Each lands on `next-major` alone, after stage PR 4.

1. **Steps that can run again.** The seven steps and per-kind bounds in `agent/cutover/`, `take over` in the turn store, turn-workflow.md's transition row. Depends on PR 4, whose stage re-arm it extends. The cutover's behaviour is unchanged.
2. **The reconciler's owed deliveries.** The unknown owner past the grace, and turn-workflow.md's line. Independent of the rest.
3. **The rebuild.** The migration, the boot's check, the one-shot commands' check, the command, the integration tests, `deploy.md`, and orchestration-temporal.md's and data-model.md's rows. After 1 and 2. **Must be in the major**: once released, `namespace_id` would need a backfill, and `UNIQUE (kind)` a second migration.

Slice 7, Inngest's removal, neither needs nor blocks these. Both change `boot/temporal.ts` and `withPublisher`, so the later one adapts. Until slice 7, functions still on Inngest are outside a rebuild.

## Open questions

1. **What `serve` does on a namespace it wasn't handed to.** (a) Refuse and name the command. (b) Rebuild by itself when the namespace is empty: no operator step, but a mistyped address on an empty Temporal abandons live turns and fails running tasks, with the real workflows still open elsewhere. *Recommend (a)*. Reversible towards (b); (b)'s damage is not.
2. **Where a handover's identity lives.** (a) `namespace_id` on `orchestration_cutovers`, as above. (b) A table of its own for rebuilds, leaving the cutover's alone: two mechanisms, and the boot reads both. *Recommend (a)*. **Irreversible** once released: the columns, indexes and enum values.
3. **The command's name.** (a) `cogmo temporal rebuild`. (b) `cogmo orchestration rebuild`, which would outlive a change of engine. *Recommend (a)*: the operator has just recreated Temporal. **Irreversible** in practice: a documented CLI surface.
4. **Held stage turns.** (a) Take over, keeping the run and its finished stages. (b) Abandon them as chat turns: no new transition, but the run fails `stage_error` and the user starts the pipeline again from its first stage. *Recommend (a)*. Reversible.
5. **Messages waiting over 24 hours.** (a) Leave them, warned. (b) No bound for a rebuild: nothing waits unseen, and a restore from an old backup answers messages days late. *Recommend (a)*, the cutover's policy. Reversible; an answer sent is not.
6. **Schedules after a restore.** (a) Fire the latest slot since the backup again. (b) `--skip-missed`, which advances due tasks past now: no repeats, and a slot nobody ran is lost too. *Recommend (a)*; add (b) if a restore ever shows the need. Reversible.
7. **Detecting a restored database on a kept Temporal.** (a) Documentation only. (b) A boot counter kept in both Postgres and the namespace's `data` map, refusing when Temporal's is ahead: catches the mistake, for a write to both at each boot and permission to update the namespace. *Recommend (a)*. Reversible.
