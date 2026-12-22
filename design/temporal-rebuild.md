# Rebuilding from an Empty Temporal `[proposed]`

Temporal's databases are not backed up. When they are lost, or when cogmo's database is restored from a backup and Temporal is ahead of it, the operator gives Temporal an empty start and runs `cogmo temporal rebuild`; the next `serve` re-arms the work from Postgres.

The rebuild is a second kind of [cutover](orchestration-temporal.md#cutover-proposed): the same table, runner, steps and place in the boot. The owner decided to build it before the major ships (2026-12-22). It assumes the stage on Temporal ([stage-workflow.md → Build order](stage-workflow.md#build-order) item 4). Paths are relative to `apps/server/src/`.

## Decision

- **One mechanism.** An `orchestration_cutovers` row says "this database's work was handed to this Temporal namespace". The move from Inngest is the first row, each rebuild another.
- **The identity is a `namespace_id` column on `orchestration_cutovers`**, with no separate table (the owner, 2026-12-22). The server mints the id at registration (`Id: uuid.NewString()`, [`namespace_handler.go`, v1.32.2](https://github.com/temporalio/temporal/blob/v1.32.2/service/frontend/namespace_handler.go)) and `describeNamespace` returns it as `namespaceInfo.id`. A namespace created again under the same name has another id, so the boot tells an empty Temporal from the one it knows.
- **The command is `cogmo temporal rebuild`** (the owner, 2026-12-22). It records; the next boot re-arms, because the steps need the boot's sandbox, secrets and dispatcher, and must run while nothing is admitted.
- **`serve` refuses a namespace it wasn't handed to** ([Open questions](#open-questions) 1).
- **A held turn is abandoned, never continued**, a stage's included; its run restarts the stage ([Stages](#stages), open question 2).
- **Temporal is never restored from a dump.** A dump keeps the namespace's id, so nothing detects it, and its workflows resume at positions Postgres has passed.

## The unit

One handover, durable id `namespace_id`.

| Column | Type | Change |
|-|-|-|
| `kind` | pgEnum `cutover_kind`, NOT NULL | `+ 'temporal_rebuild'` |
| `status` | pgEnum `cutover_status`, NOT NULL | `+ 'superseded'` |
| `namespace_id` | text NOT NULL | New |

```sql
UNIQUE (namespace_id)                                                        -- a namespace is handed to once
CREATE UNIQUE INDEX uq_orchestration_cutovers_inngest ON orchestration_cutovers (kind)
  WHERE kind = 'inngest_to_temporal';                                        -- replaces UNIQUE (kind)
CREATE UNIQUE INDEX uq_orchestration_cutovers_current ON orchestration_cutovers ((true))
  WHERE status IN ('rearming', 'done');                                      -- one current row
```

The predicates name no added enum value, so one migration holds everything. No release has the table, so `namespace_id` needs no backfill; the migration fails on a train build's database that holds a row.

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
| — | `rearming` (`temporal_rebuild`) | `cogmo temporal rebuild` | A current row names another namespace; no row names N; [the command's checks](#the-command) | The row, in the transaction of one of the next two |
| `rearming` | `superseded` | The same transaction | `WHERE id = $1 AND status = 'rearming'`, the row the command read | `status` |
| `done` | `superseded` | The same transaction | `WHERE id = $1 AND status = 'done'`, the row the command read | `status` |
| `rearming` | `rearming` | The boot | The current row names N | The steps again |
| `rearming` | `done` | The boot, once the steps return | `WHERE id = $1 AND status = 'rearming'` | `status` |

The supersede comes first, for the current-row index. A guard that misses, or an insert that finds a row naming N, throws and rolls both back, and the command reads again and answers. Every transition runs under the bootstrap lock. Any other is illegal; `superseded` is terminal, so a namespace once left is never used again.

**What the boot does**, checked after the core stage (migrations, the skills repo's bootstrap) and before the sandbox stage, and again under the lock before the steps:

| Current row | The boot |
|-|-|
| None, table empty | Inserts the cutover's row and re-arms: an upgrade or a fresh install |
| Names N, `rearming` | Re-arms |
| Names N, `done` | Starts |
| Names another namespace | Refuses, with both ids and the two causes: the address or namespace is wrong, or Temporal was created again and needs `cogmo temporal rebuild`. No handover row is written and nothing is sent |

A one-shot command that publishes to Temporal (`withPublisher`) refuses the last case the same way, so it can't start a workflow in a namespace waiting for its rebuild.

## The steps

Both kinds run one list, in this order, over rows created before the handover row.

| # | Step | Re-arm | Cutover from Inngest |
|-|-|-|-|
| 1 | **Held chat turns** | `abandonTurn`, as the reconciler does: `failed` `abandoned`, no cooldown | None exist |
| 2 | **Settlements** `owed` or `redriven` | `inbound/ready` recorded under `turn-settled-<turnId>`, which admits the turn's own and deferred rows; step 1's included. The status stays: Consume takes either | None exist |
| 3 | **Idle timers** | `response/ready`, `response-ready-<messageId>` | Unchanged |
| 4 | **Waiting inbounds** | `inbound/arrived` for each conversation's newest, `inbound-arrived-<inboundId>` | Unchanged |
| 5 | **Cooldown lapses**: one consecutive failure, a waiting row, `lastErroredAt` within the bound | `conversation/cooldown/lapse-armed`, `cooldown-lapse-armed-<writeKey>`, unless `owed_events` holds it. The workflow sleeps the cooldown's length (60 s) and checks the epoch, so it wakes the rows whether the deadline is ahead or past | A cooldown the last release wrote has no `writeKey`: skipped |
| 6 | **Scheduled fires** still `owed` | `agent/scheduled-task.fire`, `<taskId>:<slot>`; admission skips an expired one | None exist |
| 7 | **Parked gates** | `gate(w)` → `gate(w + 1)` with its owed `pipeline/gate.pending`, w read under the row's lock | w is 0 |
| 8 | **Coding tasks** | By status ([coding-delegation.md → Cutover re-arm](coding-delegation.md#cutover-re-arm)) | Unchanged |
| 9 | **Running stages** | [Stages](#stages) | Every run is `none` |

Steps 1, 2, 5, 6, 7 and 9 record owed events, which the relay publishes after `done`; 3, 4 and part of 8 call the dispatcher. No worker runs until `done`, so only the order of signals to one window matters: idle before inbound, so a newer inbound cancels the timer. After `done` come the relay, the channels, the Schedules' reconcile and the worker, in today's order.

**The fence.** The bootstrap lock is lost with its connection, and another boot can then finish and start serving while this one runs on. So each transaction a step writes in first reads its handover row `FOR SHARE` and stops the boot unless it is still `rearming`. The move to `done` needs that row, so it waits for a step's transaction in flight; a transaction whose snapshot predates it raises `40001`, retries, and reads `done`. A dispatcher call or a container removal is outside any transaction and reads the row just before. Residual: a lock lost between that read and the call sends one item twice, under its fixed id, or removes one task's containers, which fails its run.

**Repeats.** A boot that runs the steps again finds no held turn; records the same owed ids, still pending; and lands on the same workflow ids. A gate moves once more: its last waiter runs, and each earlier one stops at its first check, as after repeated `cogmo pipeline resume`. An owed event found `refused` is not counted as re-armed: the step logs its id at error, for `cogmo events owed retry`.

**Bounds.** The cutover keeps its loss policy: an hour before the stop for inbounds, the idle timeout for replies, and at most 24 hours. Its stop is the newest message before the row, which is wrong for a rebuild: `serve` can accept messages for hours after Temporal is lost, and the hour would slide past what was waiting at the loss. So a rebuild uses the 24 hours alone, for steps 3 to 5; the other steps have no bound. A message accepted during the outage has its `inbound/arrived` in `owed_events`, so the relay publishes it whatever its age.

### Stages

Every `running` run is owed `pipeline/stage.due` under its cursor's id with the handover's: `pipeline-stage-due-<runId>-<stageIndex>-<iteration>:handover-<cutoverId>`. That id is new to every `turns` row, so the job opens a turn of its own.

| Phase | The step | The job |
|-|-|-|
| `none` | Owes the event | Opens the stage's turn, or parks a gate stage |
| `turn` T | **Restarts the stage**, below, and owes the event | Opens a new turn at the same cursor |
| `ended` | Owes the event | `finishStage`: a conversion that hadn't committed is billed again |

**Restart**, a use case of its own beside Fail's arm, in one transaction in the documented lock order:

| From | To | Guard | Writes |
|-|-|-|-|
| `turn(T)`, T `open` or `paused` | `none`, T `failed` `abandoned` | The fence; the conversation write; `running` with `turn` naming T | Fail's writes on T and its rows, its owed settlement wake; `stage_phase = 'none'`, `stage_checkpoint = NULL`; the owed `pipeline/stage.due` |

The run and its finished stages stay, and only the current stage starts again, as a held chat turn does. It fits what is there:

- **The prompt.** Its inbound is keyed on run, stage and iteration and stays `exempt`, so the new turn names the same row. No constraint limits an `exempt` row to one turn. The new turn writes its own user row, so its view shows the prompt twice, as a chat turn re-admitted after a failure does, and as the cutover's re-run already does.
- **Tool calls.** `toolCallKey` starts with the prompt inbound's id, not the turn's, so a call the new turn repeats at the same place with the same arguments returns the first's effect. A `once` tool has no such key and can run twice.
- **The Observer** groups rows by cursor, so both prompt rows and the reply are one `pipeline` unit.
- **T's late writes.** Its fences read it `failed`; Fail's arm finds no run naming it (`left`). The reconciler finds no held turn.
- **Notices.** None: the run hasn't failed. The pause clock starts again.
- **T's own event** can still arrive, from a row pending in a restored database or a repeated `start_pipeline`. Today `openStageTurn` throws on it, since T's key exists and the run names no turn. It gains a verdict, `spent`: the job's own turn is terminal and the run is `none`. The job then ends `stale` and fails nothing.

### What else recovers

| Lost with Temporal | Recovers through |
|-|-|
| Events recorded and not published | The relay |
| **An `owed` reply delivery** | The reconciler, changed: an unknown owner of a row created before the current handover is lost with its Temporal, so the reply is sent at the next run. An unknown owner of a later row is left, as today. The scan reads only rows younger than the namespace's retention (720 h), so after a restore from an older backup an undelivered reply stays in the transcript alone |
| Boundary holds; skill runs | `boundary-janitor`; `skill-runs-sweeper` |
| Schedules and cron ticks | The Schedules' reconcile at boot; the tickers read due rows |
| Observer fires | The conversation's next idle timer |

## The command

`cogmo temporal rebuild`, run while `serve` is stopped, once the new namespace exists. It takes no option and sends nothing. It checks in this order, from the second row under the bootstrap lock, and writes one handover:

| Finding | Answer | Exit |
|-|-|-|
| No `orchestration_cutovers` table, read before any migration, or no row in it | Refused: nothing was handed to Temporal yet. Start `serve`, which does the upgrade ([Upgrading](orchestration-temporal.md#cutover-proposed)) | 1 |
| Temporal unreachable, or no such namespace | The boot check's message | 1 |
| Another session on this database is a `serve` | Refused: stop it | 1 |
| The current row names N, `rearming` | `already recorded; start serve` | 0 |
| The current row names N, `done` | Refused: this namespace holds this database's live work. If the database was restored, or Temporal is not trusted, create the namespace again first ([Procedure](#procedure)) | 1 |
| A `superseded` row names N | Refused: an earlier rebuild left this namespace; create it again | 1 |
| N holds any workflow or Schedule | Refused, with the counts: another deployment's namespace, or one that has taken work | 1 |
| Otherwise | The row; the steps' item counts; `start serve to re-arm` | 0 |

Ids and counts only, here and in the boot's `cutover re-arm done` line, which gains the kind. There is no `--force`: a re-arm beside live workflows abandons turns that are running and answers their messages twice.

A namespace just created, by hand or by the server's own start script, passes: its id is new, and it holds nothing. If the server doesn't list it yet, the command fails as for a missing one and is run again.

- **Emptiness** needs two reads, `countWorkflowExecutions` with no filter and a Schedule list, since a plain count leaves Schedules' own workflows out (`converter.go`, v1.32.2, filters on `TemporalNamespaceDivision`). It is checked only at the insert. Visibility "can briefly return stale results" ([docs](https://docs.temporal.io/visibility)): residual, a workflow started seconds before goes unseen.
- **A running `serve`** is found in Postgres, whichever Temporal it polls: `serve` names its connections (`application_name`), and the command looks for another in `pg_stat_activity` on its database, which a role can read for its own sessions ([PostgreSQL](https://www.postgresql.org/docs/18/monitoring-stats.html)). It is a check, not a lock. Residual: a `serve` behind a pooler that drops the name, on the copy of the database a restore replaced, or started just after; the procedure has the operator stop it.

## Failure modes

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| The command dies before its commit | The old current row | Run it again |
| The command commits, its output is lost | `rearming` on N | Run again: `already recorded`. `serve` re-arms either way |
| Two commands at once | One row | The second waits on the lock, then reads `rearming`; without the lock, the unique indexes roll it back |
| `serve` boots on an empty Temporal, no rebuild | The old current row; no handover written, nothing sent. Migrations and the skills toolchain's commit may have run | The message names the command. A container that restarts on failure loops on it |
| The boot dies in or between steps, or before writing `done` | `rearming`; some items re-armed | [Repeats](#the-steps) |
| The dispatcher refuses a step's event | `rearming`, boot failed | A contract bug; the next release's boot re-arms |
| The lock's connection dies mid-re-arm, another boot finishes | `done` | [The fence](#the-steps) stops this boot, and its own move to `done` misses |
| Temporal is lost again, during the re-arm or after `done` | Current row on the old namespace | Create it, run the command. Every step runs for the new handover, whose stage events have new ids; an unpublished one of the last handover opens or finishes the stage first, and the other reads `stale` |
| A rebuild supersedes a cutover still `rearming` | A `temporal_rebuild` row | The same steps with the wider bounds do the cutover's work |
| An old `serve` runs during the re-arm | Two processes | The command's check. Past it, the residual of any two `serve` processes ([cutover residuals](orchestration-temporal.md#cutover-residuals)): its held turns are abandoned under it, and their fences refuse its writes |
| Live traffic during the re-arm | — | None: channels, web UI, connectors, relay and worker start after `done`. Telegram holds updates for up to 24 hours ([Bot API](https://core.telegram.org/bots/api#getting-updates)); Direct and web clients retry |
| Temporal restored from a dump; or cogmo's database restored and `serve` started on the Temporal it had | `done`, same namespace id | **Undetected**; the procedure forbids both |

**Cost.** One pass of queries over open work. It then bills one turn for each conversation with a held turn or a message waiting under 24 hours, one Observer run, usually finding nothing, for each conversation answered in the last 24 hours, and what each stage and task re-runs.

## What can happen twice, and what is lost

| Twice | When |
|-|-|
| A chat answer or a stage's | The turn had streamed part or all of it: the user sees that, then a full one. Its model calls bill again, and its unkeyed tool calls run again |
| A reply | It landed and its delivery row still read `owed` |
| A cooldown, run-failure or task-failure notice | The first was sent and its record lost, or a re-armed message meets the open cooldown |
| A plan keyboard | Unapproved `user` tasks get a second; either tap approves once |
| Gate reminders | From the first again, with the full timeout |

| Lost | Then |
|-|-|
| A coding task's work in `planning`, `executing`, `verifying` or `pushed` | `failed` `cutover_abandoned`, announced; its tree stays, and a `pushed` task's open PR is attached |
| A message waiting over 24 hours | `turns:open` warns, since it reads rows after the cutover from Inngest, whatever rebuilds follow; the next message or `cogmo turn wake <conversation-id>` |
| A gate tap accepted and not resolved; a gate's keyboard published and not posted | The gate's timeout, or a tap on a keyboard that is there |
| A skill cron fire its ticker had advanced and published | The next slot |
| **A skill's registration** after its coding task reached `pr_open` | Nothing registers it: the operator fetches the task's branch into the skills repo and runs `cogmo skills register <branch>` |
| A failure notice, a skill deploy notice, a boundary prompt's edit, published and not run | The row says what happened |
| Workflow history | Rows, logs and traces |

`cutover_abandoned` keeps its name; its user-facing text changes from "The upgrade abandoned the run" to one true of both kinds.

## A restored cogmo database

**It needs an empty Temporal first, and nothing more from the mechanism.** The empty start is required: ids derived from rows recur. After a restore the same run reaches `pipeline-stage-due-<runId>-…`, the same task `task-start-<taskId>`, the same schedule `<taskId>:<slot>`, and a Temporal that kept them refuses each for the 720 hours of retention (`REJECT_DUPLICATE`), silently: the run, the task or the fire never happens. Its open workflows would meanwhile write from positions the rows don't have.

The restored database names an older namespace, so `serve` refuses the new one until the rebuild, which re-arms the state as of the backup. The world outside is ahead of it:

| Ahead | After the rebuild |
|-|-|
| **Replies, notices** | Chats show messages cogmo has no record of. What was held, or waiting under 24 hours, at the backup is answered again. A held turn has no age bound, so its message is answered however old the backup |
| **Older keyboards** | Gate and plan buttons name the run or task and not the message, so one posted after the backup works again once the restored run or task reaches that point, and decides on text the user may not have read |
| **Telegram's offset** | Kept by Telegram: updates confirmed since the backup are not redelivered, and those messages are lost. Unconfirmed ones arrive, up to 24 hours old |
| **Direct clients** | Reply positions restart from the backup's, and a client polls past its own last position, so it sees no reply until the feed catches up. It must poll from 0 |
| **Scheduled tasks, skill crons** | The latest slot since the backup fires again, subject to `lateness`; a one-off with `none` always does |
| **Sandbox containers** | The orphan pass removes those of an instance this database doesn't know; the re-arm removes a re-run task's |
| **Branches and PRs** | A task re-run from `queued`, an approval or a fix commits on its branch and pushes without force: over a branch that moved it fails `branch_conflict`; an open PR is adopted. A task or a merge since the backup is unknown to cogmo |
| **Connector jobs** | The job id is the same, but a connector may forget a job once its result was acknowledged ([connectors.md](connectors.md) → connector rule 2), and then runs it as new work, billed again |
| **Hindsight** | Ahead, and kept: facts of turns the database lost stay. A turn observed again replaces its own documents, whose ids come from the turn |
| **Object storage** | Objects newer than the backup are orphans, which nothing deletes. A row whose object was deleted since renders its placeholder |
| **The skills repo** | Restored from the same backup: the database records commits on its `main`. A remote mirror that is ahead reads `diverged` until the owner resolves it |
| **Access** | A token, web session or allowed user revoked since the backup is valid again, and a rotated key is the old one. The operator repeats these before `serve` starts |

**Rows older than the bounds.** With a backup over 24 hours old, waiting messages, idle timers and cooldown lapses are past the cap: the messages warn on `turns:open`, and a conversation is observed after its next reply. Events still in the backup's `owed_events` are published whatever their age, and their guards decide.

**A backup from before the major** has no handover: it is the [upgrade](orchestration-temporal.md#cutover-proposed) again, on an empty Temporal, with its guards. The command refuses it before migrating anything, and `serve` does it.

**Access without a running `serve`.** `cogmo connector` and `cogmo direct-client` revoke and rotate; `cogmo provider remove` and `add`, `cogmo image-provider` and `cogmo setup` replace keys. No command ends web sessions or removes one Telegram user, so those are SQL. None needs `serve`, so nothing has to be kept unreachable meanwhile.

## Procedure

The wording the build adds to `deploy.md`.

**Under Temporal → Databases:**

> Don't back these databases up, and never restore them from a dump: cogmo rebuilds what they hold from its own database ([Losing Temporal's databases](#losing-temporals-databases)), and an old copy resumes work cogmo has already finished. Back up cogmo's database and the skills repo (`COGMO_SKILLS_PATH`) together.

**A section after Updating:**

> ### Losing Temporal's databases
>
> Use this when Temporal's databases are lost or damaged. After restoring Cogmo's own database, start from [the next section](#restoring-cogmos-database).
>
> 1. Stop every `serve`, and anything that would restart it.
> 2. Give Temporal an empty start: stop it, delete its data, and set up the databases, server and namespace again, the way your deployment creates them, whether by hand ([Temporal](#temporal)) or by the server's own start script. This assumes the Temporal instance serves Cogmo alone. If other applications share it and it is healthy, delete only Cogmo's namespace (`temporal operator namespace delete`) and create it again.
> 3. With Temporal running, run `cogmo temporal rebuild`. It checks that the namespace is new and empty, records the rebuild, and prints how much will be re-armed. If it says the namespace doesn't exist, wait a few seconds and run it again.
> 4. Start `serve`. It re-arms before it takes messages. Without step 3 it refuses to start on a new namespace.
> 5. Confirm: the log has `cutover re-arm done` and `temporal worker running`, and a message is answered.
>
> If `serve` refuses the namespace and you did not recreate Temporal, check `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE` instead.
>
> Expect some repeats: an answer or pipeline stage that was in progress starts again, an undelivered reply is sent within a few minutes, and a waiting checkpoint starts its timers over. Coding tasks that were running fail and say so. A message that had waited over a day needs another message, or `cogmo turn wake <conversation-id>`. If a coding task on the skills repo had just opened its pull request, check that `cogmo skills list` shows the new version; if not, fetch its branch into the skills repo and run `cogmo skills register <branch>`.
>
> ### Restoring Cogmo's database
>
> 1. Stop every `serve`, and anything that would restart it.
> 2. Restore the database and the skills repo from the same backup.
> 3. Give Temporal an empty start, as in step 2 [above](#losing-temporals-databases), even if it is healthy: it remembers work the restored database has yet to do, and would refuse it as already done.
> 4. If a release before the Temporal major made the backup, skip this step: starting `serve` is the [upgrade](#upgrading-to-the-temporal-major), from its step 4. Otherwise run `cogmo temporal rebuild`.
> 5. Before starting `serve`, repeat every revocation and key change made since the backup:
>    - `cogmo connector revoke` or `rotate`, and `cogmo direct-client revoke` or `rotate`;
>    - provider, bot and other keys, with `cogmo provider`, `cogmo image-provider` or `cogmo setup`;
>    - web sessions, by signing everyone out: `DELETE FROM web_sessions;`
>    - a Telegram user you removed: delete their row from `user_identities`.
> 6. Start `serve` and confirm, as in steps 4 and 5 [above](#losing-temporals-databases).
> 7. Have each Direct client poll replies from position 0, and ignore approval buttons on messages sent between the backup and the restore.
>
> Everything since the backup is gone from Cogmo and not from the world: sent messages, pushed branches and pull requests, and stored memories stay. Some work runs again, including the latest run of each schedule due since the backup, and one-off tasks that already ran.

**In Subcommands:** `temporal rebuild` — Record that a new, empty Temporal namespace replaces the last one; the next `serve` re-arms unfinished work.

## Tests

| What | Tier |
|-|-|
| The indexes; the supersede from `rearming` and from `done`; an insert that conflicts on the namespace leaves the old row current | Unit, PGlite |
| The boot's four cases; a refusal runs no step, writes no handover and sends nothing | Unit |
| Each row of the command's table and its exit code; a refusal writes nothing; an absent table is answered before any migration | Unit |
| `withPublisher` refuses a namespace not handed to, and publishes when the table is empty | Unit |
| Bounds: the cutover's as they are; a rebuild's 24 hours with messages accepted after the loss | Unit |
| Held chat turns: `open`, `paused` and with an interrupt request abandoned; settlements `owed` and `redriven` recorded, `consumed` not | Unit, PGlite |
| Cooldown lapses: the deadline ahead and past, two failures, no waiting row, no `writeKey` | Unit, PGlite |
| Gates at waiter 0 and 3 move; a second run moves them again and one waiter acts | Unit, PGlite; integration |
| Stages: each phase; a restart from `open` and `paused` leaves T `failed`, the run `running` `none`, its outputs kept, a deferred chat row's wake owed; a second run writes nothing; a `refused` row is reported and not counted | Unit, PGlite |
| `openStageTurn`: the handover's id opens a second turn on the same prompt inbound; T's own id reads `spent` and the run stays `running`; the workflow ends `stale` | Unit, PGlite; integration |
| The new turn's view holds both prompt rows; a keyed tool call it repeats has the first's key | Unit, PGlite |
| T's late Fail, Complete and iteration writes after the restart write nothing | Unit, PGlite |
| **The fence:** each step with the row `done` or `superseded` writes nothing. Two connections: a step's transaction open while the other boot moves to `done`, both orders | Unit; integration on Postgres, since PGlite has one connection |
| The reconciler's delivery scan: an unknown owner before the handover sent, after it left, past retention left | Unit |
| A `serve` on the same database refuses the command; one stopped doesn't | Integration |
| End to end: a held chat turn, a stage turn mid-loop, a parked gate and an owed fire; a second namespace; `serve`'s boot refuses, the command records, the boot re-arms; each finishes once. Again with a boot killed between two steps, and with a second loss after `done` | Integration, namespaces of its own |
| The restore: a database copied, work advanced, the copy put back on a new namespace; the recurring stage and fire ids run | Integration |
| Emptiness: a Schedule alone, and a closed workflow alone, each refuse | Integration |
| No planted message text in any history the rebuild starts | Integration |

## Build order

Each lands on `next-major` after stage PR 4, with the confirmed docs it amends.

1. **Steps that can run again.** The steps, per-kind bounds and the fence in `agent/cutover/`; the stage restart; `openStageTurn`'s `spent`. Extends PR 4's stage re-arm. Amends:
   - stage-workflow.md: States (`turn(T)` → `none`, `gate(w)` → `gate(w + 1)` by the re-arm, the diagram), Run ownership (the re-arm's row, `openStageTurn`'s `none` cell and its second table), Ids and events (the handover's id), Cutover (a repeated re-arm moves a gate again), Failure modes;
   - turn-workflow.md: States (the restart as a writer of `failed` `abandoned` that leaves the run), Stranded work (settlements, `redriven` included), Cutover and deploys;
   - owed-events.md: the inventory's emitters of `inbound/ready`, `conversation/cooldown/lapse-armed`, `agent/scheduled-task.fire`, `pipeline/gate.pending` and `pipeline/stage.due`;
   - turn-batching.md: After a failure, the lapse wake's second emitter; coding-delegation.md: Cutover re-arm, the fence;
   - orchestration-temporal.md: Cutover, the steps and their repeat.
2. **The rebuild.** The migration, the boot's check, the one-shot commands' check, `serve`'s connection name, the command, the reconciler's owed deliveries, which read the handover row, the integration tests. After 1. Amends orchestration-temporal.md (Cutover's unit and table), data-model.md's row, turn-workflow.md (Stranded work, the delivery scan), and `deploy.md` with the wording above. **Must be in the major**: once released, `namespace_id` would need a backfill.

Slice 7, Inngest's removal, neither needs nor blocks these. Both change `boot/temporal.ts` and `withPublisher`, so the later one adapts. Until slice 7, functions still on Inngest are outside a rebuild.

## Open questions

None is irreversible once released.

1. **What `serve` does on a namespace it wasn't handed to.** (a) Refuse and name the command. (b) Rebuild by itself when the namespace is empty: no operator step, but a mistyped address on an empty Temporal abandons live turns and fails running tasks, with the real workflows still open elsewhere. *Recommend (a)*.
2. **Held stage turns.** (a) Continue the turn from its stored iterations under its own workflow id: keeps a long stage's progress, but needs the turn reopened at a new generation, which also counts toward its pause limit and deadline, its `started` calls settled whatever their class, a receipt for that transition, and an owner the reconciler doesn't yet see as lost. (b) Fail the run: nothing new, and the user starts the pipeline again from its first stage. (c) Restart the stage, as above: bills it again and can repeat a `once` tool call, for one transition and one verdict. *Recommend (c)*.
3. **Messages waiting over 24 hours.** (a) Leave them, warned. (b) No bound for a rebuild: nothing waits unseen, and a restore from an old backup answers messages days late. *Recommend (a)*, the cutover's policy.
4. **Schedules after a restore.** (a) Fire the latest slot since the backup again. (b) `--skip-missed`, which advances due tasks past now: no repeats, and a slot nobody ran is lost too. *Recommend (a)*; add (b) if a restore shows the need.
5. **Detecting a restored database on a kept Temporal.** (a) Documentation only. (b) A boot counter kept in both Postgres and the namespace's `data` map, refusing when Temporal's is ahead, for a write to both at each boot. *Recommend (a)*.
6. **Detecting a running `serve`.** (a) The connection name, a check with a residual. (b) A lock `serve` holds for its lifetime on a connection of its own: exact, and new infrastructure that can stop a healthy `serve` when that connection drops. *Recommend (a)*.
