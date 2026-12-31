# Rebuilding from an Empty Temporal `[confirmed]`

Temporal's databases are not backed up. When they are lost, or when cogmo's database is restored from a backup and Temporal is ahead of it, the operator gives Temporal an empty start and runs `cogmo temporal rebuild`; the next `serve` re-arms the work from Postgres. The operator's steps are in `deploy.md`: [Losing Temporal's databases](../deploy.md#losing-temporals-databases) and [Restoring Cogmo's database](../deploy.md#restoring-cogmos-database).

The [cutover from Inngest](orchestration-temporal.md#cutover-confirmed) is the same mechanism under another kind: the same table, runner, steps and place in the boot. Paths are relative to `apps/server/src/`.

## Decisions

- **One mechanism.** An `orchestration_cutovers` row says "this database's work was handed to this Temporal namespace". The cutover is the first row, each rebuild another.
- **A namespace's id tells an empty Temporal from the one the boot knows.** The server mints it at registration and `describeNamespace` returns it, so a namespace created again under the same name has another id.
- **Temporal is never restored from a dump.** That keeps the id, so nothing detects it, and its workflows resume at positions Postgres has passed. For the same reason a restored cogmo database never keeps its old Temporal. Documentation forbids both; a boot counter kept in both systems could detect the second and isn't built.
- **The command records, the next boot re-arms**, since the steps need the boot's sandbox, secrets and dispatcher, and nothing admitted.
- **`serve` refuses a namespace it wasn't handed to.** Rebuilding by itself whenever the namespace is empty would let a mistyped address abandon live turns and fail running tasks, their workflows still open elsewhere.
- **A held turn is abandoned, never continued.** Continuing it would share its leases, pauses and tool rows with a second execution. A stage's run restarts the stage ([Stages](#stages)) instead of failing.
- **A conversation whose newest waiting message is over 24 hours old isn't woken**, only warned about: answering everything after an old backup would reply days late. The bound is on the newest message alone, so its wake covers older ones in the same conversation, though a turn answers one source's messages at a time. It doesn't reach a held turn, whose settlement wake retries its messages whatever their age.
- **After a restore, a schedule's latest slot since the backup fires again**, instead of skipping one nobody ran.

## The unit

One handover, durable id `namespace_id`: a row of `orchestration_cutovers` (`agent/store/schema/cutovers.ts`).

| Column | Type | Notes |
|-|-|-|
| `kind` | pgEnum `cutover_kind`, NOT NULL | `inngest_to_temporal`, `temporal_rebuild` |
| `status` | pgEnum `cutover_status`, NOT NULL | `rearming`, `done`, `superseded` |
| `namespace_id` | text NOT NULL | The id the server gave the namespace |

```sql
UNIQUE (namespace_id)                                                        -- a namespace is handed to once
CREATE UNIQUE INDEX uq_orchestration_cutovers_inngest ON orchestration_cutovers (kind)
  WHERE kind = 'inngest_to_temporal';                                        -- at most one cutover
CREATE UNIQUE INDEX uq_orchestration_cutovers_current ON orchestration_cutovers ((true))
  WHERE status IN ('rearming', 'done');                                      -- one current row
```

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

The insert is `ON CONFLICT DO NOTHING` with no target, so each of the three unique indexes stops it. The supersede comes first, for the current-row index. A guard that misses, or an insert that finds a row naming N, throws and rolls both back, and the command reads again and answers. Every transition runs under the bootstrap lock. Any other is illegal; `superseded` is terminal.

**What the boot does**, checked after the core stage (migrations, the skills repo's bootstrap) and before the sandbox stage, and again under the lock before the steps:

| Current row | The boot |
|-|-|
| None, table empty | Inserts the cutover's row and re-arms: an upgrade or a fresh install |
| Names N, `rearming` | Re-arms |
| Names N, `done` | Starts |
| Names another namespace | Refuses, with both ids and the two causes: the address or namespace is wrong, or Temporal was created again and needs `cogmo temporal rebuild`. No handover row is written and nothing is sent |

A one-shot command that publishes to Temporal (`withPublisher`) refuses the last case the same way, so it can't start a workflow in a namespace waiting for its rebuild. `cogmo turn resume` and `turn abandon` make no check: they update a workflow by id and start none.

## The steps

Both kinds run one list (`agent/cutover/handover-steps.ts`), in this order, over rows created before the handover row. A cutover's first pass finds nothing for steps 1, 2, 5 (a cooldown 2.x wrote has no `writeKey`), 6 and 10, every gate at waiter 0 and every run in phase `none`.

| # | Step | Re-arm |
|-|-|-|
| 1 | **Held chat turns** | `abandonTurn`, as the reconciler does: `failed` `abandoned`, no cooldown |
| 2 | **Settlements** `owed` or `redriven` | `inbound/ready` recorded under `turn-settled-<turnId>`, which admits the deferred rows, and the turn's own when it was `abandoned` or `released`; step 1's included. The status stays: Consume takes either |
| 3 | **Idle timers** | `response/ready`, `response-ready-<messageId>` |
| 4 | **Waiting inbounds** | `inbound/arrived` for each conversation's newest, `inbound-arrived-<inboundId>` |
| 5 | **Cooldown lapses**: one consecutive failure, a waiting row, `lastErroredAt` within the bound | `conversation/cooldown/lapse-armed`, `cooldown-lapse-armed-<writeKey>`, unless `owed_events` holds it. The workflow sleeps the cooldown's length (60 s) and checks the epoch, so it wakes the rows whether the deadline is ahead or past |
| 6 | **Scheduled fires** still `owed` | `agent/scheduled-task.fire`, `<taskId>:<slot>`; admission skips an expired one |
| 7 | **Parked gates** | `gate(w)` → `gate(w + 1)` with its owed `pipeline/gate.pending`, w read from the listing and compared under the row's lock, so a gate that has moved on is left |
| 8 | **Coding tasks** | By status ([coding-delegation.md → Cutover re-arm](coding-delegation.md#cutover-re-arm)) |
| 9 | **Running stages** | [Stages](#stages) |
| 10 | **Open skill drafts** | `skills/draft.wake`, `skill-draft-wake-<draftId>-handover-<cutoverId>`. The draft's workflow reads its row and goes on ([skill-drafts.md → The workflow](skill-drafts.md#the-workflow)), after step 8 has settled its task or owed the task's next run |

Steps 1, 2, 5, 6, 7, 9 and 10 record owed events, which the relay publishes after `done`; 3, 4 and part of 8 call the dispatcher. No worker runs until `done`, so only the order of signals to one window matters: idle before inbound, so a newer inbound cancels the timer. After `done` come the relay, the channels, the Schedules' reconcile and the worker.

**The fence.** The bootstrap lock is lost with its connection, and another boot can then finish and start serving while this one runs on. So each transaction a step writes in first reads its handover row `FOR SHARE` and stops the boot unless it is still `rearming`. The move to `done` needs that row, so it waits for a step's transaction in flight; a transaction whose snapshot predates it raises `40001`, retries, and reads `done`. An effect outside any transaction, a dispatcher call or one step of a task's sandbox teardown (a kill, a container, network or volume removal, the askpass release), reads the row just before. Residual: the one effect already past its check when the row moves. It sends one item twice, under its fixed id, or takes one object, or the askpass dir, of a task the other boot is running, which can fail its run.

**Repeats.** A boot that runs the steps again abandons what turns of steps 1 and 9 the last pass left held; records the same owed ids, still pending; and lands on the same workflow ids. A gate moves once more, as after repeated `cogmo pipeline resume`: an earlier waiter stops at the next check that succeeds, and a timeout it still sends when that check fails is refused as another waiter's. A settlement, lapse, fire, stage or draft event already recorded is left as it is, whatever its payload (`oweAgain`, `agent/cutover/owe-again.ts`). One found `refused` is not counted as re-armed: the step logs its id at error, for `cogmo events owed retry`. Settlements, cooldown lapses, scheduled fires and skill-draft wakes are recorded in batches, a transaction each, so a backlog fits a statement's parameters, and a pass that stops between two is completed by the next.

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
| **An `owed` reply delivery** | The reconciler: an unknown owner of a row created before the current handover is lost with its Temporal, so the reply is sent, up to 50 a run, every 5 minutes. A later row's is left. The scan reads only rows younger than the namespace's retention (720 h): an older reply stays in the transcript alone |
| Boundary holds; skill runs; Observer fires; Schedules and cron ticks | `boundary-janitor`; `skill-runs-sweeper`; the next idle timer, or `cogmo observer backlog --send` for conversations that won't have one; the Schedules' reconcile at boot, and the tickers' due rows |

## The command

`cogmo temporal rebuild`, run while `serve` is stopped, once the new namespace exists. It takes no option, sends nothing, and checks in this order, from the second row under the bootstrap lock. After the first row it runs the core stage, so even a refusal may have applied migrations or committed to the skills repo:

| Finding | Answer | Exit |
|-|-|-|
| No `orchestration_cutovers` table, read before any migration, or no row in it | Refused: nothing was handed to Temporal yet. Start `serve`, which does the upgrade ([Upgrading](../deploy.md#upgrading-to-the-temporal-major)) | 1 |
| Temporal unreachable, or no such namespace (one just created may take a moment to appear) | The boot check's message | 1 |
| Another session on this database is a `serve` | Refused: stop it | 1 |
| The current row names N, `rearming` | `already recorded; start serve` | 0 |
| The current row names N, `done` | Refused: this namespace holds this database's live work. If the database was restored, or Temporal is not trusted, create the namespace again first | 1 |
| A `superseded` row names N | Refused: an earlier rebuild left this namespace; create it again | 1 |
| The server can't count what N holds yet | Refused, with why: run it again | 1 |
| N holds any workflow or Schedule | Refused, with the counts: another deployment's namespace, or one that has taken work | 1 |
| Otherwise | The row; the steps' item counts; `start serve to re-arm` | 0 |

The counts are taken in the transaction that writes the row, under each step's name; the settlements leave out those the held turns will owe. Ids and counts only, here and in the boot's `cutover re-arm done` line, which gains the kind. There is no `--force`: a re-arm beside live workflows abandons running turns and answers twice.

- **Emptiness** needs two reads, `countWorkflowExecutions` with no filter and a Schedule list, since a plain count leaves Schedules' own workflows out (`converter.go`, v1.32.2, filters on `TemporalNamespaceDivision`). It is checked only at the insert. Residual: visibility "can briefly return stale results" ([docs](https://docs.temporal.io/visibility)), so a workflow started seconds before goes unseen.
- **A running `serve`** is found in Postgres, whichever Temporal it polls: it names its connections (`application_name`), and the command looks for one in `pg_stat_activity` on its database, which a role can read for its own sessions ([PostgreSQL](https://www.postgresql.org/docs/18/monitoring-stats.html)). postgres.js lets a name in the URL win over its options, so `serve` drops that parameter from `DATABASE_URL` first, and the command names its own connections the same way, never `serve`'s. It is a check, not a lock: a lock is exact, but a dropped connection could then stop a healthy `serve`. Residual: a `serve` idle and holding no connection (the relay opens one every 30 s), behind a pooler that hides the name, on the database a restore replaced, or started just after.

## Failure modes

| Crash point | State left | Why it is safe, or the residual |
|-|-|-|
| The command dies before or after its commit | The old current row, or `rearming` on N | Run it again; after the commit it answers `already recorded` |
| The command's lock connection dies, and a `serve` boots | The rows moved, or not | A write that misses decides again, looking for a `serve` first. One that starts after that look is the check's residual |
| `cogmo model refresh` checks the namespace, then a rebuild commits | A refresh workflow in the namespace left behind | Lost: the catalog's own Schedule refreshes it every six hours |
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
| A coding task's work in `planning`, `executing`, `verifying` or `pushed` | `failed` `cutover_abandoned`, announced; its tree stays, and a `pushed` task's open PR is attached. With no coding sandbox configured, so do the tasks that would otherwise continue: `queued`, `pending_fix`, `pending_verify`, and `awaiting_approval` once approved or needing no approval |
| A message waiting over 24 hours | `turns:open` warns, since it reads rows after the cutover from Inngest, whatever rebuilds follow; the next message or `cogmo turn wake <conversation-id>` |
| A gate tap accepted and not resolved; a gate's keyboard published and not posted | The gate's timeout, or a tap on a keyboard that is there |
| A skill cron fire its ticker had advanced and published | The next slot |
| **A skill's registration** after its coding task reached `pr_open` | Until `cogmo skills register <branch>` by hand, whose schedule runs as the install's owner with the default profile, not as the task's user and profile. A skill draft's task isn't affected: the draft's workflow registers it |
| A scheduled skill's result, published and not sent | `skill_runs` keeps the output |
| A failure or skill deploy notice, or a boundary prompt's edit, published and not run | The row says what happened |

`cutover_abandoned` keeps its name; its user-facing text, "An upgrade or a recovery abandoned the run", is true of both kinds.

## A restored cogmo database

**It needs an empty Temporal first, and nothing more from the mechanism.** The empty start is required: ids derived from rows recur. After a restore the same run reaches `pipeline-stage-due-<runId>-…`, the same task `task-start-<taskId>`, the same schedule `<taskId>:<slot>`, and a Temporal that kept them refuses each for the 720 hours of retention (`REJECT_DUPLICATE`), silently. Its open workflows would write from positions the rows don't have.

The restored database names an older namespace, so `serve` refuses the new one until the rebuild, which re-arms the state as of the backup. The world outside is ahead of it. The procedure in `deploy.md` covers access, what had been switched off, repeated runs, approval buttons (which name a run or task, not the message, so a newer one decides on text the user may not have read) and Direct clients (which poll past their own last position). The rest is:

| Ahead | After the rebuild |
|-|-|
| **Telegram's offset** | Kept by Telegram: updates confirmed since the backup are lost. Unconfirmed ones arrive, up to 24 hours old |
| **Sandbox containers** | The orphan pass removes those of an instance this database doesn't know; the re-arm removes a re-run task's |
| **Branches and PRs** | A re-run task pushes without force: over a branch that moved it fails `branch_conflict`; an open PR is adopted |
| **Connector jobs** | The job id is the same, but a connector may forget a job once its result was acknowledged ([connectors.md](connectors.md) → connector rule 2), and then runs and bills it as new work |
| **Hindsight** | Facts of turns the database lost stay. A turn observed again replaces its own documents, whose ids come from the turn |
| **Object storage, the skills repo's remote** | Newer objects are orphans, which nothing deletes; a deleted one renders its placeholder. A remote that is ahead reads `diverged` until the owner resolves it |

**Rows older than the bounds.** After an older backup, waiting messages warn on `turns:open`, and a conversation is observed after its next reply. A held turn's message is answered however old, and events still in the backup's `owed_events` are published, their guards deciding.

**A 2.x backup** has no handover: starting `serve` is the [upgrade](orchestration-temporal.md#cutover-confirmed) again, on an empty Temporal, with its guards.

## Tests

| What | Where |
|-|-|
| The indexes, the supersede, each boot case, each row of the command's table | `agent/store/cutovers.test.ts`, `agent/cutover/*.test.ts` |
| Each step but the skill drafts' over PGlite: what it moves, what it leaves, and that a second run is safe (a gate takes a new waiter generation on each pass; that the older waiter exits is `agent/pipeline/gate-generations.integration.test.ts`) | `agent/cutover/rearm-*.test.ts`, `abandon-held-turns.test.ts` |
| The fence with two connections, both orders | `agent/cutover/handover-fence.integration.test.ts` |
| End to end: a held chat turn, a stage mid-loop, a parked gate and an owed fire; a boot killed mid-steps; a second loss after `done`; a database restored onto a new namespace; no planted message text in any history the rebuild starts | `agent/cutover/rebuild.integration.test.ts` |
| A running `serve` refuses the command; a Schedule alone, and a closed workflow alone, make a namespace not empty | `cli/temporal-rebuild.integration.test.ts` |
