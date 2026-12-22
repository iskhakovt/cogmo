# Rebuilding from an Empty Temporal `[confirmed]`

Temporal's databases are not backed up. When they are lost, or when cogmo's database is restored from a backup and Temporal is ahead of it, the operator gives Temporal an empty start and runs `cogmo temporal rebuild`; the next `serve` re-arms the work from Postgres.

The rebuild is a second kind of [cutover](orchestration-temporal.md#cutover-proposed): the same table, runner, steps and place in the boot. The owner decided to build it before the major ships (2026-12-22). It assumes the stage on Temporal ([stage-workflow.md → Build order](stage-workflow.md#build-order) item 4). Paths are relative to `apps/server/src/`.

## Decision

- **One mechanism.** An `orchestration_cutovers` row says "this database's work was handed to this Temporal namespace". The move from Inngest is the first row, each rebuild another.
- **The identity is a `namespace_id` column on `orchestration_cutovers`**, with no separate table (the owner, 2026-12-22). The server mints the id at registration (`Id: uuid.NewString()`, [`namespace_handler.go`, v1.32.2](https://github.com/temporalio/temporal/blob/v1.32.2/service/frontend/namespace_handler.go)) and `describeNamespace` returns it as `namespaceInfo.id`. A namespace created again under the same name has another id, so the boot tells an empty Temporal from the one it knows.
- **The command is `cogmo temporal rebuild`** (the owner, 2026-12-22). It records; the next boot re-arms, since the steps need its sandbox, secrets and dispatcher, and nothing admitted.
- **`serve` refuses a namespace it wasn't handed to** ([Open questions](#open-questions) 1).
- **A held turn is abandoned, never continued**, a stage's included; its run restarts the stage ([Stages](#stages), open question 2).
- **Temporal is never restored from a dump**: it keeps the namespace's id, so nothing detects it, and its workflows resume at positions Postgres has passed.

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
| — | `rearming` (`temporal_rebuild`) | `cogmo temporal rebuild` | A current row names another namespace; no row names N; [the command's checks](#the-command) | The row, in the next one's transaction |
| `rearming` or `done` | `superseded` | The same transaction | `WHERE id = $1 AND status = <the one the command read>` | `status` |
| `rearming` | `rearming` | The boot | The current row names N | The steps again |
| `rearming` | `done` | The boot, once the steps return | `WHERE id = $1 AND status = 'rearming'` | `status` |

The supersede comes first, for the current-row index. A guard that misses, or an insert that finds a row naming N, throws and rolls both back, and the command reads again and answers. Every transition runs under the bootstrap lock. Any other is illegal; `superseded` is terminal.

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

**The fence.** The bootstrap lock is lost with its connection, and another boot can then finish and start serving while this one runs on. So each transaction a step writes in first reads its handover row `FOR SHARE` and stops the boot unless it is still `rearming`. The move to `done` needs that row, so it waits for a step's transaction in flight; a transaction whose snapshot predates it raises `40001`, retries, and reads `done`. An effect outside any transaction, a dispatcher call or one step of a task's sandbox teardown (a kill, a container, network or volume removal, the askpass release), reads the row just before. Residual: the one effect already past its check when the row moves. It sends one item twice, under its fixed id, or takes one object, or the askpass dir, of a task the other boot is running, which can fail its run.

**Repeats.** A boot that runs the steps again abandons what turns of steps 1 and 9 the last pass left held; records the same owed ids, still pending; and lands on the same workflow ids. A gate moves once more, as after repeated `cogmo pipeline resume`: an earlier waiter stops at the next check that succeeds, and a timeout it still sends when that check fails is refused as another waiter's. An event already recorded is left as it is, whatever its payload. One found `refused` is not counted as re-armed: the step logs its id at error, for `cogmo events owed retry`. Settlements, cooldown lapses and scheduled fires are recorded in batches, a transaction each, so a backlog fits a statement's parameters, and a pass that stops between two is completed by the next.

**Bounds.** The cutover keeps its loss policy: an hour before the stop for inbounds, the idle timeout for replies, and at most 24 hours. Its stop is the newest message before the row, but `serve` can accept messages for hours after Temporal is lost, so a rebuild uses the 24 hours alone, for steps 3 to 5; the other steps have no bound. A message accepted during the outage has its `inbound/arrived` in `owed_events`, so the relay publishes it whatever its age.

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

The run and its finished stages stay, and only the current stage starts again:

- **The prompt.** Its inbound is keyed on run, stage and iteration and stays `exempt`, so the new turn names the same row and writes its own user row. Its view shows the prompt twice, as a chat turn re-admitted after a failure does; the Observer, which groups rows by cursor, sees one `pipeline` unit.
- **Tool calls.** `toolCallKey` starts with the prompt inbound's id, so a call repeated at the same place with the same arguments has the first's key. Whether that saves the effect is the handler's: `delegate_coding`, `schedule_task`, `start_pipeline` and skill runs return the first's; `memory_retain` (`in_settle`, tied to its turn's row) stages a second memory; searches, sub-agents and image generation bill again; a `once` tool (`edit_file`, MCP) runs again.
- **T's late writes.** Its fences read it `failed`, and Fail's arm finds no run naming it (`left`). The reconciler finds no held turn, and no notice goes out: the run hasn't failed.

**T's own job can neither open a turn nor use `failStageRun` against the run**, though its event can still arrive, from a row pending in a restored database or a repeated `start_pipeline`. One read by `execution_key` decides: a job whose own turn is terminal and isn't the one the checkpoint names is `spent`.

- `openStageTurn` checks it first, before the phase and before any held turn, and the job ends `stale`. Otherwise T's event throws at `none`, or reads `held` beside another held turn, waits an hour and fails the run.
- `failStageRun` checks it at `none` and `ended` and returns `left`, so neither the job nor its lane report fails the restarted run, even when the job never reached `openStageTurn`. A job that resumed a stage at `ended` has no turn of its own and keeps its authority.
- `finishStage` doesn't check it: it converts the reply of the turn the checkpoint names, whichever job calls it. So T's job may finish a stage its successor's turn ended, as a resumed job may: the first commit wins, a reply that can't be converted fails the run as `artifact_invalid`, and two jobs converting at once both bill.

### What else recovers

| Lost with Temporal | Recovers through |
|-|-|
| Events recorded and not published | The relay |
| **An `owed` reply delivery** | The reconciler, changed: an unknown owner of a row created before the current handover is lost with its Temporal, so the reply is sent, up to 50 a run, every 5 minutes. A later row's is left, as today. The scan reads only rows younger than the namespace's retention (720 h): an older reply stays in the transcript alone |
| Boundary holds; skill runs; Observer fires; Schedules and cron ticks | `boundary-janitor`; `skill-runs-sweeper`; the next idle timer; the Schedules' reconcile at boot, and the tickers' due rows |

**Skill drafts** `[proposed]`, with the draft lifecycle (todo.md → Skills autonomy S10). A tenth step, after the coding tasks', records `skills/draft.wake` for every non-terminal `skill_drafts` row under `skill-draft-wake-<draftId>:handover-<cutoverId>`. Each wake starts the draft's workflow, which reads its row and carries on; a repeat records the same ids. What each state resumes as is in [skills.md → Losing Temporal](skills.md#losing-temporal). A draft's register then runs from its row, so the registration lost below is a draftless task's alone.

## The command

`cogmo temporal rebuild`, run while `serve` is stopped, once the new namespace exists. It takes no option, sends nothing, and checks in this order, from the second row under the bootstrap lock:

| Finding | Answer | Exit |
|-|-|-|
| No `orchestration_cutovers` table, read before any migration, or no row in it | Refused: nothing was handed to Temporal yet. Start `serve`, which does the upgrade ([Upgrading](orchestration-temporal.md#cutover-proposed)) | 1 |
| Temporal unreachable, or no such namespace (one just created may take a moment to appear) | The boot check's message | 1 |
| Another session on this database is a `serve` | Refused: stop it | 1 |
| The current row names N, `rearming` | `already recorded; start serve` | 0 |
| The current row names N, `done` | Refused: this namespace holds this database's live work. If the database was restored, or Temporal is not trusted, create the namespace again first ([Procedure](#procedure)) | 1 |
| A `superseded` row names N | Refused: an earlier rebuild left this namespace; create it again | 1 |
| N holds any workflow or Schedule | Refused, with the counts: another deployment's namespace, or one that has taken work | 1 |
| Otherwise | The row; the steps' item counts; `start serve to re-arm` | 0 |

Ids and counts only, here and in the boot's `cutover re-arm done` line, which gains the kind. There is no `--force`: a re-arm beside live workflows abandons running turns and answers twice.

- **Emptiness** needs two reads, `countWorkflowExecutions` with no filter and a Schedule list, since a plain count leaves Schedules' own workflows out (`converter.go`, v1.32.2, filters on `TemporalNamespaceDivision`). It is checked only at the insert. Residual: visibility "can briefly return stale results" ([docs](https://docs.temporal.io/visibility)), so a workflow started seconds before goes unseen.
- **A running `serve`** is found in Postgres, whichever Temporal it polls: it names its connections (`application_name`), and the command looks for one in `pg_stat_activity` on its database, which a role can read for its own sessions ([PostgreSQL](https://www.postgresql.org/docs/18/monitoring-stats.html)). postgres.js lets a name in the URL win over its options, so `serve` drops that parameter from `DATABASE_URL` first. It is a check, not a lock. Residual: a `serve` idle and holding no connection (the relay opens one every 30 s), behind a pooler that hides the name, on the database a restore replaced, or started just after.

## Failure modes

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| The command dies before or after its commit | The old current row, or `rearming` on N | Run it again; after the commit it answers `already recorded` |
| Two commands at once | One row | The lock, then the unique indexes; the second reads `rearming` |
| `serve` boots on an empty Temporal, no rebuild | The old current row; no handover written, nothing sent. Migrations and the skills toolchain's commit may have run | The message names the command |
| The boot dies in or between steps, or before writing `done` | `rearming`; some items re-armed | [Repeats](#the-steps) |
| The dispatcher refuses a step's event | `rearming`, boot failed | A contract bug; the next release's boot re-arms |
| The lock's connection dies mid-re-arm, another boot finishes | `done` | [The fence](#the-steps) stops this boot, and its own move to `done` misses |
| Temporal is lost again, during the re-arm or after `done` | Current row on the old namespace | Create it, run the command. Every step runs for the new handover, whose stage events have new ids. An unpublished one of the last handover may run too: the cursor and the turn's owner decide which job opens the stage, and the first finish stands |
| A rebuild supersedes a cutover still `rearming` | A `temporal_rebuild` row | The same steps with the wider bounds do the cutover's work |
| An old `serve` runs during the re-arm | Two processes | The command's check. Past it, the residual of any two `serve` processes ([cutover residuals](orchestration-temporal.md#cutover-residuals)): its held turns are abandoned under it, and their fences refuse its writes |
| The boot dies before or after a stage restart's commit | T held and the run in `turn`; or T `failed`, the run `none`, both events owed | One transaction. The next boot restarts it, or finds `none` and records the same id |
| The new job dies before it opens a turn | `none` | Its lane report fails the run with its notice, as for any stage job |
| T's event arrives before, beside or after the new job | Unchanged by it, or the stage finished | `spent`: it opens no turn, and `failStageRun` returns `left`, or the usual verdict once the cursor has moved or the run has ended. At `ended` it may finish the stage from the new turn's reply, under `finishStage`'s guards |
| Live traffic during the re-arm | — | None: everything that takes or runs work starts after `done`. Telegram holds updates for up to 24 hours ([Bot API](https://core.telegram.org/bots/api#getting-updates)); Direct and web clients retry |
| Temporal restored from a dump; or cogmo's database restored and `serve` started on the Temporal it had | `done`, same namespace id | **Undetected**; the procedure forbids both |

**Cost.** One pass of queries over open work. It then bills a turn per conversation with a held turn or a message waiting under 24 hours, an Observer run per conversation answered in the last 24 hours, and what each stage and task re-runs.

## What can happen twice, and what is lost

| Twice | When |
|-|-|
| A chat answer or a stage's | The turn had streamed part or all of it: the user sees that, then a full one. Its model calls bill again, and tool calls whose effect their key doesn't save run again |
| A reply | It landed and its delivery row still read `owed` |
| A cooldown, run-failure or task-failure notice | The first was sent and its record lost, or a re-armed message meets the open cooldown |
| A plan keyboard | Unapproved `user` tasks get a second; either tap approves once |
| Gate reminders | From the first again, with the full timeout |
| A pipeline's completion notice | The old and the new job finish the last stage at once |

| Lost | Then |
|-|-|
| A coding task's work in `planning`, `executing`, `verifying` or `pushed` | `failed` `cutover_abandoned`, announced; its tree stays, and a `pushed` task's open PR is attached |
| A message waiting over 24 hours | `turns:open` warns, since it reads rows after the cutover from Inngest, whatever rebuilds follow; the next message or `cogmo turn wake <conversation-id>` |
| A gate tap accepted and not resolved; a gate's keyboard published and not posted | The gate's timeout, or a tap on a keyboard that is there |
| A skill cron fire its ticker had advanced and published | The next slot |
| **A skill's registration** after its coding task reached `pr_open` | Until `cogmo skills register <branch>` by hand, whose schedule runs as the install's owner with the default profile, not as the task's user and profile |
| A failure or skill deploy notice, or a boundary prompt's edit, published and not run | The row says what happened |

`cutover_abandoned` keeps its name; its user-facing text changes from "The upgrade abandoned the run" to one true of both kinds.

## A restored cogmo database

**It needs an empty Temporal first, and nothing more from the mechanism.** The empty start is required: ids derived from rows recur. After a restore the same run reaches `pipeline-stage-due-<runId>-…`, the same task `task-start-<taskId>`, the same schedule `<taskId>:<slot>`, and a Temporal that kept them refuses each for the 720 hours of retention (`REJECT_DUPLICATE`), silently. Its open workflows would write from positions the rows don't have.

The restored database names an older namespace, so `serve` refuses the new one until the rebuild, which re-arms the state as of the backup. The world outside is ahead of it. [The procedure](#procedure) covers access, repeated runs, approval buttons (which name a run or task, not the message, so a newer one decides on text the user may not have read) and Direct clients (which poll past their own last position). The rest is:

| Ahead | After the rebuild |
|-|-|
| **Telegram's offset** | Kept by Telegram: updates confirmed since the backup are lost. Unconfirmed ones arrive, up to 24 hours old |
| **Sandbox containers** | The orphan pass removes those of an instance this database doesn't know; the re-arm removes a re-run task's |
| **Branches and PRs** | A re-run task pushes without force: over a branch that moved it fails `branch_conflict`; an open PR is adopted |
| **Connector jobs** | The job id is the same, but a connector may forget a job once its result was acknowledged ([connectors.md](connectors.md) → connector rule 2), and then runs and bills it as new work |
| **Hindsight** | Facts of turns the database lost stay. A turn observed again replaces its own documents, whose ids come from the turn |
| **Object storage, the skills repo's remote** | Newer objects are orphans, which nothing deletes; a deleted one renders its placeholder. A remote that is ahead reads `diverged` until the owner resolves it |

**Rows older than the bounds.** After an older backup, waiting messages warn on `turns:open`, and a conversation is observed after its next reply. A held turn's message is answered however old, and events still in the backup's `owed_events` are published, their guards deciding.

**A backup from before the major** has no handover: starting `serve` is the [upgrade](orchestration-temporal.md#cutover-proposed) again, on an empty Temporal, with its guards.

## Procedure

The wording the build adds to `deploy.md`.

**Under Temporal → Databases:**

> Don't back these databases up, and never restore them from a dump: cogmo rebuilds what they hold from its own database ([Losing Temporal's databases](#losing-temporals-databases)), and an old copy resumes work cogmo has already finished. Back up cogmo's database and the skills repo (`COGMO_SKILLS_PATH`) together.

**After Updating:**

> ### Losing Temporal's databases
>
> Use this when Temporal's databases are lost or damaged. After restoring Cogmo's own database, start from [the next section](#restoring-cogmos-database).
>
> 1. Stop every `serve`, and anything that would restart it.
> 2. Give Temporal an empty start: stop it, delete its data, and set up the databases, server and namespace again, the way your deployment creates them, whether by hand ([Temporal](#temporal)) or by the server's own start script. If other applications share a healthy Temporal, delete only Cogmo's namespace (`temporal operator namespace delete`) and create it again.
> 3. With Temporal running, run `cogmo temporal rebuild`. It checks that the namespace is new and empty, records the rebuild, and prints how much will be re-armed. If it says the namespace doesn't exist, wait a few seconds and run it again.
> 4. Start `serve`. It re-arms before it takes messages. Without step 3 it refuses to start on a new namespace.
> 5. Confirm: the log has `cutover re-arm done` and `temporal worker running`, and a message is answered.
>
> If `serve` refuses the namespace and you did not recreate Temporal, check `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE`.
>
> Expect some repeats: an answer or pipeline stage that was in progress starts again, undelivered replies younger than the namespace's retention follow, up to 50 every five minutes, and a waiting checkpoint starts its timers over. Coding tasks that were running fail and say so. A message that had waited over a day needs another message, or `cogmo turn wake <conversation-id>`. If a coding task on the skills repo had just opened its pull request and `cogmo skills list` lacks the new version, fetch its branch into the skills repo and run `cogmo skills register <branch>`, which registers it as the install's owner with the default profile.
>
> ### Restoring Cogmo's database
>
> 1. Stop every `serve`, and anything that would restart it.
> 2. Restore the database and the skills repo from the same backup.
> 3. Give Temporal an empty start, as in step 2 [above](#losing-temporals-databases), even if it is healthy: it remembers work the restored database has yet to do, and would refuse it as already done.
> 4. If a release before the Temporal major made the backup, skip this step: starting `serve` is the [upgrade](#upgrading-to-the-temporal-major), from its step 4. Otherwise run `cogmo temporal rebuild`.
> 5. Before starting `serve`, repeat every revocation and key change made since the backup:
>    - **Tokens and web sessions:** `revoke` or `rotate` under `cogmo connector` and `cogmo direct-client`; `DELETE FROM web_sessions;` signs everyone out.
>    - **Telegram's allowed users or bot token:** reconfigure Telegram in `cogmo setup` with the current ones. This deletes the channel's sessions, received messages, owed replies, boundary holds and per-chat default profiles; conversations stay. Nothing reaches an old chat until an allowed user writes there again. It fails if a skill was approved from Telegram; then clear the record of who approved each skill first, which leaves the skills approved: `UPDATE skill_deploys SET approved_by = NULL;`.
>    - **Provider keys:** as you changed them before. `cogmo provider remove`, `cogmo image-provider remove` and "Replace" in `cogmo setup`, which removes every LLM provider, also delete model routes, so register the models again.
>    - **GitHub, Claude Code, voice and search keys:** `cogmo setup`.
> 6. Start `serve` and confirm, as in steps 4 and 5 [above](#losing-temporals-databases).
> 7. Have each Direct client poll replies from position 0, and ignore approval buttons on messages sent after the backup and before the restore.
>
> Sent messages, pushed branches, pull requests and memories newer than the backup stay in the world. Some work runs again, including the latest run of each schedule due since the backup, and one-off tasks that already ran.

**In Subcommands:** `temporal rebuild` — Record that a new, empty Temporal namespace replaces the last one; the next `serve` re-arms unfinished work.

## Tests

| What | Tier |
|-|-|
| The indexes; the supersede from both states; an insert that conflicts on the namespace leaves the old row current | Unit, PGlite |
| The boot's four cases; a refusal runs no step, writes no handover and sends nothing. Bounds: the cutover's; a rebuild's 24 hours with messages accepted after the loss | Unit |
| Each row of the command's table; a refusal writes nothing; an absent table is answered before any migration. `withPublisher` refuses a namespace not handed to, and publishes when the table is empty | Unit |
| Held chat turns: `open`, `paused` and with an interrupt request abandoned; settlements `owed` and `redriven` recorded, `consumed` not. Cooldown lapses: the deadline ahead and past, two failures, no waiting row, no `writeKey` | Unit, PGlite |
| Gates at waiter 0 and 3 move; a second run moves them again and one waiter acts | Unit, PGlite; integration |
| Stages: each phase; a restart from `open` and `paused` leaves T `failed`, the run `running` `none`, its outputs kept, a deferred chat row's wake owed; a second run writes nothing; a `refused` row is reported and not counted | Unit, PGlite |
| `openStageTurn`: the handover's id opens a second turn on the same prompt inbound; T's own id reads `spent` at `none`, beside another held turn and at `ended`, and the run stays `running`; at `none` and beside a held turn the workflow ends `stale` | Unit, PGlite; integration |
| T's job at `ended`, beside the new job: the stage finishes once, from the new turn's reply | Unit, PGlite; integration |
| `failStageRun` from T's job and from its lane report leaves the run at `none` and `ended`; a resumed job with no turn, and the job whose turn the run names, still fail it | Unit, PGlite |
| After the restart, T's late Fail, Complete and iteration writes write nothing; the new turn's view holds both prompt rows, and a tool call it repeats has the first's key | Unit, PGlite |
| **The fence:** each step with the row `done` or `superseded` writes nothing. Two connections: a step's transaction open while the other boot moves to `done`, both orders | Unit; integration on Postgres, since PGlite has one connection |
| The reconciler's delivery scan: an unknown owner before the handover sent, after it left, past retention left | Unit |
| A running `serve` on the same database refuses the command, also with an `application_name` in its `DATABASE_URL` | Integration |
| `removeChannel` over a channel with sessions, deliveries, a boundary hold and pending inbounds; no address of it stays reachable | Unit, PGlite |
| End to end: a held chat turn, a stage turn mid-loop, a parked gate and an owed fire; a second namespace; `serve`'s boot refuses, the command records, the boot re-arms; each finishes once. Again with a boot killed mid-steps, and a second loss after `done` | Integration, namespaces of its own |
| The restore: a database copied, work advanced, the copy put back on a new namespace; the recurring stage and fire ids run. Emptiness: a Schedule alone, and a closed workflow alone, each refuse. No planted message text in any history the rebuild starts | Integration |

## Build order

Each lands on `next-major` after stage PR 4, with the confirmed docs it amends.

1. **Steps that can run again.** The steps, per-kind bounds and the fence in `agent/cutover/`; the stage restart; `spent`; the comment in `agent/store/turn-observations.ts` that no later turn answers a stage's prompt. Extends PR 4's stage re-arm. Amends:
   - stage-workflow.md: Units (a second turn can open at a cursor), States (`turn(T)` → `none`, the re-arm's `gate(w)` → `gate(w + 1)`, the diagram), Run ownership (the re-arm's row; `openStageTurn` and `failStageRun` under `spent`, in both tables), Ids and events (the handover's id), The workflow (its outline's `spent` exit), The lane report, Activities (both results), Cutover (a repeat moves a gate again), Failure modes;
   - turn-workflow.md: States (the restart as a writer of `failed` `abandoned` that leaves the run), Stranded work (settlements, `redriven` included), Cutover and deploys;
   - owed-events.md: the inventory's emitters of `inbound/ready`, `conversation/cooldown/lapse-armed`, `agent/scheduled-task.fire`, `pipeline/gate.pending` and `pipeline/stage.due`;
   - turn-batching.md: After a failure, the lapse wake's second emitter; coding-delegation.md: Cutover re-arm, the fence;
   - orchestration-temporal.md: Cutover, the steps and their repeat.
2. **The rebuild.** The migration, the boot's check, the one-shot commands' check, `serve`'s connection name, the command, the reconciler's owed deliveries, which read the handover row, the integration tests. After 1. Amends orchestration-temporal.md (Cutover's unit and table), data-model.md's row, turn-workflow.md (Stranded work, the delivery scan), and `deploy.md` with the wording above. **Must be in the major**: once released, `namespace_id` would need a backfill.

Slice 7, Inngest's removal, neither needs nor blocks these. Until it, functions still on Inngest are outside a rebuild.

## Open questions

Only 7's command name is hard to change once released.

1. **`serve` on a namespace it wasn't handed to.** (a) Refuse and name the command. (b) Rebuild by itself when it is empty: no operator step, but a mistyped address abandons live turns and fails running tasks, with the real workflows still open elsewhere. *Recommend (a)*.
2. **Held stage turns.** (a) Continue the turn, sharing its leases, pauses and tool rows with a second execution. (b) Fail the run. (c) Restart the stage. *Recommend (c)*.
3. **Messages waiting over 24 hours.** (a) Leave them, warned. (b) Answer them all, days late after an old backup. *Recommend (a)*, the cutover's policy.
4. **Schedules after a restore.** (a) Fire the latest slot since the backup again. (b) `--skip-missed`: no repeats, and a slot nobody ran is lost too. *Recommend (a)*.
5. **A restored database on a kept Temporal.** (a) Documentation only. (b) A boot counter in both Postgres and the namespace's `data` map, refusing when Temporal's is ahead. *Recommend (a)*.
6. **Detecting a running `serve`.** (a) The connection name, with its residual. (b) A lock held for `serve`'s lifetime: exact, but a dropped connection can stop a healthy `serve`. *Recommend (a)*.
7. **Replacing a stored key.** No command replaces an LLM provider's key or the bot token in place, though the store can (`putSecret` updates by name). (a) The procedure's steps, which delete model routes or sessions. (b) `cogmo secrets set <name>`, the value from stdin, refusing an unknown name: about 100 lines with tests, no schema change; it replaces both steps for a key alone. *Recommend (b)*, in its own PR; the owner decides.
