# Skill drafts `[confirmed]`

You ask for a skill in chat, approve what it may do, and later approve the result. In between Cogmo writes it with one coding task, whose own checks and fix passes do the correcting. When that isn't enough, the draft stops and asks.

This page is what is built. The verify stage, automatic rounds, reviewers, edits of a live skill and deadlines are not: [skills-authoring.md → Build steps](skills-authoring.md#build-steps) designs them, each as columns, enum values and transitions on the same row.

## What the user sees

| Step | In the chat |
|-|-|
| Asks for a skill | The agent settles what is unclear in conversation, then calls `draft_skill`. A **spec card** arrives: what the skill does, its inputs, outputs and examples, and everything it may touch. Buttons: Approve, Abandon |
| Wants it different | Says so. The agent calls `draft_skill` again and posts a new card; the old one's buttons stop working |
| Taps Approve | The card says the skill is being written. Nothing more is posted until it is ready or stuck; `/skills` shows where it is |
| It is ready | The **approval card**, the one every pending deploy has: declared and detected effects, hosts, secrets, dependencies, schedule. Buttons: Approve, Deny |
| Wants the result different | Denies it. The draft stops with its code kept: say what to change and approve a new spec card, or Retry, or Abandon |
| It is stuck | A **stuck card**: what went wrong, in the words the coding task or register used. Buttons: Retry, where trying again can help, and Abandon |
| Changes their mind | Abandon on a card, or `/skills abandon <name>` while there is none |

Every coding task is bought by a tap, and a tap buys at most one: Approve the first, a Retry another where one is needed. A task is at most four Claude sessions of 30 minutes ([coding-delegation.md → What a task can cost](coding-delegation.md#what-a-task-can-cost)).

## Scope

**New skills only.** `draft_skill` refuses a name that has gone live (`skill_exists`). An existing skill is changed as today, by `delegate_coding` on the skills repo and the auto-register. An edit needs the live version's spec in front of the agent, a card that shows the difference, and a guard on the version it started from; it is a later step, and with it `delegate_coding` refuses the skills repo and `register_skill` goes.

**Who and where.** The owner, in a private chat on a channel that tells its senders apart. `draft_skill` needs a user turn, and reads in its transaction the conversation and the session of every inbound the turn consumed:

- a conversation that isn't the installation owner's: `not_owner`;
- a conversation that isn't private, or an inbound from a channel whose `identity_mode` is `fixed` (Direct, the web UI): `channel_identity_shared`, naming a private Telegram chat as the place to ask.

The draft keeps the chat it was asked for in, the channel's type and `platform_address`, and posts everything there. `/new` changes the conversation and not the chat, and a repeated setup replaces the `channels` row and not its type, so nothing has to follow either. The spec card's and the stuck card's buttons check that the tapper resolves to the draft's owner; the approval card's check what every deploy's do, that the tapper is the [installation's owner](transport/identity.md#allowlist-enforcement-confirmed). The CLI can decide the deploy too, and either decision wakes the draft.

**A private profile starts no draft.** Any profile whose tool set offers a skill sees its name and description, so `draft_skill` is one of the tools a [private profile](agents.md#private-profiles-confirmed) never offers, and `Service` refuses it there, a revision included. A draft begun before the profile was marked goes on, as a coding task does: what it carries is the spec its owner approved.

## Choosing the tool

The model chooses between `draft_skill`, `delegate_coding` and neither from `SKILLS_PROMPT_GUIDANCE` and the two tools' descriptions. `src/skills/draft/draft-skill.live.test.ts` measures the choice ([testing.md](testing.md#live-tests-confirmed)): 18 labelled requests, eleven of them without the word "skill", through the production prompt with stubbed effects.

The pass mark, over all samples of at least two runs:

- **Neither:** every sample calls no authoring tool, and calls the other tool where the request names one.
- **A new skill, and a change to a live one:** at least 90% of each call the right tool, with a call it accepts.
- **Unclear:** at least 80% ask first and call no authoring tool.
- **The wrong tool** (an authoring tool the request doesn't call for): at most one sample.
- No request fails in most of its samples.
- **A result the user should receive at set times:** most plans set `schedule`, whose runs send the user what they return ([skills-runs.md → Scheduled results](skills-runs.md#scheduled-results-confirmed)).

Measured on Claude Sonnet 5.6 on 2026-12-29, two samples of each request, about $0.01 a sample. All 36 are right, the sentences on a skill's own schedule included:

| | |
|-|-|
| New skill: drafted | 10/10 |
| Live skill: delegated | 8/8 |
| Neither | 10/10 |
| Unclear: asked first | 8/8 |
| Wrong tool | 0/36 |
| Result on a clock: a schedule of its own | 2/2 |
| Another new skill: a schedule nobody asked for | 0/8 |
| Turns with a refused `draft_skill` call | 0/10 |

It covers one-turn requests in English, on that one model. It doesn't cover a changed plan, a denied result, the plan's quality once written, a scheduled skill that should stay silent when there is no news, or delivery, since the effects are stubbed. The test doesn't assert that other plans have no schedule: that row was read from its log.

## The spec

`SkillSpecSchema`, one JSONB column:

- `manifest`: the frontmatter of `SKILL.md` as `SkillManifestSchema` has it, without `inputs` and `outputs`, which `skill.py`'s models define;
- `behaviour`: what the skill does, in prose, for the author;
- `inputs`, `outputs`: name, type, description, and whether it is required;
- `examples`: one to five, each an input and what should come out.

The whole takes 64 KB at most as JSON: the task's goal holds it, and the goal is the commit's message.

The tool offers the model a plainer shape of the same fields, without the schema's patterns and without what few skills need (`isolation`, `triggers`, `cpu_shares`, the cost fields), and parses each call with `SkillSpecSchema`. The tool refuses, as issues the agent can answer and with nothing written: a spec that doesn't parse; a name one of Cogmo's own tools has, or that starts with `mcp__` or `subagent__`; a name that has ever gone live, by any `live` or `rolled_back` deploy, so that one only denied is free; a name with a pending deploy, or with an open draft past its card (one at `specifying` or `blocked` is [revised](#transitions) instead, unless a task that may still run holds it: `task_unsettled`); a schedule that isn't a valid five-field cron or never comes round, or one with a required input, since a scheduled run is given none; no `coding_repos` row for the skills repo; no coding sandbox.

**A card shows every permission or there is no draft.** A spec whose rendered permissions exceed 2,500 characters is refused, and the card shows the rest of the spec whole too, over several messages if need be, with its buttons under the last. A card posted by 4.1.0 or before may have cut the prose; its Approve then says so and approves nothing, and asking for the skill again posts a whole card. A secret is listed with what the skill receives, its value or a placeholder for one destination, as a deploy's facts say it ([skills-egress.md → Egress proxy](skills-egress.md#egress-proxy)), and marked when Cogmo doesn't store it yet. While the egress proxy is off, a container-tier skill's own code can reach any host, and the card says so. The limit is measured at the longest these lines get, since the proxy or the store can change before the card is posted.

**The code can't declare more than the card said.** The task's goal carries the manifest and says the frontmatter must equal it. `prepareRegister` takes the approved manifest and refuses a tip whose own differs, `inputs` and `outputs` aside: `spec_drift: <field>`. The coding task's pre-submit passes it too, for a `skill_draft` task, so a drift gets what is left of the task's two fix passes, unless an earlier pass refused the same tip under the same release, which fails at once. What the code does beyond its manifest is looked for by register's gates and classifier, as for any skill; `[residual]` their rules know only the imports and calls they name, so a third-party SDK they don't name can get past them. `[residual]` Nothing compares the models' schemas with the card's input and output lists; the verify stage does.

## The unit

A `skill_drafts` row, by its UUIDv7 `id`: one request for one skill, from the first card to its end. The row is the lifecycle, and `skillDraftWorkflow` only drives it: each pass reads the row and does what its status owes.

| Status | Meaning | Waits on |
|-|-|-|
| `specifying` | The spec card is out | the owner |
| `authoring` | A coding task is writing the skill, or is waiting for the skills repo's one slot | the task |
| `registering` | The task's commit is being registered | an activity |
| `awaiting_approval` | Its deploy is pending | whoever may decide a deploy |
| `blocked` | It can't go on by itself; `blocked_reason` says why | the owner |
| `live` | Terminal: the deploy went live | |
| `abandoned` | Terminal: the owner ended it | |

```mermaid
stateDiagram-v2
  [*] --> specifying: draft_skill
  specifying --> specifying: revise
  specifying --> authoring: Approve
  authoring --> registering: PR open
  registering --> awaiting_approval: deploy pending
  awaiting_approval --> live: deploy approved
  awaiting_approval --> blocked: deploy denied
  authoring --> blocked
  registering --> blocked
  blocked --> authoring: Retry
  blocked --> registering: Retry
  blocked --> specifying: revise
  specifying --> abandoned: Abandon
  authoring --> abandoned: Abandon
  registering --> abandoned: Abandon
  blocked --> abandoned: Abandon
```

`specifying`, `awaiting_approval` and `blocked` are the **parked** states. They have no deadline: an open draft holds only its own name, and `/skills` lists it.

### Per-state data

`state` is `SkillDraftStateSchema`, a union on `status`, tied to the column by a CHECK.

| Status | Holds |
|-|-|
| `specifying` | `cardPostedAt` |
| `authoring` | `taskId`, null while no task is admitted; `findings`, what the next task is told |
| `registering` | `taskId` |
| `awaiting_approval` | `taskId`, `deployId`, `cardPostedAt` |
| `blocked` | `taskId`, the task it speaks of, or null; `retry`, the `authoring` or `registering` data Retry restores, null at `skill_exists`; `cardPostedAt` |
| `live` | `taskId`, `deployId` |
| `abandoned` | nothing |

### Transitions

Each is a use case in `src/skills/draft/` and one conditional UPDATE on `id`, `status` and `park_seq`, returning whether it happened. An **edge** transition is a person's and owes the [wake](#the-wake) in its transaction; an **activity** transition is the workflow's. `park_seq` grows by one on every entry to a parked state and is in the spec and stuck cards' buttons, so a card from an earlier park matches no row, and neither does an activity from before a Retry. An activity's guard also holds the `attempt` it read, which admission changes: one whose result was lost after it admitted a task can't be followed by a park that forgets the task.

| Transition | By | Guard, beyond status and `park_seq` | Writes |
|-|-|-|-|
| insert → `specifying` | edge: `draft_skill` | [Scope](#scope) and [The spec](#the-spec) | the row at `park_seq` 0, `attempt` 0 |
| `specifying`, `blocked` → `specifying` | edge: `draft_skill` with the name of an open draft | the same; the call's key isn't the row's; `retry` holds no task that may still run (`authoring` with a `taskId`, only after `internal`), which Retry or Abandon settles first | `spec`, `idempotency_key`, `park_seq + 1`, no card posted |
| `specifying` → `authoring` | edge: Approve | | `taskId` null, no findings |
| `authoring` without a task → with one | activity: `startDraftTask` | the name has never gone live; admission has a slot | in one transaction, which locks the draft's row under its guard before it admits, and moves nothing when admission refuses: the `coding_tasks` row under `skill-draft:<draftId>:<attempt + 1>`, its owed start, `attempt + 1`, `taskId` |
| `authoring` without a task → `blocked` | activity: `startDraftTask` | the repo or the sandbox is gone, the seed's commit can't be fetched, or the name went live | `repo_unconfigured`, `sandbox_unavailable`, `commit_unavailable`, `skill_exists` |
| `authoring` → `registering` | activity: `settleDraftTask` | the task is `pr_open` | `taskId` |
| `authoring` → `blocked` | activity: `settleDraftTask` | the task is `failed` or `cancelled` | [Why it stops](#why-it-stops) |
| `registering` → `awaiting_approval` | activity: `registerDraft`, in register's transaction | register filed the deploy | `deployId`, `park_seq + 1` |
| `registering` → `blocked` | activity: `registerDraft` | register refused, or could not run | [Why it stops](#why-it-stops) |
| `awaiting_approval` → `live` | activity: `settleDraftDeploy` | the deploy's row is `live`, or `rolled_back` since | |
| `awaiting_approval` → `blocked` | activity: `settleDraftDeploy` | the deploy's row is `denied` | `denied`, `park_seq + 1`; Retry restores `authoring` without a task |
| `blocked` → `retry`'s status | edge: Retry | the reason has a Retry | `state.retry` |
| `specifying`, `authoring`, `registering`, `blocked` → `abandoned` | edge: Abandon. A card's button matches only the parked state and `park_seq` it was posted for; `/skills abandon` takes any of the four | | the draft's task cancelled (`cancelTaskIfActive`), in the same transaction |
| `authoring`, `registering` → `blocked` | activity: `parkDraft` | the stage's activity ran out of attempts | `internal`; Retry restores the state as it was |

No other transition is legal. Abandon in `awaiting_approval` answers that the deploy is denied first, which parks the draft.

### Why it stops

`blocked_reason` is a `pgEnum`. Findings are masked and bounded where they are written.

| Reason | When | Retry |
|-|-|-|
| `checks_refused` | The task ended `verify_failed`, `verify_timed_out`, `install_failed` or `presubmit_refused`, after its fix passes, or sooner where another couldn't help; or register refused the commit | a new task, told the findings |
| `task_failed` | Any other failure of the task. The card uses the words a user's own task gets, with a usage limit's reset time when the CLI gave a plausible one | a new task |
| `task_cancelled` | `cogmo coding cancel` | a new task |
| `main_moved` | `main` left the task's base, found by the task (`presubmit_stale_base`) or by register | a new task |
| `denied` | The deploy was denied: the result wasn't right, or `main` moved and the approve was refused | a new task |
| `repo_unconfigured`, `sandbox_unavailable` | Admission has nowhere to run a task | admission again |
| `commit_unavailable` | The task's commit can't be fetched into the local repo | the same step again |
| `register_unavailable` | A check could not run (an index that is down, the egress proxy), or another deploy of the skill is pending | register again |
| `skill_exists` | The name went live by another way | none; Abandon |
| `internal` | A bug or a timeout, logged | the same step again |

A new task starts from local `main` with the skill's directory as the draft's latest task that published left it ([the seed](coding-delegation.md#the-seed-confirmed)), so a retry, or a spec revised after a denial, continues the work rather than starting over. With nothing published it starts from `main` alone, and the seed can still carry an earlier attempt's findings.

### The wake

`skills/draft.wake { draftId }` says "read the row again" and nothing else. It is an [owed event](owed-events.md), and the function `skill-draft` takes it as an [entity](orchestration-temporal.md#entity-workflow) keyed by the draft. It is owed by every edge transition, by an approve or deny of a deploy an open draft waits on, in that transaction, and each hour by `skill-draft-sweep` for every open draft, so a draft whose workflow died goes on within the hour. A Temporal rebuild owes one per open draft, after the coding tasks' step ([temporal-rebuild.md](temporal-rebuild.md)).

Ids: `skill-draft-wake-<draftId>-insert`; `-tap-p<park_seq>`, by the park the tap leaves; `-revise-p<park_seq>`, by the park the revision makes; `-abandon`; `-deploy-<deployId>`; the sweep's and the rebuild's end in their run's id.

## The workflow

```text
loop:
  woken = false
  view = readDraft                          # status, whether a task or a posted card is there: no text
  specifying, blocked → postDraftCard unless posted; wait for a wake, or 10 min after a failed post
  awaiting_approval   → settleDraftDeploy; if still pending, as above
  authoring, no task  → startDraftTask; busy: wait for a wake or 5 min
  authoring, a task   → settleDraftTask; running: wait for a wake or 2 min
  registering         → registerDraft
  terminal            → finishDraft; return
  no row              → return               # only a reset database
  continue as new when the server suggests it, with the draft's id
```

| Activity | Does | Timeout / heartbeat | Attempts | Idempotent by |
|-|-|-|-|-|
| `readDraft` | Reads | 30 s | 10 | |
| `postDraftCard` | The channel action, then `cardPostedAt` | 1 min | 1 | the stamp, conditional on the status and `park_seq` it read; a crash between the two posts the card twice, with the same buttons |
| `startDraftTask` | Fetches the seed's commit, then admits the task | 2 min / 30 s | 5 | the task's key; a repeat reads `stale` |
| `settleDraftTask`, `settleDraftDeploy`, `parkDraft` | One transition | 30 s | 10 | the guard |
| `registerDraft` | Fetches the commit (`fetchTaskTip`), registers it | 10 min / 1 min | 2 | the deploy and the draft's move are one transaction; a repeat reads the draft first and answers `stale` without running the checks |
| `finishDraft` | Closes the PR of every task of the draft but the deployed one (`closeTaskPr`), and deletes their refs | 5 min / 1 min | 3 | closing a closed PR does nothing |
| `oweDraftWakes` | The sweep | 30 s | 5 | the wakes' ids |

- Arguments and results are ids, statuses and counts. The spec, the findings and the skill's name don't reach Temporal. They do leave Postgres: the task's prompt carries the whole spec and the masked findings, and the goal becomes the message of the commit it publishes.
- A stage's activity that fails through its attempts is caught, and `parkDraft` parks the draft. When `readDraft`, `parkDraft` or `settleDraftDeploy` does, the loop waits five minutes and starts over. `finishDraft` failing is logged: `[residual]` a PR may stay open.
- **`registerDraft`** runs register on the task's `published_commit`, never a branch, with the approved manifest and the draft's id and `park_seq`. A deploy of a draft is filed `approve` whatever the classifier said, in the row and in its classifier log, with the reason `no_review_panel` if it isn't there. Register's transaction locks the draft's row under its guard first, so a draft abandoned meanwhile makes it write nothing, and it moves the draft once the deploy is filed. For credentials it is a draftless register, with its own `skill_register_sessions` row where the egress proxy is on.
- **One writer.** Any other register of a skill with an open draft is refused, `draft_open`.
- Approve and deny find the draft that waits on a deploy by `state->>'deployId'`.
- The approval card is the existing `post_skill_deploy_outcome` action, sent to the draft's chat alone. After a denial the card says that the draft kept its code. A card too long to show whole has no buttons and names `cogmo skills approve` and `deny`. The others are `post_question`s ([transport/adapters.md](transport/adapters.md) → Channel actions). A stuck card quotes as much of the findings or the task's failure as one message holds.

## Failure modes

| Crash point or race | State left | Why it is safe, or the residual |
|-|-|-|
| `draft_skill` runs again after its commit | the same row | recovered by `idempotency_key`; the wake has the same id |
| A replayed `draft_skill` call lands after a later revision | `specifying`, the older spec | `[residual]` a new card shows it, and nothing starts without its Approve |
| A register of the name commits as the draft is inserted | a draft beside a live or pending version | the two transactions don't see each other. `startDraftTask` and register look again: `skill_exists`, or `register_unavailable` until the deploy is resolved. `[residual]` at most one task spent |
| Two calls for one name at once | one row | the partial unique index on `skill_name`; the later call runs again and revises the draft the first opened, as it would have a moment later |
| An edge transition commits, Temporal is down | moved, the workflow asleep | the wake is owed; the relay delivers it |
| Two taps, or a tap on an old card | the first one's | the button's state and `park_seq`; the second is told what the draft is now |
| A wake of an ended draft is delivered again, long after `finishDraft` | `abandoned` or `live` | the refs and closed PRs stay as they are. `[residual]` a PR the owner reopened in between is closed again |
| The owner revises while a card is being posted | `specifying`, `cardPostedAt` null | the stamp carries the old `park_seq` and misses, so the new card is posted next |
| The owner revises a draft parked at `internal` whose task may still run | `blocked` | refused, so no task goes on for a replaced spec, and a replayed call can't cancel one |
| A card isn't posted | parked, `cardPostedAt` null | tried again every 10 minutes; `/skills` lists the draft |
| An activity commits, its result is lost | moved | the repeat reads `stale`, and the next pass reads the row |
| `startDraftTask` dies before its commit | `authoring`, no task | one transaction holds the task, its start and the draft's move |
| Another task holds the skills repo's slot | `authoring`, no task | tried every 5 minutes. Two admissions at the same moment can both pass, as for any task; the later one ends at `main_moved` at worst. `[residual]` a user's own task waiting on its plan holds it until answered; `/skills` says the draft waits |
| The process dies while the task runs | `authoring` | the task's run goes on, or its exit fails it `run_terminated` and the draft parks at `task_failed` |
| Nothing ends the task (its lane terminated by hand, its owed start refused) | `authoring` | `[residual]` it waits; `/skills` shows since when, and Abandon ends it |
| The process dies during `registerDraft` | `registering`, or moved | before the commit it runs again; after it the repeat reads `stale` |
| Abandon while register runs | `abandoned` | register's transaction finds the draft moved and writes nothing |
| The draft's deploy is approved or denied from the CLI | `live` or `blocked` | the same use cases owe the wake |
| Approve is refused because `main` moved (another deploy, or a release that changed the skills repo's toolchain) | `awaiting_approval` | the deploy stays pending. Deny parks the draft, and Retry has the code written again on the new `main`. The [approve-time merge](skills-deploy.md#deploy-lifecycle-confirmed) will spare that task |
| Setup replaces the channel while a draft is open | unchanged | the draft names the channel's type, and the next card finds the new row. Without a channel of that type a card stays unposted and is tried again. `[residual]` setup makes one channel of a type; with a second added by hand, cards go through the older |
| The workflow is terminated or lost, or Temporal's databases are | the row | the sweep's next wake, or the rebuild's, starts one |
| A release changes the workflow with runs open | the row | changed commands go behind `patched()`; a run starts from the row |
| Rolled back to 3.1 | the row waits | that release has no such workflow: an open one stalls, and a wake still owed is refused there and stays listed. A task in flight ends and nothing registers it; a pending deploy can be denied, but its approval is refused once that release has committed its own toolchain to `main`, as above. After the upgrade the sweep wakes every draft. Rolling back to 3.0.0 first needs every draft's task cancelled ([coding-delegation.md](coding-delegation.md#failure-modes)); `deploy.md` says how |

## Table

```sql
CREATE TYPE skill_draft_status AS ENUM ('specifying', 'authoring', 'registering', 'awaiting_approval', 'blocked', 'live', 'abandoned');
CREATE TYPE skill_draft_blocked_reason AS ENUM ('checks_refused', 'task_failed', 'task_cancelled', 'main_moved', 'denied',
  'repo_unconfigured', 'sandbox_unavailable', 'commit_unavailable', 'register_unavailable', 'skill_exists', 'internal');

skill_drafts (
  id               UUID v7 PK,
  skill_name       TEXT NOT NULL,            -- UNIQUE WHERE status NOT IN ('live', 'abandoned')
  owner_user_id    UUID NOT NULL REFERENCES users(id),
  channel_type     TEXT NOT NULL,            -- a channels.type; no FK, since setup replaces the row
  platform_address TEXT NOT NULL,            -- with channel_type, the chat it was asked for in
  status           skill_draft_status NOT NULL,
  attempt          INT NOT NULL,             -- coding tasks started
  park_seq         INT NOT NULL,
  spec             JSONB NOT NULL,           -- SkillSpecSchema; written only in 'specifying'
  state            JSONB NOT NULL,           -- SkillDraftStateSchema; CHECK (state->>'status') IS NOT DISTINCT FROM status::text
  blocked_reason   skill_draft_blocked_reason,  -- nullable: set iff status = 'blocked' (CHECK)
  idempotency_key  TEXT NOT NULL UNIQUE,     -- the draft_skill call that wrote the spec
  transitioned_at  TIMESTAMPTZ NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
)
```

A draft's tasks are the `coding_tasks` rows with its id in `trigger_ref`, so there is no table of attempts until the verify stage has something to keep per attempt.
