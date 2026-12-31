# Coding Delegation

Cogmo hands multi-step coding work to a CLI that runs on the user's own subscription. Claude Code is the only backend built; Codex CLI is planned. Cogmo plans, gates, verifies, publishes and reports; the CLI does the work, in a container. Code the agent writes into its own reply is not covered here: that is the `files` capability of `Service`.

| Step | What happens |
|-|-|
| 1 | The agent calls `delegate_coding` (or a skill draft admits a task): one `coding_tasks` row, `queued` |
| 2 | The plan run clones the repo, starts the task's container and runs `claude -p` in plan mode. The plan goes to Telegram with Approve, Revise and Cancel; a task no person started clears its own gate |
| 3 | The execute run resumes that session. Tool calls run unattended: the sandbox is the security boundary, not a permission prompt ([Sandbox isolation](#sandbox-isolation-confirmed)) |
| 4 | The verify run runs the repo's checks in a container without credentials, publishes the tree as one signed commit, pushes it and opens the PR |
| 5 | The user reviews and merges on GitHub |

A failure with no fix pass left ends the task: the run tries to record it `failed` with its reason, to release the sandbox and salvage unpushed work ([Worktree teardown](#worktree-teardown-confirmed)).

## Execution Model `[confirmed]`

**Cogmo runs the user's logged-in CLI as a subprocess.** The Agent SDK requires an API key and can't use a subscription; the CLI is the only path that honours one, and personal use on the user's own host is what the subscription permits.

| Backend | Invocation | Auth |
|-|-|-|
| Claude Code | `claude -p` with stream-json in and out; the flags are the [CLI invocation contract](#sandbox-isolation-confirmed) | the subscription's long-lived OAuth token |
| Codex CLI `[proposed]` | `codex exec --json`, resumed with `codex exec resume <sid> --json` | open: see [Subscription Auth](#subscription-auth-confirmed-but-for-codex) |

The argv is a contract with the CLI version the devbase image pins, so a bump re-checks it. The output is parsed as JSONL. The session id is saved in `coding_tasks.session_id` when the first event names it, and execute resumes the plan's session with it.

### Subscription Auth `[confirmed]`, but for Codex

The host's `~/.claude/` is never shared with a task container. The container gets `CLAUDE_CODE_OAUTH_TOKEN` in its environment, from the encrypted secrets table ([authentication docs](https://code.claude.com/docs/en/authentication)).

| Step | Where |
|-|-|
| `claude setup-token`, once, on a machine with a browser | prints a token that lasts a year and doesn't store it |
| The user pastes it into `cogmo setup` | stored as `claude_code_oauth_token` in `secrets` ([infrastructure.md](infrastructure.md)); running setup again is how it is rotated |
| Non-interactive setup | `COGMO_CLAUDE_CODE_OAUTH_TOKEN`, or its `_FILE` form, stored on every such run; `cogmo serve` never reads it |
| `checkTaskCredentials`, before a container is created | a missing token fails the task `credentials_unavailable` |
| `createTaskSandbox` | reads the token itself and passes it in `SessionSpec.env`, so it never reaches workflow history, and Cogmo writes it to no volume |

| Rejected | Why |
|-|-|
| Bind-mounting `~/.claude/` | the login pair changes on refresh, so a container races the host or fails to refresh ([claude-code#28827](https://github.com/anthropics/claude-code/issues/28827)), and macOS keeps it in the Keychain |
| `apiKeyHelper` | needs a helper in the container and a server on the host, to replace one variable. Reconsider with [short-lived tokens](#still-to-build-proposed) |
| `ANTHROPIC_API_KEY` | bills the API and not the subscription. It also outranks the OAuth token when both are set, so nothing may put it in a coding container |
| `claude --bare` | doesn't read `CLAUDE_CODE_OAUTH_TOKEN`, and skips the repo's `CLAUDE.md` |

**Token rotation.** Running setup again replaces the secret and leaves the row's `created_at` at the first store. An expired token shows as the next task's `cli_exit_error`, with the CLI's text in `failure_detail`: the runner can't tell it from another non-zero exit, so `claude_auth_failed` has no writer. A warning ahead of expiry is in `todo.md`.

**Codex** `[proposed]` has no headless token like `claude setup-token`. Its login would be seeded from a secret (`codex_auth_json`) into the task's home volume, never bind-mounted. `todo.md` has its design.

## Backend Interface `[confirmed]`

`CodingBackend` (`src/agent/coding/backend.ts`) is `plan(ctx)`, `execute(ctx, sessionId)` and `fix(ctx, fix)`, each an `AsyncIterable<CodingEvent>`: `session_started`, `text_delta`, `tool_call`, `tool_result`, `plan_ready`, then `complete`, or `aborted` when `ctx.signal` stopped the session. `ClaudeCodeBackend` is the one implementation, and boot always uses it; nothing reads `coding_tasks.backend` yet.

- `execute` resumes the plan's session. `fix` starts a fresh one, with no `--resume`, and tells it the goal, the approved plan and what failed.
- There is no control channel. A runner writes the prompt as one stream-json `user` frame and closes stdin ([Shutdown contract](#sandbox-isolation-confirmed)).

A repo with a `connector_id` would run its tasks on a connector, whose jobs replace the stages that touch the sandbox; statuses and transitions stay ([connectors.md](connectors.md)) `[proposed]`.

## Prompt Construction `[confirmed]`, except where marked

The prompts are templates in `src/agent/coding/prompt.ts`.

### Skeleton

| Block | Plan | Execute | Fix |
|-|-|-|-|
| The goal | yes | no: the resumed session has it | yes |
| The approved plan | — | no: likewise | yes |
| What failed | — | — | register's findings, or the output of the install command or the suite, fenced |
| Findings of an earlier attempt, for a seeded draft task ([The seed](#the-seed-confirmed)) | yes, fenced as data | no | yes |
| Environment | the root is `/workspace`, the branch is checked out, no edits | stay on the branch and inside `/workspace`; no push and no PR, which Cogmo does | commit on top of the branch, don't rewrite its commits |
| The verify command, or that nothing is checked ([Repo Registry](#repo-registry-confirmed)) | for context | run it, and iterate until it passes | the same |
| Budget | the task's token target | — | the tokens left of it |
| Ending | a `## Plan` section | — | — |

- **On a repo whose author runs no code** ([below](#a-repo-whose-author-runs-no-code-confirmed)) the verify block says instead that the session has no shell, that Cogmo runs the checks after it, and to read the repo's `CLAUDE.md`, which its restricted mode doesn't load. A fix prompt there says nothing of commits, which Cogmo makes.
- **After a failed suite** the fix prompt asks for the cause to be fixed, and no test weakened or skipped. **After a refusal** it asks to change only what the findings name: a file outside the skill is to be left empty, which the install command turns into `main`'s version or a deletion, and the findings win over the task.
- **The templates never add** credentials, host paths, Cogmo's session ids, or how Cogmo is built. The task id shows only inside the branch name, which plan and every fix prompt carry. The goal and the approved plan go in as they were written.

### Self-verify clause

**Cogmo runs no retry loop around the CLI.** Its own loop already edits, tests and fixes. Three things stand in for one:

1. The prompt tells an author with a shell to run the verify command and iterate. On a repo without one it says that nothing is checked, and asks the author to say what it did not test.
2. Each session is capped at 30 minutes, and at 5 without output ([Per-callsite exec timeouts](#per-callsite-exec-timeouts-confirmed)), over a bounded number of sessions ([What a task can cost](#what-a-task-can-cost)). No budget ends a task: `task_token_budget` is a line in the prompt, and nothing reads `task_wall_time_seconds`.
3. Cogmo runs the checks itself after the session. A failure goes to a fresh execute session, at most twice per task ([Tests without credentials](#tests-without-credentials-confirmed)); so does a register refusal on the skills repo ([Skills-repo pre-submit](#skills-repo-pre-submit-confirmed)).

A flaky test that fails only in Cogmo's run spends a fix pass, whose own verify runs it again.

### Injected context

Claude Code loads the repo's `/workspace/CLAUDE.md` by itself, so Cogmo doesn't put the repo's conventions in the prompt. The exception is the skills repo, whose file layout register enforces: `SKILLS_REPO_CONVENTION` is in every prompt.

A repo owner is trusted with what their `CLAUDE.md` says: the person who registered the repo owns it, and the sandbox and the PR bound what a hostile one can do.

**Two more tiers** `[proposed]`, neither written today:

| Tier | Path | Would hold |
|-|-|-|
| Managed policy | `/etc/claude-code/CLAUDE.md`, in the devbase image | Cogmo's own rules ("never open a PR"), and that they win on a conflict. The repo can't change the file, but Claude is only told to prefer it: nothing enforces that |
| User | `~/.claude/CLAUDE.md` in the task's home volume | guidance for the task, and the coding profile's [steering rules](#interaction-with-steering-rules-proposed) |

`[proposed]` At a task's start, the size of each tier's file would go in `resource_usage.memory_bytes`, to diagnose a task that misbehaved. The field exists and nothing writes it.

### Interaction with steering rules `[proposed]`

A `coding-claude` and a `coding-codex` profile would hold the skeleton as their base prompt, and steering rules scoped to them would be added through `DefaultPromptSource`. A correction the Observer sees in one coding task would then reach the next one through the existing mechanism ([evolution.md](evolution.md)).

## Task Model `[confirmed]`

**One coding task = one working tree, one branch, one PR.** Its author's CLI session is one conversation from plan to execute, and a fix pass starts another.

**The tree is a standalone clone** of the registered parent repo (`git clone --no-hardlinks`, `origin` set to `remote_url`), never a linked `git worktree`. A linked worktree's `.git` names a path inside the parent repo, which the container doesn't have; mounting the parent's `.git` read-write would let the sandbox write hooks and config that git on the host later runs.

**In-container ownership.** Git in the container refuses a tree another uid owns (CVE-2022-24765). It works because the task image runs as uid 1000, as `cogmo-devbase` does, on the app's own daemon, so both users map to one host uid; nothing sets `safe.directory`. An image with another uid, or a uid range per container ([sandbox.md → Hardening](sandbox.md#hardening-proposed)), would break it, and no test covers that (`todo.md`).

```sql
CREATE TYPE coding_backend AS ENUM ('claude', 'codex');
CREATE TYPE coding_trigger_source AS ENUM ('user', 'evolution', 'signal_pipeline', 'skill_draft');
-- `awaiting_X` waits on a person; `pending_X` waits for a run.
CREATE TYPE coding_task_status AS ENUM (
  'queued', 'planning', 'awaiting_approval', 'executing',
  'pending_verify', 'verifying', 'pending_fix', 'pushed', 'pr_open', 'failed', 'cancelled'
);
-- coding_task_failure_reason: Failure reasons, below

coding_tasks (
  id                      UUID v7 PK,
  repo_id                 UUID NOT NULL REFERENCES coding_repos(id),
  conversation_id         UUID REFERENCES conversations(id),  -- null for a task no conversation started
  goal                    TEXT NOT NULL,
  trigger_source          coding_trigger_source NOT NULL,     -- decides the plan gate
  trigger_ref             TEXT,                               -- a pointer into what started it; a draft's id
  backend                 coding_backend NOT NULL,            -- always 'claude'; read by nothing
  worktree_assignment     JSONB,     -- WorktreeAssignmentSchema: { type: "host-path", branch, worktreePath, baseSha? }.
                                     -- { type: "git-remote", branch } is on terminal rows of old releases, and never written
  session_id              TEXT,
  container_id            UUID REFERENCES containers(id),
  plan                    TEXT,
  plan_approved_at        TIMESTAMPTZ,                        -- when the gate cleared, by a tap or without one
  pr_metadata             JSONB,     -- PrMetadataSchema: { url, number, branchSha, openedAt }
  status                  coding_task_status NOT NULL,
  failure_reason          coding_task_failure_reason,
  failure_detail          TEXT,                               -- the masked text the reason's writer had
  usage_resets_at         TIMESTAMPTZ,                        -- A usage limit
  resource_usage          JSONB,     -- ResourceUsageSchema: limits, tokens, cost; counted_fix_pass = the last fix pass counted
  claimed_by_run_id       TEXT,                               -- the run token of the last run to claim the task (Ownership)
  idempotency_key         TEXT UNIQUE,                        -- Submission idempotency; null where the caller doesn't retry
  presubmit_fix_passes    SMALLINT NOT NULL DEFAULT 0,        -- fix passes granted, 0 to 2
  presubmit_verdict       JSONB,     -- PresubmitVerdictSchema: the latest dry run's verdict (skills repo)
  verify_output           TEXT,                               -- the suite's masked output, its last 8,192 characters, for the PR body; null past verify when the repo has no check command
  verify_findings         JSONB,     -- VerifyFindingsSchema: why the latest install or suite handed the task back
  published_commit        JSONB,     -- PublishedCommitSchema: { commitSha, treeSha } of the last push
  install_retry_at        TIMESTAMPTZ,                        -- A fault that is not the author's
  seed                    JSONB,     -- TaskSeedSchema: The seed
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
)

coding_repos (
  id                      UUID v7 PK,
  name                    TEXT NOT NULL UNIQUE,
  local_path              TEXT NOT NULL,                      -- the parent clone on the host
  default_branch          TEXT NOT NULL,
  remote_url              TEXT NOT NULL,
  devcontainer            JSONB,                              -- null from `/repo add`: nothing parses a devcontainer yet
  allowed_backends        coding_backend[] NOT NULL,          -- always {claude}; read by nothing
  verify_command          TEXT NOT NULL,                      -- run as `bash -lc`, so version managers' shims are on PATH
  verify_install_command  TEXT,                               -- null: the suite keeps its network (Tests without credentials)
  author_runs_code        BOOLEAN NOT NULL,                   -- false: the author has no shell
  task_token_budget       INT NOT NULL,                       -- a line in the prompt
  task_wall_time_seconds  INT NOT NULL,                       -- read by nothing
  max_concurrent_tasks    INT NOT NULL,                       -- non-terminal tasks per repo; 1
  identity_name           TEXT NOT NULL DEFAULT 'default',    -- the `github_identity:<name>` secret
  verify_timeout_seconds  INT NOT NULL DEFAULT 600,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
)
```

The tables are `src/agent/coding/store/schema.ts`'s.

**`baseSha`.** `allocateTaskWorktree` reads the parent repo's HEAD, saves it in the assignment and cuts the branch at that sha, so a run that repeats cuts at the same commit. The task's sessions get it as `COGMO_VERIFY_BASE`. It is absent on old rows and for an empty repo.

**`remote_url`** is non-empty, holds no credential and never starts with `-`, since it is stored in clear and passed to git as an argument. Registration refuses (`remoteUrlRefusal`) a password in any form, any userinfo on `http(s)` (a lone user name there is a token), remote-helper syntax (`<transport>::<address>`) and a leading `-`. An SSH user name passes. The `skills` row's origin is checked as given and as git expands it through `insteadOf`. Git gets its credential through `GIT_ASKPASS`.

`[residual]` The coding pipeline's own remote commands don't put `--` before the URL and rely on that check. A row from before the check keeps what it holds, and `ensureSkillsCodingRepo` copies a `skills` origin set by hand, or expanded by a later `insteadOf` rule, unchecked.

**The skills repo's row** (`name = 'skills'`, `local_path = $COGMO_SKILLS_PATH`) is Cogmo's own: `ensureSkillsCodingRepo` writes it at boot once an origin is attached, and keeps its `remote_url` in step with the bare repo's origin. It reads the origin after the row, in one transaction, so a boot racing the wizard can't write an older URL back. It is the only bare parent, and the only one whose `main` advances outside a merge, by `register` ([skills.md](skills.md#repo-location)). Everything else treats it as any repo.

### Task lifecycle `[confirmed]`

The unit is the `coding_tasks` row. `pr_open`, `failed` and `cancelled` are terminal.

```text
queued → planning → awaiting_approval → executing → pending_verify → verifying → pushed → pr_open
                                            ▲                            │
                                            └──────── pending_fix ◀──────┘  a failed install or suite, or a register refusal
every non-terminal status → failed, cancelled
```

| Transition | Writer | Guard |
|-|-|-|
| `queued → planning`, `awaiting_approval → executing`, `pending_fix → executing`, `pending_verify → verifying` | the run that claims it, `claimCodingTask` | the from status, and the fix pass for the last two; stamps the run token. A row already at the target with no claimant is adopted too |
| `planning → awaiting_approval` | plan, `parkPlan` | the status and the run's token, as in every row below |
| `executing → pending_verify` | execute, `handOffToVerify` | |
| `verifying → pending_fix` | verify, `handBackForFix` | [State machine](#state-machine) of the pre-submit |
| `verifying → pushed` | verify, `markPushed` | |
| `pushed → pr_open` | verify, `recordPrOpened` | the PR attached and `pr-opened-<taskId>` owed in the same transaction |
| a run's live status → `failed` | the activity that failed, or `recordRunFailure` (`failTaskIfOwned`) | `task-failed-<taskId>` owed in the same transaction |
| a live or pending status → `failed` | `reconcileCodingRun` ([The lane's report](#the-lanes-report)) | the reported run's exact token, or its trigger's exact pending state |
| a non-terminal status → `failed` | the coding re-arm ([Cutover re-arm](#cutover-re-arm)) | not terminal |
| a non-terminal status → `cancelled` | Cancel or Revise at the plan, `cogmo coding cancel`, a draft's Abandon (`cancelTaskIfActive`) | not terminal |

#### Per-state data `[confirmed]`

Each nullable column is set from a phase on and stays set. CHECKs hold it, so a write that would leave a row outside this table is refused (`23514`). The data is in columns and not in one JSONB blob per state, because the reason must be a `pgEnum` to be queried and the CHECKs already give the all-or-none rule.

| Status | Set | CHECK |
|-|-|-|
| `queued` | nothing but the seed | `chk_coding_tasks_queued_bare` |
| `planning` | `claimed_by_run_id`, then the assignment, container and session, then `plan` | |
| `awaiting_approval` on | `plan` | `chk_coding_tasks_plan_at_gate` |
| `executing` on | `plan_approved_at`, never at `planning` | `chk_coding_tasks_approval_after_gate` |
| after the gate | `published_commit`, `verify_findings`, once written | `chk_coding_tasks_published_after_gate` |
| `pending_fix` | a refused verdict or `verify_findings` of the pass before, and a pass count of 1 or 2 | `chk_coding_tasks_fix_owed`, `chk_coding_tasks_fix_passes_bound` |
| `verifying` on | `verify_output`; the hand-back clears it | `chk_coding_tasks_verify_output_with_verify` |
| `pushed` on, and required at `pr_open` | `pr_metadata` | `chk_coding_tasks_pr_metadata_after_push` |
| exactly `failed` and `cancelled` | `failure_reason`; `failure_detail` where there is text | `chk_coding_tasks_reason_with_end`, `chk_coding_tasks_detail_with_reason` |
| `failed: usage_limited` | `usage_resets_at`, when the reset is credible | `chk_coding_tasks_usage_reset` |
| a `skill_draft` task | [The source](#the-source-confirmed) | `chk_coding_tasks_draft_shape`, `chk_coding_tasks_seed_from_draft` |

`session_id` has no CHECK: a plan can park without one, and `checkExecutable` then fails the task.

#### Failure reasons `[confirmed]`

Each writer has its own label. The detail is masked (`redactSecretsInText`; a writer that cuts its text masks it first). `coding/task/failed` carries the reason alone, since an event enters workflow history and the detail is text a model or a user's code produced. The chat message is `describeTaskFailure`.

| Reason | Written when | Detail |
|-|-|-|
| `cli_exit_error` | a session ended with an error that no usage limit explains | the exit code, then the CLI's text, up to 500 characters |
| `usage_limited` | the subscription's limit ended a session ([A usage limit](#a-usage-limit-confirmed)) | the reset, when credible, then the CLI's text |
| `no_plan_produced` | a plan session ended cleanly without a plan | fixed |
| `credentials_unavailable` | the Claude token, the GitHub identity or a parsable remote URL is missing, at the gate or when a later activity finds it gone | what the operator should do |
| `stage_failed` | staging, the checkout or the copy failed | git's output |
| `install_failed`, `install_unavailable` | the install command failed with no fix pass left or exited 78; it exited 75 with no wait left | the output's last 8,192 characters |
| `verify_failed`, `verify_timed_out` | the suite failed with no fix pass left | the exit code and the output |
| `presubmit_refused` | register's dry run refused the tip with no fix pass left, or again | the findings, at most 8 KiB, one per line |
| `presubmit_stale_base` | `main` is no longer an ancestor of the tip | both shas, and that the owner merges and registers by hand |
| `branch_conflict`, `auth_failed`, `push_failed` | `publishTree` | git's output |
| `pr_auth_failed`, `pr_validation_failed`, `pr_open_failed` | GitHub refused the PR (401 or a 403 that is no rate limit; 422; anything else) and none from the branch could be adopted; or `recordPrOpened` couldn't read it, found another head, or found another PR attached | GitHub's message, or the shas or PR numbers |
| `sandbox_not_released` | the task's previous containers can't be confirmed gone, or the run's own container is gone or was started by another process | fixed |
| `run_terminated` | an activity was lost, or the run or its lane job was ended from outside | the activity; or the function, job, reason and phase |
| `unexpected_error` | an activity threw | the masked error; from `recordRunFailure` the activity and error class, whose text is kept nowhere |
| `cutover_abandoned` | the coding re-arm found a run's task, or no sandbox to run a parked one | null |
| `user_cancelled`, `user_requested_revisions` | Cancel, `cogmo coding cancel`, a draft's Abandon; Revise | null |
| `claude_auth_failed` | nothing yet ([Subscription Auth](#subscription-auth-confirmed-but-for-codex)) | |
| `start_emit_failed`, `unknown` | nothing any more; on old rows | |

Every reason ends the task, and the user delegates again once the cause is fixed. A state that pauses for a missing credential is in `todo.md`.

The runs' crash points are under [Failure modes](#failure-modes). Outside a run:

| Race | State left | Why safe, or the residual |
|-|-|-|
| Cancel at `queued` | `cancelled` | the plan run's claim skips it; nothing was allocated |
| Cancel at `awaiting_approval`, `pending_verify` or `pending_fix` | `cancelled` | the next claim skips it. `[residual]` `cancelCodingTask` cleans nothing up: the clone stays on disk (`todo.md`), and at `awaiting_approval` the plan's container runs on, with the Claude token, until the reaper takes it |
| `delegate`'s admission fails | no task | the task and its owed `coding/task/start` commit together, so a `queued` row always has its start ([owed-events.md](owed-events.md)) |

## Container Lifecycle `[confirmed]`

A task has at most one depth-0 container at a time, with the tree mounted at `/workspace`. **No two tasks share one:** a `pip install`, a stray process or a crash in one would reach the other. The author's sessions run in a container with the task's home volume; verify runs three more, without it ([Tests without credentials](#tests-without-credentials-confirmed)). [sandbox.md](sandbox.md) has the reaper, child containers and the Docker API proxy.

### What persists vs what's ephemeral

| Layer | Lives | Where |
|-|-|-|
| The tree, uncommitted edits included | past the container | a clone on the host, at `/workspace` in the container |
| The CLI's conversation | past the container | the volume `cogmo-task-home-<task-id>` at `/home/vscode`. `[residual]` Nothing removes it when the task ends ([Clean-up of ended tasks](#clean-up-of-ended-tasks-confirmed)), so every task leaves its transcript in a volume |
| The git credentials | from the create that needs them to its container's removal | an askpass directory on the host ([Git Identity](#git-identity-confirmed)) |
| Processes, `/tmp`, environment | with the container | — |
| Downloads | with the container | none is cached between tasks; [Cache volume scoping](sandbox.md#cache-volume-scoping) is the design for it |

**The mount path never varies.** The CLI derives its project's directory from the working directory, so a session resumed under another path isn't found.

### Sunset triggers

| Trigger | What goes |
|-|-|
| A run hands off or ends | its containers, but the plan's, which execute takes over |
| `CODING_TASK_IDLE_TTL_MINUTES` (20) after a container's create | the reaper kills it. The next run creates another and resumes the session. **The limit is not an idle one:** nothing extends it, so it also kills a session still running then, though a session may last 30 minutes |
| Cogmo restarts | the previous process's containers ([sandbox.md](sandbox.md#crash-recovery-confirmed)) |

### Worktree persistence

Every ended task's clone stays on disk until the daily clean-up can show that nothing in it would be lost ([Clean-up of ended tasks](#clean-up-of-ended-tasks-confirmed)). A failed or cancelled run also pushes its unpushed work first:

| Tree at the teardown of a failed or cancelled run | What happens |
|-|-|
| clean, or holding only what was published | nothing is pushed |
| dirty, or with commits no local remote-tracking ref holds, and its tree isn't the one published | what is uncommitted is committed as `wip: <task-id>`, and HEAD is pushed to `refs/cogmo-wip/<task-id>` |

- A task cancelled while no run holds it is not salvaged: its clone waits for the clean-up as it is.
- `refs/cogmo-wip/*` are never pruned: once the clone is gone, one may be the only copy of the work. Nothing resumes from one.
- Cogmo never deletes a task's branch: it stays on the remote until GitHub's `delete_branch_on_merge` setting, or a person, removes it.

### Worktree teardown `[confirmed]`

**The host runs no git in the tree.** The sandbox wrote all of it, `.git/config` and `.git/hooks` included, and git run there as the Cogmo user would run its hooks, `core.fsmonitor`, filters and `core.sshCommand`, and hand the PAT to its `credential.helper` or to wherever `insteadOf` points. No set of `-c` flags closes all of these. So the salvage runs in containers, and the host only reads `.git/HEAD` as a file and, in the clean-up, deletes the tree.

The unit is the task. No row records progress: each teardown reads where it stands from the tree, the published tree's hash and the local remote-tracking refs, without asking the remote. Its outcome is logged and returned as a kind. It never deletes a tree. `teardownWorktree` (`src/agent/coding/teardown.ts`) runs in a run's exit, once the task's containers are confirmed gone:

1. Tree absent: `no_worktree`.
2. Remove the task's containers and the verify scratch directory, so nothing shares the tree with the salvage.
3. **The commit container**, with no credential, no home volume and a 15-minute TTL (`runWipCommit`): commit a dirty tree, unsigned and with a fixed author. A version staged and then edited again gets a commit of its own first. Beside an unresolved merge it can't, so nothing is committed or pushed, and the index stays as it is. Its `git status` passes `--untracked-files=normal`, so the tree's config can't hide an untracked file. An ignored file is not salvaged. A clean tree that is `published_commit`'s, or whose every commit a remote-tracking ref in the clone holds, is `clean`; the remote itself isn't asked. Anything else needs a push.
4. **The push container**, created only then, with the PAT and no signing key (`runWipPush`): fetch the tree's HEAD into a scratch bare repo, refuse a sha other than step 3's, and push it with `--force` to the task's WIP ref at `coding_repos.remote_url`. The ref is the task's own, so a repeat is harmless.

| `TeardownResult.kind` | When |
|-|-|
| `no_worktree`, `clean_kept`, `wip_pushed_kept` | as above |
| `wip_push_failed_kept` | no identity, a git command failed, or HEAD moved between the steps |
| `salvage_unavailable_kept` | the first removal, the image, the askpass directory, a create or an exec failed |
| `salvage_reap_failed_kept` | a salvage container couldn't be removed |

**What the tree's config can reach.**

- In the commit container its clean and process filters run, with the network but with nothing to take. Hooks and fsmonitor are off (`-c core.hooksPath=/dev/null -c core.fsmonitor=false -c credential.helper=`).
- In the push container it reaches only the `git-upload-pack` that serves the local fetch, which runs no hook or filter. The push itself reads the scratch repo's config, and the image's.
- Fetch doesn't pass its own `-c` settings on to that upload-pack. So the fetch names the upload-pack command itself, with the settings in it, `uploadpack.allowAnySHA1InWant=true` among them: publish fetches `baseSha` this way when that is the parent, and no ref need point at it. The fetch recurses into no submodule.
- A tree posing as a partial clone could make that upload-pack fetch missing objects through a transport that runs its config. So both processes run with `GIT_NO_LAZY_FETCH=1`, and the upload-pack command denies every transport git ships by name (`protocol.<name>.allow=never`), since a named key in the tree outranks a bare `protocol.allow`. `[residual]` `GIT_NO_LAZY_FETCH` needs git 2.45.1 in the task image. On an older one, a tree that allows some other protocol name reaches a `git-remote-<name>`, if the image has one.
- Both containers also run after a failed plan, before the approval gate. Neither has a Docker socket.

**The adopt check.** An allocation that finds a clone at its path adopts it only if `.git/HEAD`, opened with `O_NOFOLLOW | O_NONBLOCK` and at most 1 KiB of a regular file, names the task's branch. `.git` is read with `lstat`, so a symlink is replaced and never followed.

| Crash point | State left | Why safe, or the residual |
|-|-|-|
| No container can be created, or an exec fails | the tree, perhaps with an unpushed WIP commit | the host never falls back to git in the tree. The clean-up keeps a clone whose work is on no remote and tells the owner |
| A salvage container can't be removed | the tree, and the container perhaps running | the reaper takes the container. The clean-up deletes nothing until the task's containers are confirmed gone: a live process could steer a recursive delete out of the tree through a swapped-in symlink |
| The WIP push fails | the tree, with its commit | not retried. The clean-up keeps the clone, so the work can be recovered by hand |
| The push lands and its result is lost | the ref, and the tree | the next attempt pushes the same sha, committing nothing again |
| Killed while committing | `.git/index.lock` in the tree | a later salvage fails at `add` and keeps the tree. Teardown can't tell a stale lock from a live one |
| The process dies while the askpass directory exists | the PAT and the signing key (a salvage unlinks the key before its mount) in plaintext in a 0700 directory of the Cogmo user | the next `deleteByTaskId` for the task removes it; a removal that fails is only logged. `[residual]` with none it stays, since the reaper removes containers only |
| Two teardowns at once | both converge, or one's salvage fails | only a duplicate run could cause it; one's removal can kill the other's containers |

### Clean-up of ended tasks `[confirmed]`

**The rule: a clone goes only if every commit, tag, staged change and file in it is on the remote, except ignored directories with a known build-output name.** Anything else stays, and so does a clone the check can't read. The owner is told of each.

The Schedule `coding-leftovers` (daily, `codingLeftoversWorkflow`) is the only code that deletes a clone a session has worked in. The unit is the task, with one `coding_leftovers` row: `status`, `kept_reason` (set exactly when `kept`), `ended_seen_at`, `checked_at`, `told_at`, and `failing_since` with `failing_reason` (both or neither, only while `waiting`).

```text
ended task ──▶ waiting ──▶ removed, gone or kept
                 │  ▲
                 └──┘ not due, or no verdict
```

| Transition | Guard | Writes |
|-|-|-|
| none → `waiting` | the task is terminal with a clone on this host, and has no row | `ended_seen_at` = now: no task records when it ended |
| `waiting`, a check starts | 14 days after `ended_seen_at`; at most 20 a run, the longest unchecked first | `checked_at`, before the work, so a check that dies can't hold the front; `failing_since`, unless it is set; `failing_reason` = `interrupted` |
| `waiting` → `waiting`, not due | its pull request is open, or closed less than 14 days ago | clears both `failing_` columns and `told_at` |
| `waiting` → `waiting`, no verdict | the repo's identity can't be loaded (`no_identity`), GitHub didn't say (`pull_request_unreadable`), the path is unreadable or not the task's (`path`), the container or the fetch failed (`check_failed`), or part of the clone is left (`delete_failed`) | `failing_reason`; `failing_since` stands |
| `waiting` → `removed` | proven and deleted | the status |
| `waiting` → `gone` | no clone at the path, while the repo's directory is there and can be read | the status. The owner isn't told |
| `waiting` → `kept` | the proof found something | the status and the first reason |

`removed`, `gone` and `kept` are final; a kept clone is the owner's to look at and delete.

**The pull request** is the recorded one. A task that published and has none recorded is looked up by its branch, and any open one counts. One that can't be read is no verdict, never "none".

**The proof** (`proveLeftover`) runs in one salvage container, once the task's own are gone, with the clone mounted read-only. No git command in it reads the clone's config or attributes: two git directories of Cogmo's borrow its objects, one with copies of its HEAD, refs and index, the other with only the refs fetched in this run. So a filter, `core.worktree` or `hideRefs` set in the clone hides nothing, and nothing of the clone's runs beside the PAT. That is mounted in the container for its whole life, and only the fetch is told to use it. In this order, the first that fails decides:

| Kept as | When |
|-|-|
| `git_state` | `.git` has an entry a plain clone lacks (an LFS store, a lock, a merge or rebase in progress), a hook, an `info` file besides `exclude`, or a commit message that is none of the checked commits', as a failed commit leaves one; a second repository or a submodule is in the tree; a ref names something other than a commit or a tag; or a local git command fails or prints a warning. One that was killed is no verdict |
| `staged` | the index isn't HEAD |
| `stash` | `refs/stash` exists |
| `tag` | a tag isn't on the remote under its name with the same object |
| `commits` | a commit that HEAD, a branch, one of their reflogs or `ORIG_HEAD` names, or the last fetch brought in under no remote-tracking ref, is on none of the remote's branches or tags, the task's WIP ref or its pull request's head |
| `files` | a file differs from HEAD or is untracked. Every file is hashed, with no attributes |
| `ignored_files` | git ignores a file outside a build-output directory. `.env` is one |

- **Build output** is a directory named `node_modules`, `.venv`, `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.turbo`, `.next`, `dist`, `build`, `target` or `coverage`. That is the whole list, and only its ignored contents are exempt.
- **One commit is excused:** verify's staging commit, matched on its whole text, when its tree is one the task's branch or pull request holds. Publishing signs a new commit over that tree, so nothing is lost. `[residual]` A draft's [seed commit](#the-seed-confirmed) isn't excused, so the clone of a later attempt that published is kept.
- **Not looked at:** `.git/config`, `description`, `info/exclude` and the text of git's `*.sample` hooks; `refs/remotes/*`, which record what the parent clone had; and objects no ref or reflog names. `[residual]` The result of a `git stash create` that was never stored is such an object.
- **The delete** follows the proof in the same activity. The host removes the clone, `<path>.partial` and `<path>.verify` with `fs.rm`, only at the path the task's id gives and never through a symlink, and writes `removed` only once they are gone.

**Home volumes stay.** `cogmo-task-home-<task-id>` holds the session's transcript, which exists nowhere else, so the rule never lets one go. The message says so.

**Telling the owner.** Each run ends with one message to their latest private chat, for up to 50 clones: those removed, those kept with the reason and the path, and those with no verdict for a week, with the last cause, which go on being tried. Workflow history holds task ids, outcomes and counts only.

| Activity | Start-to-close / heartbeat | Attempts |
|-|-|-|
| `listDueCodingLeftovers` | 1 min | 3 |
| `cleanCodingLeftover` | 30 min / 1 min | 1; a lost one is the next day's |
| `tellCodingLeftovers` | 1 min | 3 |

| Crash point or race | State left | Why safe, or the residual |
|-|-|-|
| Before or during the proof | `waiting` | nothing changed; the next day tries again |
| During the delete | `waiting`, part of the clone gone | the proof was complete, so what went is on the remote. `[residual]` the rest may fail the next proof and end `kept` |
| After the delete, before the write | `waiting`, no clone | the next check writes `gone`. `[residual]` the owner isn't told that this one went |
| `listDueCodingLeftovers` or `tellCodingLeftovers` runs out of attempts | unchanged | the run fails; the next one starts over |
| A deploy while a run is open | unchanged | the workflow resumes; a check cut off is `lost`, and the next day's |
| After the verdict, before the message | `told_at` null | the next run sends it |
| After the message, before `told_at` | `told_at` null | `[residual]` it is sent twice |
| No chat takes the message | `told_at` null | logged; the next run tries again |
| Two runs at once | one verdict | the Schedule skips an overlapping run. Of two started by hand, only one settles the row. `[residual]` one's delete can fail the other's proof, which then writes `kept` for a clone that is gone |
| The worktrees disk isn't mounted | `waiting` | a missing repo directory is no verdict |
| No coding sandbox is configured | `waiting` | nothing is due, since there is nothing to inspect a clone in |

### Resume procedure `[confirmed]`

Resuming means the same state in a fresh shell, never necessarily the same container.

- `sandbox.tryResumeByTaskId(taskId)` returns the task's live root container if this process started it, else null and the run creates one. The home volume and the tree carry the state across.
- A container handle can't cross an activity boundary, so each activity looks the container up again. Execute's and verify's run only in the container their run recorded; the plan session replaces one it can't attach to.

`[proposed]` **Follow-ups.** A new `delegate_coding` call that is admitted always makes a new task; a retry of one, under its idempotency key, returns the task it made. The design for "also add X" is to resume a task that isn't terminal, to ask where its PR is open or was closed unmerged, and to start a new one otherwise. An ambiguous follow-up is asked about, never guessed. A failed or cancelled task defaults to a new one; resuming it is asked for by name, and would cut the clone again from the task branch or its WIP ref and resume the CLI session from the home volume.

`[proposed]` **Evicting** the oldest idle containers under memory or disk pressure.

## Concurrency `[confirmed]`, except where marked

`coding_repos.max_concurrent_tasks` caps a repo's non-terminal tasks, and is 1 for every repo. A task over the cap is refused, with no row. Two tasks would never fight over a branch or a PR: a conflict shows when a person merges.

`[proposed]` Raising it waits for shared [cache volumes](sandbox.md#cache-volume-scoping), on which concurrent installs race:

| Option | |
|-|-|
| An install lock per repo | the path to take: `<package manager> install` takes a lock in the shared volume, and the rest runs unlocked. Then narrow it to the tools that race (pip), after measuring |
| A cache per task | rejected: a cold install every time |
| Overlayfs over the shared cache | rejected: a merge-back step and overlayfs in the container, for one person's scale |

## Admission & Rate Limiting `[proposed]`

Only the per-repo cap exists, and nothing files an `evolution` or `signal_pipeline` task. Before anything does, admission needs these, in order, so that a loop gone wrong can't spend the subscription or flood the PR list:

| Check | Default |
|-|-|
| Per-repo cap | built |
| Global cap on the host (`CODING_MAX_CONCURRENT_TASKS`) | 3 |
| Tasks per source in 24 hours, counted from `coding_tasks` | `user` unlimited, `evolution` 3 (`CODING_EVOLUTION_DAILY_QUOTA`), `signal_pipeline` 1 (`CODING_SIGNAL_PIPELINE_DAILY_QUOTA`) |
| Backoff after 3 failures in a row of one source | 1 h, then 4 h, then 24 h, until a success |
| Order when a slot frees | the user's tasks first, then oldest first |

A cron each minute would walk the `queued` rows and owe `coding/task/start` for each one it admits, in its own transaction. A task inserted to wait owes no start, unlike one `delegate` admits.

## Flow `[confirmed]`

### Submission idempotency

`delegate_coding` runs in the turn's `toolCall` activity, which runs at least once. `CodingService.delegate` takes the call's `idempotencyKey`, derived from durable coordinates and a digest of the call ([store-pattern](../.agents/rules/store-pattern.md#keyed-inserts)), stores it on the row, and owes `coding/task/start` in the same transaction. A repeat returns the first row with its real status, and while that is `queued` records the start again under the same id. The recovery check runs **before** the count against the cap, since the recovered row counts and a cap of 1 would refuse its own retry.

A hand-off's event has the id `<verb>-<taskId>`, from which the run's workflow id derives, so a repeat starts nothing while the namespace retains the run. Past retention the conditional claim is what holds.

### Per-callsite exec timeouts `[confirmed]`

Every `execStreaming()` of a coding activity sets a total cap, so a wedged transport ends the exec instead of blocking it ([sandbox.md → Wall-clock and idle timeouts](sandbox.md#wall-clock-and-idle-timeouts-confirmed)). The backend interface's own default is no cap.

| Callsite | Total | Without output |
|-|-|-|
| A CLI session | 30 min | 5 min, which allows for long tool calls and thinking |
| `stageTree`'s and `publishTree`'s git | 60 s; 5 min for the checkout, the copy, each fetch, `ls-remote` and the push | 30 s, but none where git prints nothing |
| The install command | 10 min | none |
| The suite | `verify_timeout_seconds` (600) | none (`todo.md`) |

A suite that outlives its cap is a verdict, `verify_timed_out`, and an install command that does is a failed install; each gets a fix pass while one is left. A timeout while an exec is still opening throws; only a command that has started gives a verdict (exit 124). A timed-out git command or CLI session throws, and the task fails `unexpected_error` with the cap in its detail.

## Orchestration on Temporal `[confirmed]`

### Functions and units

| Function | Trigger | Workflow (`agent/coding/`) | Lane | Run id |
|-|-|-|-|-|
| `coding-task-start` | `coding/task/start` | `codingPlanWorkflow` | task, limit 1 | `coding-task-start:task-start-<taskId>` |
| `coding-task-execute` | `coding/task/plan-approved` | `codingExecuteWorkflow` | scope `coding-task-execute`, task, limit 1 | `coding-task-execute:plan-approved-<taskId>` |
| `coding-task-execute-fix` | `coding/task/presubmit-refused` | `codingExecuteWorkflow` | the same scope | `coding-task-execute-fix:presubmit-refused-<taskId>-f<n>` |
| `coding-task-verify` | `coding/task/cli-done` | `codingVerifyWorkflow` | task, limit 1 | `coding-task-verify:cli-done-<taskId>[-f<n>]` |
| `coding-task-run-failed` | `flow/function.failed` of the four above | `codingRunFailedWorkflow` | none | `coding-task-run-failed:failed:<jobId>[@<childRunId>]` |
| `coding-progress` | `coding/task/start` | `codingProgressWorkflow` (`transport/`) | none | `coding-progress:task-start-<taskId>` |
| `coding-leftovers` | cron, daily | `codingLeftoversWorkflow` | none | `cron:coding-leftovers-<time>` |

A function has one trigger, so execute is two functions over one workflow, which tells the passes apart by the trigger's name.

**The run token** is `<workflowId>@<runId>`. A claim stamps it in `claimed_by_run_id`, and every write the run makes carries it, but for attaching a PR. A workflow id can recur past the namespace's retention, but with a new run id, so a new execution never takes an old claim for its own. The run id stays the run's because a coding workflow never continues as new and the lane starts it with no retry policy; either would break the token.

**A start is deduplicated twice.** Within retention the lane drops a job id queued or running, and the server refuses a closed one. Past it the claim, conditional on the trigger's status and pass, matches no row, and the run returns `skipped` before its failure path.

### Ownership

- **A run owns the task from its claim to its hand-off**: while `claimed_by_run_id` is its token and the status is one of its own (plan `planning`; execute `executing`; verify `verifying` and `pushed`).
- **Every write a run makes is conditional on that**, but two: attaching a PR ([GitHub](#failure-exits-and-cleanup)), and stamping `resource_usage.sandbox.deleted_at` once a container is confirmed gone, which needs the run's claim and an unstamped block but not a live status. The failure write, `failTaskIfOwned`, returns `failed`; `ours`, when an earlier attempt of the run had written it; `left`, with `ended` or `moved`; or `not_found`.
- **A failure commits with its announcement**: `coding/task/failed`, id `task-failed-<taskId>`, owed in the same transaction. A task fails once.
- **A hand-off is the run's last owned write**: one transaction moves the task to its parked status and owes the successor's trigger, after the run has released what the successor doesn't take.

`left: moved` means a successor or a parked status holds the task: the run touches nothing more. `left: ended` means the task was cancelled or failed by another writer, nobody owns its resources, and the run reclaims them.

| Hand-off | Its transaction | Released before it |
|-|-|-|
| plan → execute | `planning → awaiting_approval`; where the gate clears in the run, also `plan_approved_at` and `plan-approved-<taskId>` | nothing: execute takes the container and the tree |
| execute → verify | `executing → pending_verify`; `cli-done-<taskId>[-f<n>]` | the container |
| verify → a fix pass | `verifying → pending_fix`, the pass counted, the verify output cleared; `presubmit-refused-<taskId>-f<n>` | the container, the askpass directory, the scratch directory |
| verify, published | `verifying → pushed`, then `pushed → pr_open` with `pr-opened-<taskId>` | the same, after the push |

So a parked status says its predecessor's cleanup was attempted. A removal that fails is logged and left to the reaper; no successor uses that container.

**Events.** Every event of a task's transition is owed in that transition's transaction ([owed-events.md](owed-events.md)); no coding workflow calls `emit`. Two don't: the announcer sends `coding/task/failure-notice` through the publisher, and a Temporal rebuild sends triggers again through the dispatcher. `pr-opened` carries `taskId` and `prNumber`, and a consumer reads `pr_metadata`. A consumer of `coding/task/failed` runs once per task, keyed by that id.

### What lives where

| State | Where |
|-|-|
| The lifecycle | `coding_tasks`. Nothing reads a status from history |
| A run's position | the workflow's `phase` union, read with the `codingRunState` query |
| Ids and verdicts | workflow history: ids, the token, the pass, shas, exit codes, durations, outcome kinds, failure reasons |
| Goal, plan, prompts, output, findings, URLs, error text | the row, the CLI's session file, the worker log. Never an activity's argument or result, an event, or a failure's type or details |
| Credentials | `secrets`, read inside the activity that uses them; the askpass directory. Never in history |
| Progress | `CodingStreamingRegistry`, in process |

### Activities

`createCodingTaskActivities` (`task-activities.ts`) returns them, each a use case over the orchestrators' deps.

- **An expected failure is a value.** A use case returns `Result<T, RunExit>`, with `RunExit` `recorded` or `left`. A failure that has text is written to the row where it happens, and only `recorded` travels.
- **A bug is recorded too.** `recordingActivity` turns a throw into `unexpected_error` on the row, with the masked error, and throws the non-retryable `recorded_at_source`. Once the activity's cancellation signal has aborted it rethrows a cancellation untouched. If the write itself throws, it throws a plain error named for the activity, so no text reaches history.
- **Under `recordingActivity` only a lost attempt is retried**, since a throw ends the run. `checkTaskCredentials` and the hand-on writes go through `resultActivity` alone, so theirs is retried. `releaseVerifySandbox` does too, at one attempt: a stalled removal could otherwise reach a successor's container.
- **A hand-on write is retried** (`parkPlan`, `handBackForFix`, `markPushed`, `recordPrOpened`: `HAND_ON_WRITE`, 5 attempts), because the work it hands on is already paid for. Each is one transaction guarded on the status and the token, and an attempt that finds its own earlier commit returns that commit's outcome.
- **An activity whose repeat could duplicate an effect has one attempt**; a read, or one idempotent on the row or on resource ids, has 3.
- **Work in a container watches the row** (`task-watch.ts`): the two sessions, `stageTree`, `runVerify`, `publishTree` and `runPresubmit` read the task's owner on entry and every 10 s, and abort their exec once a read shows the run has lost it. A read that fails, the one on entry included, lets the work go on, and stopping the process is best effort. The clone and the image pull heartbeat but don't watch. After an abort the use case returns `left`, or throws a `CancelledFailure` when Temporal's signal did it, never the exec's own error.
- **The suite, the push, the dry run and the PR request each start only after an ownership check.**
- Forward activities use `WAIT_CANCELLATION_COMPLETED`, so a cancel settles only once the activity has acknowledged it, which it does after trying to stop its exec.

| Activity | Start-to-close / heartbeat | Attempts | What to know |
|-|-|-|-|
| `claimCodingTask` | 30 s | 3 | a row already at the target under its own token is `owned` |
| `checkExecutable` | 30 s | 3 | a missing approval or assignment, or for the approved execute a missing session, is an invariant failure, thrown outside the failure path |
| `checkTaskCredentials` | 30 s | 3 | verify's scope adds the remote URL and the GitHub identity. It still asks for the Claude token, which no verify session uses |
| `allocateTaskWorktree` | 15 min / 1 min | 1 | cuts at the saved `baseSha`, or [adopts](#worktree-teardown-confirmed) |
| `ensureTaskImage` | 30 min / 1 min | 1 | |
| `tryResumeTaskSandbox` | 1 min | 3 | finds only a container this process started |
| `createTaskSandbox` | 5 min | 1 | removes the task's containers, and creates one only once they are confirmed gone. A run that has lost the task removes nothing. Fenced ([Late attempts](#late-attempts)) |
| `runPlanSession`, `runExecuteSession` | 35 min / 1 min | 1 | |
| `parkPlan` | 30 s | 5 | reads the profile's gate mode in the attempt that commits |
| `notifyPlanFinalized` | 30 s | 1 | after the hand-off, so a failure is only logged |
| `handOffToVerify` | 2 min | 1 | removes the container before its write. It goes by the task's label, so a stalled attempt repeated could take the verify run's container |
| `readHandOff`, `readVerifyHandOff` | 30 s | 3 | after a lost result: one read says whether the hand-off committed and, if not, where the task went |
| `stageTree` | 30 min / 1 min | 1 | [Tests without credentials](#tests-without-credentials-confirmed) has this one and the next two |
| `runVerify` | `verify_timeout_seconds` + 5 min / 1 min | 1 | |
| `publishTree` | 25 min / 1 min | 1 | a repeat would sign another commit over the same tree |
| `releaseVerifySandbox` | 2 min | 1 | fenced; a failed removal is logged and doesn't fail the task |
| `runPresubmit` | 6 min / 1 min | 3 | [Skills-repo pre-submit](#skills-repo-pre-submit-confirmed). A throw still ends the run at once (`todo.md`) |
| `handBackForFix` | 30 s | 5 | |
| `failPresubmit` | 30 s | 1 | |
| `markPushed` | 30 s | 5 | |
| `openPullRequest` | 2 min | 1 | titles the PR with the goal, truncated, and fills its body with the plan and the suite's output, or that nothing is checked, all masked again since the body can be public. It adopts an open PR from the task's branch at the published sha, before it creates one and after a create that failed for any reason but a refused credential. Each request ends at 25 s |
| `recordPrOpened` | 3 min, all attempts together | 5 | reads the PR back and refuses a head other than the published sha. It can fail the task, so its attempts never overlap |
| `recordRunFailure` | 30 s | 3 | |
| `releaseTaskSandbox` | 2 min | 3 | `removed` or `unconfirmed`. Every container that can run an exec has a row, since the row is inserted before the start |
| `teardownTaskWorktree` | 30 min / 1 min | 3 | takes no cancellation: it runs only in the exit's own scope |
| `reconcileTaskPr` | 2 min | 3 | |
| `notifyCodingStream` | 30 s | 3 | builds its message from the row |

### The workflows

```text
plan:    claim → credentials → allocate → image → create sandbox → plan session → park
         ── handed off ── notify finalized
execute: claim → check executable → [resume] try resume ─hit→ session
         credentials → image → create sandbox → session → hand off to verify
         ── handed off ── notify handed_off
verify:  claim → read timeout → credentials → image
         → create (stage)   → stage tree ─unavailable→ release, wait, image, create (stage) again
         → create (suite)   → run verify
         → create (publish) → publish tree → release → presubmit
         → mark pushed → open PR → record PR opened
         stage tree, run verify ─hand_back→ release → hand back for fix ── handed off
         presubmit ─hand_back→ hand back for fix ── handed off
         presubmit ─fail→ fail presubmit → exit
a lost claim → skipped; every RunExit, and every failure the catch maps → exit
```

`exit` runs once, in this order:

| Arrives as | Steps |
|-|-|
| `recorded`, `ours`, `left: ended` | `releaseTaskSandbox`; `teardownTaskWorktree`, unless the run has no tree yet, the release is `unconfirmed`, or the lost activity was `allocateTaskWorktree`; for verify from `marking_pushed` on, `reconcileTaskPr`; for plan and execute, the notice |
| `left: moved` | nothing, except: from `parking` at `awaiting_approval`, the plan's notice |
| any `left` from `handing_off`, `handing_back` or `recording_pr` | the hand-off may have committed and lost its result, so `readHandOff` or `readVerifyHandOff` decides from **one** read of the row. The read behind the `left` isn't used, since a Cancel can land between two reads. `handed_off`: nothing is released, and the run ends as if the result had arrived. Else as `ended` or `moved` |

A task cancelled at `pending_verify` before verify claimed it still carries execute's token, so it reads `ended` and gets execute's cleanup, which no other run would do.

### Failure exits and cleanup

The forward path is one `try`, whose `catch` maps a failure to a cause; the exit runs outside it, so an exit activity's failure is never taken for a forward one.

| What reached the catch | Exit |
|-|-|
| `recorded_at_source` | the exit it carries |
| a timeout, or a worker shutdown (an `ApplicationFailure` typed `WorkerShutdown`, which `isCancellation` doesn't match) | `run_terminated`, naming the activity |
| any other activity failure | `unexpected_error` |
| the workflow's own cancellation, read from its scope, since `isCancellation` is also true of a cancelled activity | `run_terminated`, the exit, then the rethrow |

`recordRunFailure` and the exit run in one `CancellationScope.nonCancellable`. The exit sends nothing: the announcement was owed with the failure, so an unreachable server can't hold cleanup.

**Quiescence before destruction.** A timed-out activity may still run in a stalled process. So the exit first removes the task's containers through their rows, which ends every exec in them, and salvages the tree only once none is left. `unconfirmed` leaves the tree as it is. So does a lost `allocateTaskWorktree`, host work the exit can't stop.

**GitHub.** A push of one sha is idempotent; a PR create is not. So `openPullRequest` adopts only a PR from the configured repository's task branch into the default branch at the sha verify passed. `reconcileTaskPr`, on a failed or cancelled row, attaches an open PR from the branch whatever its sha, but for [a draft's](#closing-a-pr-confirmed), and advances nothing. `attachTaskPr` needs no run token: it fills an empty `pr_metadata`, and returns `attached`, `already`, `conflict` (another PR: logged, never overwritten) or `not_attachable`.

**A failed exit activity** fails the workflow, and [the lane's report](#the-lanes-report) finishes the task.

### Late attempts

A timed-out attempt can still be running when the exit has finished its cleanup. An activity whose effect no guarded write covers fences it (`fenceEffect`): immediately before the effect it reads ownership again, and stops if its cancellation signal has fired. It heartbeats so that the signal can fire, up to 30 s after the server timed it out.

| Late attempt | What it does | Window left |
|-|-|-|
| `createTaskSandbox` | removes and creates nothing once the run has lost the task. The askpass directory is fenced before its write, before the create and after it, and the attempt removes it itself on a refused fence, unless a successor holds the task: nothing else would, and it holds the PAT | a stall between a fence and its effect. It can remove the directory the exit's salvage uses, which then keeps its tree: a kept tree is recoverable, a leaked PAT is not. A container it created meanwhile is left to the reaper, since a removal by label could take the exit's salvage container |
| `openPullRequest` | creates no PR once the task failed | a create GitHub accepts after the fence. `reconcileTaskPr` attaches it if it runs later; else the operator closes it |
| `releaseVerifySandbox` | removes nothing after the exit's release | a stall inside the removal, which goes by the task's label and can take the exit's salvage container (`todo.md`) |
| `handOffToVerify` | not fenced: it checks ownership once, then removes the containers | the same |

### Sandbox, restarts and deploys

| Event | What happens |
|-|-|
| The process dies during an activity | one with a heartbeat timeout ends a minute later, any other at its start-to-close, up to 5 minutes. With no attempt left the task fails `run_terminated`, and the exit removes the containers first. A hand-on write runs again on the next worker, except `recordPrOpened` |
| A deploy during a session | `serve` waits 5 s for activities and then cancels them ([infrastructure.md → Shutdown](infrastructure.md#shutdown-confirmed)): `run_terminated`. Nothing resumes the session, which avoids repeating its side effects |
| A deploy during `openPullRequest` | `pr_open_failed` or `pr_validation_failed`, since it takes its own abort for a failed request (`todo.md`) |
| A deploy between activities | the workflow resumes from history. A change of command order goes behind `patched()` |
| A container of the previous process | boot's crash reconcile removes it. No session attaches to one: `runPlanSession` replaces it, and `runExecuteSession`, `stageTree`, `runVerify` and `publishTree` fail the task `sandbox_not_released` |

### Cancellation

A user's Cancel is one write, `cancelTaskIfActive`, and the row is the source of truth.

- Parked, or queued in its lane: the claim matches no row.
- During watched work: the first successful read after the change, 10 s apart, asks the exec to stop. An effect in flight can land: a push stays on the remote, and `reconcileTaskPr` attaches a PR.
- Otherwise the next owned write returns `left: ended`.
- An operator's **workflow cancel** reaches an activity through a heartbeat, and then takes the catch's cancellation row. A **terminate** runs no workflow code; the lane's report records it.

The lane holds its slot for a whole run. Runs of different functions for one task are ordered by [ownership](#ownership).

### The lane's report

A coding workflow fails only when its own failure path couldn't run: an exit activity ran out of attempts, a claim or `checkExecutable` failed before the `try`, or it was cancelled or terminated. The lane reports that as `flow/function.failed` ([Lane](orchestration-temporal.md#lane)), naming the execution whose token the row holds.

**What reaches the consumer is closed.** The triggers carry ids, and a coding workflow turns anything that reaches its top into `coding_run_failed` with the one detail `phase` (`CodingRunFailureSchema`). A failure of another shape is logged as a bug, and reconciled as if there were none.

`reconcileCodingRun` tries these in one transaction, with `task-failed` owed in it:

| The row | Write |
|-|-|
| the trigger's exact pending state, never claimed (`queued`; `awaiting_approval` at the trigger's stamp; `pending_fix` or `pending_verify` at its pass) | `failTaskAtTrigger`, `run_terminated`: no other run will take the task |
| a live status claimed by the reported execution | `failTaskIfOwned`, the same |
| anything else | nothing: the exit recorded it, a successor holds it, or a Cancel stands |

A claim that commits meanwhile conflicts with the first (`40001`), and the retry matches the second. If its 4 attempts fail, the workflow logs `coding run failure unrecorded` at error, and the task holds its admission slot until `cogmo coding cancel`.

### Telegram coding progress

`coding-progress` performs the channel action `follow_coding_task` ([transport/adapters.md → Channel actions](transport/adapters.md#channel-actions)) on every active session of the task's conversation. A channel that isn't running or doesn't support it is logged, and that chat gets no progress.

The adapter keeps one subscriber per task and chat. It subscribes first and then renders a snapshot of the row, so a subscriber that starts after the plan finalized still shows it. The plan is posted once per task and chat, and its keyboard only while the row's gate is open. Goal and plan reach the adapter through its own loader, never through history.

### Cutover re-arm

`cogmo temporal rebuild` ([temporal-rebuild.md](temporal-rebuild.md)), like the cutover to 3.0.0 before it, starts from a Temporal without the runs the rows were waiting for. `rearm-coding-tasks.ts` acts on every row created before the handover, after the gate re-arm and before the adapters start. Each item uses the id its normal path uses, so a re-run lands once.

| Status | Re-arm |
|-|-|
| `queued` | `coding/task/start` |
| `awaiting_approval`, unstamped, source `user` | `coding-progress` started again, which posts the keyboard from the row |
| `awaiting_approval`, stamped, or of a source with no gate | approved if it wasn't, then `plan-approved` |
| `pending_fix`, `pending_verify` | the task's containers and askpass directory removed, then the trigger at the row's pass |
| `planning`, `executing` | `cutover_abandoned` |
| `verifying` | the same removal, then `cutover_abandoned` |
| `pushed` | the PR looked up and attached, the same removal, then `cutover_abandoned` |
| any but an unstamped `user` plan, with no coding sandbox configured | `cutover_abandoned`. First, but for `planning` and `executing`, its askpass directory is removed and a `pushed` task's PR looked up. `[residual]` Those two keep an askpass directory a crash left |

**The fence** ([temporal-rebuild.md → The steps](temporal-rebuild.md#the-steps)). Each transaction, dispatch, kill and removal first checks that its handover row is still `rearming`, so a boot another has overtaken stops at its next effect. `[residual]` The one effect already past its check runs, and can take an object of a run the other boot started.

An abandoned task's tree is not salvaged and goes to the [clean-up](#clean-up-of-ended-tasks-confirmed). `[residual]` One abandoned at `planning` or `executing` keeps its container until the reaper takes it (`todo.md`). If GitHub can't be reached for the `pushed` lookup, the task is abandoned with its PR untracked, for the operator to close. Failing every parked task instead was rejected: the user would delegate intact work again.

### Failure modes

| Crash point or race | State left | Why safe, or the residual |
|-|-|-|
| An activity commits and its result is lost | the write stands | a hand-on write's next attempt finds it. After the last, `readHandOff` or `readVerifyHandOff` does. Otherwise `recordRunFailure` fails the task, or reads `ours`. `[residual]` a task failed for a forward write that landed; the user delegates again |
| The process dies during a session, the suite or a push | `failed: run_terminated` | the exit removes the containers, which stops their execs, then salvages the tree |
| `allocateTaskWorktree` lost | `failed: run_terminated` | the clone, or a `<path>.partial` one, stays for the [clean-up](#clean-up-of-ended-tasks-confirmed) |
| A PR create whose response is lost | owned | adopted at once, or attached by the exit. `[residual]` a create GitHub applies after both reads leaves an untracked PR for the operator to close |
| Another PR is on the row, or the PR's head isn't the published sha | `failed: pr_open_failed` | nothing advances and no `pr-opened` is sent. On another head the exit attaches the PR to the failed row, but not a draft's |
| `recordPrOpened` times out, or its worker is killed | `pushed`, or what it committed | no attempt follows. `[residual]` from `pushed` the task fails with its PR open; the exit attaches it if it finds it |
| A push the remote applies after the exit's salvage | `failed` | `[residual]` the branch stays, untracked; a new task uses a new branch |
| A hand-on write fails before it commits | owned | retried; out of attempts, `unexpected_error` and the exit |
| Cancel between two attempts of a hand-on write | `cancelled` | the next reads `left: ended`, and the exit reclaims |
| Cancel between `pushed` and `pr_open` | `cancelled`, the PR attached if it opened | `pr-opened` is never sent, so on the skills repo nothing registers it |
| A credentials check that found one missing writes after a later attempt found it | `failed: credentials_unavailable` | the next owned write reads the task ended. `[residual]` the user delegates again |
| The failure write fails (database down) | owned | `recordRunFailure`'s attempts, then the lane's report. `[residual]` past both, the logged `coding run failure unrecorded`. No exit runs: the containers go to the reaper and the tree to the clean-up |
| A claim or `checkExecutable` fails before the `try`, or an operator terminates the workflow | `failed: run_terminated`, by the report | `[residual]` no exit runs, as above |
| An operator terminates a lane | owned, or parked with its trigger spent | a terminated lane reports nothing. `[residual]` the slot is held until `cogmo coding cancel` |
| A restart between a create and its session, or during verify | `failed: sandbox_not_released`; the plan session replaces the container instead | no exec ever runs in a container boot's reconcile is killing |
| No coding sandbox is configured | nothing new is admitted | the activities that need only the database stay registered, so a run that starts fails its task at its first sandbox activity and still sends its notice. `[residual]` The exit pushes no work, and the clean-up checks no clone, since both need a container |
| The exit's release is `unconfirmed`, or an exit activity runs out of attempts | `failed`, announced | the tree goes to the clean-up, unsalvaged, and the container to the reaper |
| `parkPlan`'s last result lost after its commit | `awaiting_approval` | the exit sends the plan's notice. `[residual]` if a successor took the task and it has already ended, the exit reads that end as its own and removes the successor's containers |
| The relay or Temporal is down after a hand-off | parked, the event `pending` | sent once Temporal is back |
| The dispatcher refuses an owed trigger | parked, the event `refused` | `[residual]` the slot is held until `cogmo events owed retry` or `cogmo coding cancel`; the `events:owed` check warns |
| A workflow task fails (a bug, nondeterminism) | the run stalled, its lane slot held | retried until a deploy fixes it |
| A duplicate trigger | one run | the lane and the server within retention, the claim past it |
| A predecessor fails after its hand-off, or a late report arrives after its job id recurs | the successor's | the token matches only the reported execution |
| An approval arrives twice | one execute run | [Approval idempotency](#plan-gate-confirmed) |
| An approval arrives after a Cancel | `cancelled` | an unstamped task owes nothing; a stamped one's trigger loses its claim |
| `followCodingTask` finds no channel, or the process restarts around `parkPlan` | an unstamped `user` plan with no keyboard | `[residual]` it holds the slot until `cogmo coding cancel` (`todo.md`) |
| A failure nobody renders: any of verify's, or one from the report, a cutover, or after a restart | `failed` | the announcer posts some of the skills repo's ([Announcing](#the-fix-pass)). `[residual]` for the rest, and on any other repo, the user learns by asking |

### Tests

`plan`, `execute`, `verify`, `run-failed` and `plan-no-sandbox` integration files run the workflows over stubbed activities; `verify-orchestrator.integration.test.ts` runs verify's real ones against Gitea; `hand-on-retries` and `coding-shutdown` cover a lost result and a worker shutdown. Each workflow's histories replay in `temporal/flow/replay.test.ts`. No test covers the flow from `start` to `pr_open` on Docker, nor a timed-out activity read as `run_terminated`: the timeouts are the workflow's constants, the shortest 30 s (`todo.md`).

### Rejected

| Alternative | Why |
|-|-|
| The suite's output kept in process memory for the PR body, or left out | a restart loses it; the PR loses its evidence |
| A Cancel that cancels the workflow | the use case would need a Temporal client, and the run would record `run_terminated` |
| Leaving a Cancel to the next owned write | a billed session runs on for up to 35 minutes |
| A second plan attempt after a deploy | bills a full plan again |
| Filtering the lane's report inside the consumer | every laned function's failure details would enter its history |

### Not in this slice

| Not built | Why it would matter |
|-|-|
| Resuming an execute session a deploy or crash cut | saves the session, at the cost of its tokens and of side effects repeated |
| Announcing `run_terminated` and `cutover_abandoned` for any task with a conversation | the user learns of it without asking. Needs every channel to render a non-skills task |
| One workflow per task that waits on an approval Update | a tap could be refused with a verdict; it would hold a lane slot for days |
| `handOffToVerify`'s removal in an activity of its own (`todo.md`) | its write could then be retried |

## Skills-repo pre-submit `[confirmed]`

A coding task on the skills repo ends in a PR that register reads. Register makes checks the author's `.cogmo/verify` doesn't: the gates, the classifier, the path rules, the Pyodide check, the schemas, the release's own toolchain, and a 60 s cap on the skill's tests, where `.cogmo/verify` has only `verify_timeout_seconds` ([skills-deploy.md](skills-deploy.md#register-confirmed)). Without the pre-submit a refusal would reach the owner after the task had ended, and never the author.

So verify runs register's own checks as a **dry run** on the pushed tip, before the PR opens, and hands a refusal to a fresh execute session. The checks are register's code on the commit register will read, so they match by construction. The lockfile compile is the same command in both; only the package index moving between them makes them differ. On any other repo the stage passes at once.

| Rejected | Why |
|-|-|
| A copy of register's checks in the sandbox | it drifts from register, and the server-side ones need the server's code |
| An endpoint the CLI calls | a route from the sandbox to Cogmo, and a credential for it beside the repo's code |
| Resuming the author's session for the fix | ties the fix to a session file; the branch holds the work, and a skill is small enough to read afresh |

`[proposed]` A repo on a [connector](connectors.md) gets no pre-submit, so `chk_coding_repos_skills_on_sandbox` will keep the skills repo off one.

### Placement

`runPresubmit` runs between `publishTree` and `markPushed`:

- **After the push**, because register reads commits. The host runs no git in a tree a sandbox wrote, so nothing earlier can be read the way register reads it.
- **After the suite**, so its sessions are spent only on a tip that passed.
- **Before `markPushed`**, so a refused tip opens no PR.

It fetches the pushed branch from `remote_url` into the bare repo, under `refs/cogmo-presubmit/<task-id>-<run>-<fixPass>-<attempt>`: outside `refs/heads/`, so no register can name it, and one flat ref per attempt, so none blocks or shares another's. `<run>` is 16 hex digits of the run token's hash, since the token holds a `:`, which git forbids in a ref. It deletes the ref afterwards; a delete that fails is logged and leaves a ref nothing reads. The PAT is reached through `withGitAskpass` inside the activity. A fetched sha other than the published one is `unavailable` (`branch_moved`).

### The dry run

`SkillRunner.checkRegister` (`checkRegisterDryRun`) runs register's [steps](skills-deploy.md#register-confirmed) up to its transaction, with the runner's own sandbox client, compiler and repo. It takes no lock and writes none of a deploy: no row, no ref, no push, no notification. What it leaves is what any register's checks leave: a venv, the wheel cache, and its own [`skill_register_sessions`](skills-egress.md#egress-proxy) row where the egress proxy is on. For a draft's task it also compares the tip's manifest with the approved one (`spec_drift`).

| Verdict | Transition |
|-|-|
| `passed` | on to the PR |
| `refused`, with findings | a fix pass, or `failed: presubmit_refused` |
| `stale_base`: `main` is not an ancestor of the tip | `failed: presubmit_stale_base`. Nothing the author changes helps, since `main` only moves forward |
| `unavailable`: a register check that couldn't run, or the stage's own `fetch_failed`, `branch_moved` or `deadline` | on to the PR. The task has no pausing state, failing it would end it on an outage, and register checks again |
| `blocked` `[proposed]`, with the [blocked tier](skills-authoring.md#risk-tiers-without-a-human) | on to the PR: the author can't fix a deployment that lacks enforcement, and the owner decides |
| `base_moved` `[proposed]`, once drafts edit live skills; stored verdicts can already hold it | on to the PR: the draft's register ends the draft |

The fetch and the dry run share register's 300 s deadline. Past it the abandoned checks run on, and whatever they settle to is dropped. Any other throw is a bug, `unexpected_error`.

**Cost:** what one register's checks cost, one to five sandbox sessions.

### The fix pass

A failed install command, a failed suite or a refusal, with a pass left, moves the task to `pending_fix` and owes `coding/task/presubmit-refused`. `coding-task-execute-fix` claims it, creates a fresh container and starts a **fresh** session with the [fix prompt](#skeleton). Then the usual hand-off, a new verify run, a new dry run. There is no plan gate: the pass works inside the approved plan.

**The bound** is two passes per task (`PRESUBMIT_FIX_PASSES`), shared by all three causes, so at most three execute sessions and suites. `runPresubmit` has three attempts of its own, so an attempt lost before its verdict was recorded can repeat the dry run. A refusal also fails the task when an earlier pass stored one for the same tip under the same release: the same tip gets the same verdict, so `runPresubmit` doesn't run it again. A flaky suite is the exception, and the code makes none for it. Failing beats opening the PR, which register would refuse after paying for its sessions again.

**The sandbox.** Verify releases its container, askpass directory and scratch directory before it hands back, never after: the fix pass's container carries the same task label. The fix pass never resumes a container.

**Usage** is added to the row's, once per pass: the same UPDATE records `counted_fix_pass` and runs only while it is below this pass.

**Sizes.** The verdict keeps the first 100 findings, each cut at 400 code points, then a count per check. `failure_detail` keeps 8 KiB, cut at a finding. The event carries none: the session reads them from the row.

**Announcing.** After the first execute session no stream renders a failure. So `coding-announce-task-failure` posts a skills-repo task's failure into its conversation when the reason is `presubmit_refused`, `presubmit_stale_base`, `install_failed` or `install_unavailable`, or when the task had a fix pass. It emits `coding/task/failure-notice`, whose activity reads the detail and the branch from the row and performs `post_coding_failure` on each active session ([transport/adapters.md → Channel actions](transport/adapters.md#channel-actions)), fitted to the channel's limit. For `presubmit_stale_base` it names the pushed branch, so the owner can merge `main` into it and register it by hand. `[residual]` One attempt: a lost post isn't repeated, and the row keeps the reason. A task with no conversation, a draft's among them, gets no notice.

### Activities

| Activity | What it does |
|-|-|
| `runPresubmit` | reads the row's verdict first. One keyed to this run and pass is its own earlier commit, whose result was lost: it decides from it. A `refused` one from an earlier pass, for the same tip and `releaseVersion`, decides `fail` and writes nothing. Otherwise it fetches, judges, deletes the ref and writes the verdict. It returns `proceed`, `hand_back` or `fail`, never the verdict |
| `releaseVerifySandbox` | after the push, and before a hand-back or an install wait: `confirmOwned`, then removes the containers, the askpass directory and the scratch directory |
| `handBackForFix`, `failPresubmit` | one conditional UPDATE each, owing the event in the same transaction |

`coding/task/cli-done` carries an optional `fixPass`, absent meaning 0, and its id and the verify workflow's take the suffix `-f<n>` from pass 1.

### State machine

The unit is the `coding_tasks` row, and a pass is its `presubmit_fix_passes`, from 0 to 2. A run reads its pass from its trigger, never from the row, which its own transitions change.

| Transition | Writer | Guard | Writes |
|-|-|-|-|
| `verifying`, unchanged | `runPresubmit` | `verifying` under the run's token; skipped when the row holds this run's verdict for this pass, or a repeated refusal | `presubmit_verdict`, keyed by the run and the pass: that is how a repeated attempt tells its own write from an earlier pass's refusal |
| `pending_verify → verifying`, `pending_fix → executing` | the claim | the pass is the trigger's, so a trigger from an earlier pass loses | the token |
| `verifying → pending_fix` | `handBackForFix` | `verifying` under the token, a `refused` verdict or `verify_findings` of this run and pass `n`, and `n < 2` | `n + 1`, `verify_output` cleared, `presubmit-refused-<taskId>-f<n+1>` owed |
| `verifying → pushed` | `markPushed` | a verdict that goes on | — |
| `verifying → failed` | `failPresubmit` | a repeated refusal, one with no pass left, or `stale_base` | the reason and its detail |

A pass count that differs at `handBackForFix` while the row is still the run's is a bug, and throws. A `pending_fix` nobody claims holds the skills repo's one slot; `cogmo coding cancel` frees it.

### Failure modes

| Crash point or condition | State left | Why safe, or the residual |
|-|-|-|
| The dry run stalls past its deadline, in a sandbox create that takes no signal | `verifying`, the verdict `unavailable` (`deadline`) | the PR waits no longer. The abandoned checks read by sha, each deletes its session, and the reaper takes what is left |
| The worker dies inside `runPresubmit` | `verifying` | the retry finds its own verdict and decides from it, or runs again; past 3 attempts `run_terminated`. `[residual]` the scratch ref stays in the bare repo, inert |
| `handBackForFix` commits and its result is lost | `pending_fix` | the next attempt, or `readVerifyHandOff`, finds the commit |
| `failPresubmit` commits and its result is lost | `failed` | `recordRunFailure` reads `ours`, and the exit cleans up |
| `handBackForFix` fails past its attempts | `failed: unexpected_error`, announced | nothing was owed, so no fix pass starts |
| Cancel at `pending_fix`, when no run holds the task | `cancelled` | the next claim skips it. The worktree goes to the clean-up, as at `pending_verify` |
| The verify run dies after its hand-back | `executing` under the fix pass | the lane's report matches only the dead run's token |
| The release before a hand-back fails | the run goes on | the fix pass's create refuses until the container is gone |
| A fix pass changes nothing after a refusal | `failed: presubmit_refused` | the stored refusal has the same tip and release |
| A fix pass breaks the suite, or leaves other findings | the next pass, or `failed` | the shared cap |
| A fix pass amends or rebases pushed commits | `pushed` | its tree is published on the last pushed commit, whatever the tree's history |
| Two dry runs at once: an attempt the server timed out, or the previous task's register | — | separate refs, the first verdict of a run and pass wins, and the shared venv is guarded by `.ready` |

### With S10

A draft is the outer loop: a task that ends `presubmit_refused` or `presubmit_stale_base` parks its draft, and the owner's Retry buys the next task ([skill-drafts.md → Why it stops](skill-drafts.md#why-it-stops)). For credentials the dry run is a draftless register, on a draft's task too: its sessions hold what a draftless register's hold.

### Residual

**The dry run is advice, not a guarantee.** Register runs every check again, and can still refuse a tip that passed: `main` moved (another register, an approve, a rollback, or the previous task's auto-register, which can outlast that task's slot), the package index published between two lockfile compiles, a release tightened a check, a flaky or slowed suite, or a check that fails open when it can't run, the Pyodide check on a PyPI error or the boundary probe.

## Draft tasks `[confirmed]`

A [skill draft](skill-drafts.md) authors each attempt through a coding task of its own. The draft's workflow starts the task and reads its row until it is terminal. The task is an ordinary one, with the same statuses, claims, events and cancel. What differs is below. [Tests without credentials](#tests-without-credentials-confirmed) is a prerequisite: nobody reads a draft's code before it runs.

What a draft does by itself with a failure (rounds, retries, the wait for a limit's reset) is S10b, unbuilt ([skills-authoring.md → Coding failures](skills-authoring.md#coding-failures)). Today every failure parks the draft, and the owner's Retry buys the next task.

### The source `[confirmed]`

`trigger_source = 'skill_draft'`, `trigger_ref` the draft's id, `idempotency_key` `skill-draft:<draftId>:<attempt>`, and a null `conversation_id`, even for a draft that came from a chat: the draft posts its own cards. `chk_coding_tasks_draft_shape` holds that a draft's reference and key are set, its conversation is null and its branch, once assigned, is exactly `draft/<taskId>`; the key's form is the writer's. It lists the other sources by name, so a new source joins the list; `chk_coding_tasks_seed_from_draft` keeps the seed to drafts.

| Place | For a draft's task |
|-|-|
| `resolveGate` | no interactive gate, as `evolution`: the plan run clears it |
| `autoRegisterSkill` | skipped: the draft registers its own attempt |
| `announceTaskFailure` | skipped, having no conversation |
| `runPresubmit` | the approved manifest is compared too |
| `attachOpenTaskPr` | matches the PR's head against `published_commit` |
| `reconcileTaskPr` | also closes the PR ([Closing a PR](#closing-a-pr-confirmed)) |

### Names `[confirmed]`

`allocateTaskWorktree` names the branch and the directory once and saves them; everything after reads the row. The branch is `draft/<taskId>` for a draft's task and `cogmo/<taskId>` for any other, and the directory `<worktrees>/<repo>/<taskId>`. The id is whole: a UUIDv7's first 48 bits are its millisecond, so a shortened one could be shared by two tasks, and the second would adopt the first's clone.

**The prefix is a guard.** `autoRegisterSkill` refuses any branch but `cogmo/`, in every release since 3.0.0, so a release without drafts can't put a draft's skill live. 3.0.0 would also name a draft's task `cogmo/…`, which `chk_coding_tasks_draft_shape` refuses, so a task without a name yet fails there before its first session. A remote that lets Cogmo's identity push only some branches must allow both prefixes (`deploy.md`).

### Admission for a draft `[confirmed]`

`admitCodingTask` runs in its caller's transaction: it recovers by key, counts against the cap, inserts, and owes the start. `startDraftTask` calls it and moves the draft in the same transaction ([skill-drafts.md](skill-drafts.md#transitions)). A task over the cap is refused as a value, nothing is written, and the draft's workflow asks again every 5 minutes. No sandbox, no `skills` repo row, or a name that went live meanwhile parks the draft.

### The seed `[confirmed]`

`coding_tasks.seed` (`TaskSeedSchema`), written at insert and never after: `from`, a commit and the directory to take from it (`skills/<name>`), or null; and `findings`, what the attempt answers, masked and fitted to 32 KiB. It is null for a first attempt with neither.

**The tree starts as local `main` with the seed's directory laid over it.** In the staging clone, before any sandbox has it mounted, `allocateWorktree` cuts the branch at `baseSha`, fetches the seed's commit from the parent repo, removes the directory and restores the commit's (`git restore --source`, so its deletions count). The removal comes first because `restore` keeps a file whose blob the base shares, though the commit's own `.gitattributes` may check it out differently. It commits the result and points `refs/remotes/cogmo/seed` at it, then renames the clone into place. Git runs there without the host's config, attributes or template. A seed commit without the directory lays nothing over, so `main`'s stays. An earlier attempt's edits outside its skill are dropped.

| Consequence | Why |
|-|-|
| Nothing can conflict | the directory comes from one side, the rest from the other |
| Only a deploy after the allocation makes register refuse the base | the tip descends from the `main` read then |
| The checks see the whole skill as the change | `COGMO_VERIFY_BASE` stays `baseSha` |
| No commit of Cogmo's or of an earlier attempt is in `main..tip` | `publishTree` takes the tree, not its history |
| Teardown reads an untouched seeded tree as clean | the seed ref covers its commit |
| `main`'s own change to that directory is overwritten | nothing but Cogmo changes `main`, and a deploy of the skill makes register refuse the draft's commit. A [re-merge](skills-authoring.md#re-merge) `[proposed]` must put `main`'s diff in the findings |
| `[residual]` The PR's diff shows commits the remote lacks | while the mirror is behind |

**Which commit:** the `published_commit` of the latest attempt that has one, else `main`. An attempt that never passed its suite published nothing, so the findings can speak of code the session can't see. The prompt says they may be about another version, to be checked against the tree. The session is always fresh; the plan prompt and a fix pass's carry the findings, fenced as data.

| Rejected | Why |
|-|-|
| A merge commit of `main` and the earlier tip | it can conflict, and puts earlier attempts' commits in `main`'s history. The directory is all an attempt may change |
| Seeding from the salvage's WIP ref | it is best effort and pushed after the row fails, so an attempt would find it or not by a race |

### The attempt's commit `[confirmed]`

`fetchTaskTip` fetches the row's `published_commit` by sha into `refs/cogmo-draft/<taskId>` of the bare repo, outside `refs/heads/` so that no `cogmo skills register --branch` can name it. The draft calls it before it registers the attempt, and before it seeds the next one. It returns the sha, or `auth_failed`, `credentials_unavailable` or `unreachable`, which park the draft at `commit_unavailable`; when the ref already has the sha it fetches nothing. It is cut at 60 s, with its process group. Only an HTTPS remote gets the PAT, and only at the remote's own origin. The draft deletes its tasks' refs when it ends, best effort.

### Closing a PR `[confirmed]`

`closeTaskPr` closes the PR of a terminal draft task and returns `closed`, `already_closed`, `merged`, `none`, or an error: `task_running`, `not_found`, `credentials_unavailable`, `auth_failed` or `unreachable`. It keeps the branch, which the next seed is fetched from.

- **It never closes a stranger's PR.** It looks in the repository the recorded URL names, since the skills remote can change under an open draft, and closes only a PR whose head is the task's branch in the PR's own base repository, compared so because a rename leaves the recorded URL behind. Commits pushed to the branch later don't stop the close, which can be undone. A task with no recorded PR is looked up by its branch at `published_commit`.
- **A PR someone merged, closed or reopened by hand** changes nothing for the draft, which registers its attempt's sha and never reads the PR. A merge leaves the remote `diverged` ([skills.md](skills.md#repo-location)).
- A 404, which GitHub also answers when the PAT can't see a private repository, is `not_found`.
- `finishDraft` and `reconcileTaskPr` repeat only `unreachable`, three attempts in all; any other error is logged. `[residual]` The PR then stays open.
- `reconcileTaskPr` also calls it for a failed or cancelled draft task, since an Abandon can land while the PR is being created, and only the run's own exit sees it.
- `[residual]` A PR whose number was never recorded, in a repository the remote has left, stays open.

### A fault that is not the author's

`[confirmed]` An install command that exits 75 (`EX_TEMPFAIL`) says its input couldn't be fetched and trying later may work. The task keeps its tree, waits and runs the install again, with no session of the author's. The wait is the verify run's: `stageTree` returns `unavailable`, the workflow releases the container and repeats it after 2 minutes, 15 minutes, 1 hour and 2 hours. The fifth refusal is `install_unavailable`.

The skills repo's command exits 75 in two cases:

| Case | How it knows |
|-|-|
| the toolchain can't be fetched | the launcher first runs an empty script in the toolchain's own environment, where everything that reads is Cogmo's |
| a skill's compile or fetch fails, and the index doesn't answer | `.cogmo/prepare` then installs its own pinned PyYAML with no cache, cut at 30 s. If that fails too, the index is at fault, whatever `uv` printed: an unknown package and an unreachable index share an exit code |

A call still running nine minutes in is ended, inside the step's ten-minute cap, so a hung index exits 75 and a slow install is charged to the author. The launcher leaves its login shell with `exec`, since the image's `~/.bash_logout` would replace the code. Register's own compile takes the same control and returns the pausing `transport_failed`, so an outage that begins later spends no fix pass either.

- `install_retry_at` is for display (`cogmo coding list`). It means waiting only at `verifying` and while it lies ahead, so nothing clears it.
- The task holds its repo's slot through the wait; another skills task would meet the same index.
- A Cancel frees the slot at once, but the run sees it at its next create, so the tree goes up to two hours later.
- `[residual]` An index that serves PyYAML and not the skill's package is charged to the author, as is an outage that ends before the control. A toolchain that can never be fetched is waited for like an outage.

### A usage limit `[confirmed]`

A session the subscription's limit ended fails its task `usage_limited`, for every source. **The stream decides, never its text:** a `result` with `is_error` and `api_error = "usage_limit_reached"`. Any other error, a 429 without that code included, is `cli_exit_error`.

`usage_resets_at` is `resetsAt` of the session's last rejected `rate_limit_event`, when it lies ahead and within eight days, else null. Nothing starts the task again: the user asks once it has reset, and a draft waits for its owner's Retry. Waiting inside the task was rejected, since it can take days in a slot others share. At the plan a limit costs a worktree and a container; later, the session's unpublished edits, as with any session that dies.

The fields are the pinned CLI's. It sets them from a 429's `anthropic-ratelimit-unified-*` headers, for a subscription's token only, and ends the session at once; a 429 without those headers it retries for minutes. `claude-cli.integration.test.ts` runs it against a server that answers with and without the limit's headers, so a bump that renames one fails there. `[residual]` A CLI that waits instead of ending is cut by the session's caps, `unexpected_error`.

### What a task can cost

Nothing enforces `task_token_budget`. A task is bounded by its sessions: a plan, an execute and at most two fix passes, 30 minutes each, so two hours of Claude. The owner's Abandon cancels a task still running. `[proposed]` S10b's draft cancels one that isn't terminal after 8 hours, and bounds the tasks of a draft ([Cost bounds](skills-authoring.md#cost-bounds)).

### Rounds and fix passes

`presubmit_fix_passes` is the task's counter and `attempt` the draft's; neither writes the other's. A fix pass never moves the draft, which reads only a terminal row. `[proposed]` S10b adds `round` to the draft, spent only when a check judged the author's work and refused it ([skills-authoring.md → Coding failures](skills-authoring.md#coding-failures)).

### Failure modes

Those between the task and its draft; the draft's own are in [skill-drafts.md](skill-drafts.md).

| Crash point or race | State left | Why safe, or the residual |
|-|-|-|
| `startDraftTask` fails, or commits and loses its result | no task, or `queued` with its start owed | one transaction; the repeat reads the draft as already moved |
| Two drafts pass each other's count | two tasks on the repo | the cap's accepted race; each has its own directory |
| The relay refuses the owed start | `queued` with no run | logged; the owner's Abandon cancels it |
| The process dies while the tree is cut or seeded | `failed: run_terminated` | `[residual]` the clone stays, as after any lost allocation |
| The author changes nothing in a seeded attempt | as its checks decide | the seed is published and judged again |
| A commit can't be fetched | the draft at `commit_unavailable` | nothing was judged. `[residual]` one the remote has lost never comes, and the owner abandons |
| Abandon while the PR is being created | `cancelled`, the PR attached and closed | `[residual]` it stays open if the run's exit looks before GitHub lists it, or never runs. Nothing registers it |
| The process dies during the wait for the index | `verifying`, no container | the sleep is Temporal's |
| The task is cancelled while parked between two runs | `cancelled` | the worktree goes to the [clean-up](#clean-up-of-ended-tasks-confirmed), as for any task |
| Temporal is rebuilt | [Cutover re-arm](#cutover-re-arm) | the draft's wake follows: it waits on a re-armed task, and parks on an abandoned one |
| A rollback to 3.1.0 | the task as its run leaves it | that release reads everything stored on the task, and registers nothing of a draft's |
| A rollback to 3.0.0 | the task fails, or goes on to a PR its auto-register refuses | **3.0.0 runs a suite beside the push credentials.** So the operator stops `serve` and cancels every draft's task first ([deploy.md](../deploy.md#rolling-back-with-a-skill-draft-open)). A run waiting for the index stalls until the upgrade |

### Left out

- **Draft ids in `coding/task/*` events.** The draft reads the row, and a Cancel emits none.
- **A quota or priority for the source.** A draft starts from its owner's request.
- **A probe of the index after the task has ended.** Repeating the install in the run that holds the work needs no new session.
- **Keeping work that never passed its tests.** It takes a push on the failure path and a fallback when that fails; the findings carry over instead.

## Tests without credentials `[confirmed]`

A task's tests are code the task just wrote, and for a skill draft nobody reads it before it runs.

**The rule.** Verify runs code a task wrote only in a session that holds no credential and can't write what a later session with one will read. `[residual]` The stage falls short of that: it holds no credential, but its `git add` runs any filter the worktree configures, with both trees writable. The session that holds the push identity runs no code from the worktree. On a repo whose author runs no code, the skills repo, no session with the Claude token runs any either. `[residual]` On every other repo the author keeps its shell, so what it runs there runs beside the Claude token.

| Session | Runs | Holds | Mounts | Network |
|-|-|-|-|-|
| Author (plan, execute, fix) | the CLI | the Claude token | the worktree, the task's home | the sandbox's |
| Stage | the repo's install command, if any; Cogmo's staging commit and checkout | nothing | the worktree at `/workspace`; the scratch `tree` and `cache` under `/cogmo-verify/`, each its own bind | the sandbox's; no Docker socket |
| Suite | the repo's verify command | nothing | the scratch `tree` at `/workspace` and `cache` at `/cogmo-verify/cache`; never the worktree or the task's home | none and no Docker socket for a repo with an install command, else the sandbox's with the task's socket |
| Publish | Cogmo's git, in a repository it created | the PAT and the signing key | the worktree, read-only; the askpass directory | the sandbox's; no Docker socket |

The last three have no home volume. A suite with the Docker socket reaches neither the worktree nor the task's home through it: the proxy refuses host binds and volumes the task doesn't own ([sandbox.md → Proxy Design](sandbox.md#proxy-design)).

### The three sessions `[confirmed]`

```text
verify:  claim → timeout → credentials → image
         → create(stage)   → stageTree
         → create(suite)   → runVerify
         → create(publish) → publishTree → release → presubmit → PR
stageTree, runVerify ──failed, a pass left──▶ release → hand back for fix
stageTree ──unavailable──▶ release → wait → image → create(stage)
```

Each create removes the task's containers and goes on only once they are confirmed gone. Only `publish`'s writes the askpass directory, and none of the three loads the Claude token.

**`stageTree`**

1. Runs the install command, if any, as `bash -lc` with `COGMO_VERIFY_BASE` and `COGMO_VERIFY_CACHE`.
2. `git add -A`, and an unsigned commit on a dirty tree, with hooks and fsmonitor off.
3. Empties the scratch tree, since steps 1 and 2 could have left git config there. Then, reading neither the user's nor the system's git config, it runs `git init`, fetches the worktree's HEAD, branches, `origin/*` refs and tags, and checks the sha out. The checkout has none of the worktree's git config, so this checkout runs no filter the task configured.
4. On a repo with no install command, copies the worktree's git-ignored files in, overwriting nothing, so the suite finds the `node_modules` or `.venv` the author built. `[residual]` A `.venv` that links to a Python in the author's home dangles there. A suite there can therefore pass on an ignored file the PR lacks; CI on the PR is what tells.

**`runVerify`** runs the suite in that checkout. Nothing it writes reaches the worktree, or the repository `publishTree` reads.

**`publishTree`** runs no git inside the worktree's repository, whose config and hooks the task could write:

1. Creates a bare scratch repository and fetches the worktree's HEAD with the [salvage's hardening](#worktree-teardown-confirmed). Only `git-upload-pack` reads the worktree's config, and it runs no hook or filter. A HEAD other than the staged sha is `push_failed`.
2. Picks the parent, the first that applies: the row's `published_commit`; the sha of its `refused` verdict, for a task first pushed by a release without that column; `baseSha`; none, when the remote has no branch at all. An assignment with no `baseSha` on a repo that has one is `push_failed`.
3. When the staged tree is the parent's own, publishes the parent again. Otherwise `commit-tree -S` over the staged tree, with that parent, the goal as message and the identity as author.
4. Pushes to the task's branch by URL, without force, then writes `published_commit`.

So each pushed commit descends from the one before, whatever history the worktree holds, and the author's commits arrive as one per verify. An unchanged tree keeps its sha, which the repeated-refusal check compares.

### The scratch directory `[confirmed]`

`<worktreePath>.verify` on the host, holding `tree/` and `cache/`. Its identity is the worktree assignment, so no row records it. Cogmo creates it, since a named volume's mount point would belong to root. A session gets the two as separate binds, never their parent: a mount root can't be replaced from inside, so no session can swap one for a symlink and choose what the next create mounts.

| When | What happens |
|-|-|
| The `stage` create | removed and created empty, so no run sees an earlier run's tree or cache. A removal that fails throws |
| The `publish` create | removed, best effort |
| `releaseVerifySandbox`, and the exit | removed, best effort, only once the containers are confirmed gone: a live process could steer a recursive delete through a symlink |

`[residual]` A create that stalls between its fence and the `mkdir` can leave an empty directory after the exit.

### A repo whose author runs no code `[confirmed]`

Two `coding_repos` columns, written for the skills repo at every boot. `/repo add` writes `true` and null, and refuses the name `skills`.

| Column | Effect |
|-|-|
| `author_runs_code = false` | every author session gets `--restricted`, `--tools "Read,Edit,Write,Grep,Glob"`, `--strict-mcp-config`, for execute and fix `--permission-mode acceptEdits`, and `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1` |
| `verify_install_command` | set: the stage session runs it, and the suite gets no network and no Docker socket |

What the flags do, checked by running the pinned CLI against a mock API:

- `--restricted` removes the tools that run commands, holds the file tools to the working directory with symlinks resolved, and loads no hook, setting or MCP server from the worktree or the home. The `--tools` list also drops WebFetch and subagents.
- `acceptEdits` without a prompt channel refuses a write to `.git` or `.claude`, where `bypassPermissions` allows it, so the author can't plant git config a later command would run.
- The variable stops the CLI's own `git status` at startup.
- Restricted mode loads no `CLAUDE.md`, so the prompt tells the author to read the repo's.

The author learns a test's result from a fix pass. It can't delete a file or read `main`'s version of one, so the prompts tell it to empty one, and the install command resets an emptied path.

**The skills repo's install command** is a launcher kept on the repo's row, so no branch can change it. It extracts `.cogmo/`, `pyproject.toml` and `uv.lock` from the commit `COGMO_VERIFY_BASE` names into a directory outside the worktree and runs that copy of `.cogmo/prepare` under an isolated interpreter. `uv` and `ruff` get that configuration by path and discover none, so nothing the author wrote configures or is imported by the step. It refuses a skill path that is a symlink. Then it:

1. resets each changed path the author left empty: to the base's version, or deleted when the base has none;
2. for each changed skill, writes `requirements.lock` with register's compile command, or removes it when the skill declares no dependency;
3. formats `skill.py` and `test_skill.py`, since the author has no formatter and register refuses other layouts;
4. fetches the toolchain, its Python and the locked dependencies into the cache, which the suite uses with `UV_OFFLINE=1`. The cache is at the same path in both sessions, as a managed Python needs. Both commands set `UV_LINK_MODE=copy`, since the cache and the tree are separate mounts. PyYAML is in the project's `prepare` group, which `.cogmo/verify` runs without, so no skill comes to rely on it.

Compile and fetch take wheels only (`--only-binary :all:`), so no package's build code runs, and the fetch starts no Python with a package on its path, where a `.pth` file would run.

| Exit | Meaning |
|-|-|
| 78 (`EX_CONFIG`) | nothing on the branch can make it pass: `install_failed`, no fix pass. The skills repo's exits so when the base commit has no `.cogmo/prepare` |
| 75 (`EX_TEMPFAIL`) | a download was unreachable: the run [waits and repeats](#a-fault-that-is-not-the-authors) |
| any other, or past its 10-minute cap | a fix pass, since an author without a shell can learn no other way that a dependency has no wheel or doesn't exist |

### State machine

The unit, its passes and its statuses are the [pre-submit's](#state-machine). Each write below is guarded on `verifying` under the run's token.

| Transition | Writer | When | Writes |
|-|-|-|-|
| `verifying`, unchanged | `stageTree`, `runVerify` | the command failed with a pass left | `verify_findings`, keyed by the run and the pass; the suite's also `verify_output` |
| `verifying`, unchanged | `stageTree` | exit 75 with a wait left | `install_retry_at` |
| `verifying`, unchanged | `publishTree` | after the push | `published_commit` |
| `verifying → pending_fix` | `handBackForFix` | findings of this run and pass | as for a refusal |
| `verifying → failed` | `stageTree` | exit 78, or any but 75 with no pass left; exit 75 with no wait left; staging failed | `install_failed`; `install_unavailable`; `stage_failed` |
| `verifying → failed` | `runVerify` | no pass left | `verify_failed` or `verify_timed_out` |
| `verifying → failed` | `publishTree` | git refused | `branch_conflict`, `auth_failed` or `push_failed` |

The fix session reads what its pass owes from the row, the findings or the refusal keyed to the pass before, and throws when there is neither. Its prompt carries the output fenced as data. Captured output is masked and keeps its last 8,192 characters (UTF-16 units, plus a note of the cut or the timeout); what is left of a secret the cut ran through is dropped, since masking no longer recognises it.

**Teardown** also reads `HEAD^{tree}`: the worktree's HEAD is never the pushed commit, so a clean worktree whose tree is `published_commit.treeSha` is `clean`, with nothing to salvage.

### Budgets

| Activity | Start-to-close / heartbeat | Inside | Attempts |
|-|-|-|-|
| `createTaskSandbox`, each of three | 5 min / — | — | 1 |
| `stageTree` | 30 min / 1 min | install command 10 min; the fetch, the checkout and the copy 5 min each; other git 60 s | 1 |
| `runVerify` | `verify_timeout_seconds` + 5 min / 1 min | `verify_timeout_seconds` | 1 |
| `publishTree` | 25 min / 1 min | each fetch, `ls-remote` and the push 5 min; other git 60 s | 1 |

**Versioning.** The three sessions sit behind `patched("coding-verify-three-sessions")`, called immediately before the first create. The old order's activities stay registered until no open run predates it, and run nothing: they fail the task `sandbox_not_released`, so no suite of an old run starts beside a credential, and `runVerify` refuses a container a previous process started. `fixPass` stays an optional argument: without it a failed install or suite ends the task, so an older history never gets a `hand_back` it has no command for.

### Failure modes

| Crash point or condition | State left | Why safe, or the residual |
|-|-|-|
| The process dies in `stageTree`, `runVerify` or `publishTree` before its push, or a result is lost | `failed: run_terminated` | one attempt each; nothing was published. The salvage pushes the worktree. `[residual]` a fix pass lost to a crash |
| `publishTree` pushes, then dies or loses its result | `failed: run_terminated` | a second commit would differ in its time. `[residual]` the branch stays on the remote with no PR, and where `published_commit` wasn't recorded the salvage may push the same work again as a WIP ref |
| The process dies between two activities | unchanged | the workflow resumes, and the next create removes the earlier container |
| It dies between a create and its activity | `failed: sandbox_not_released` | the container is another instance's, so nothing runs in it |
| A create can't confirm the earlier containers gone | `failed: sandbox_not_released` | no session starts beside the one before it; the reaper removes them |
| `releaseVerifySandbox` can't | unchanged, the scratch directory kept | a fix pass's create refuses until they are gone |
| Staging, the checkout or the copy fails | `failed: stage_failed`; past its cap `unexpected_error` | the author neither caused it nor could fix it. The salvage pushes the WIP ref |
| The suite's process is killed, by the memory limit say | as a failed suite | the exit code is the verdict |
| The suite's container disappears | `failed: unexpected_error` | no exit code, no verdict |
| The scratch directory can't be emptied at `stage` | `failed: unexpected_error` | the suite never runs in a stale tree. The directory goes with the clone, once the clean-up lets that go |
| The best-effort removal fails, or a run dies with no exit | unchanged | the next stage create empties it. With no later run it goes with the clone |
| The worktree's HEAD isn't the staged sha at publish | `failed: push_failed` | nothing the suite didn't pass is published |
| Something else moved the task's branch | `failed: branch_conflict` | no push forces. A branch deleted or moved back is recreated or advanced, since the push checks ancestry only |
| A task cut from an empty repo finds a branch there | `failed: push_failed` | there is no recorded base; the user delegates again |
| The task changed nothing | `failed: pr_validation_failed` | GitHub refuses a PR with no commits |
| A fix pass rewrote the branch | `pushed` | the parent is the row's, not the worktree's |
| A fix pass changes nothing after a failed suite | the suite runs again | the cap ends the loop |
| Cancel in any session | `cancelled` | the watch asks the exec to stop at its next successful read |

**Cost.** Two more container starts per verify, and on the skills repo the toolchain fetched again each time. There a failing test costs a fresh session where the author's own loop would take seconds.

**Residuals**

- The stage session, and the suite of a repo with no install command, can read the task's files and reach what the sandbox's network reaches.
- On a repo whose author has a shell, a filter the stage's `git add` runs can alter the checkout, so a suite can pass on files the published tree lacks. It can also write the worktree a fix session opens beside the Claude token, which that author could already do.
- A branch the author merged `main` into is published as one commit with one parent, so the PR shows `main`'s changes as its own until `main` is merged again.
- A suite that relied on the author's home (a browser download, a package store) must fetch it itself.
- A checkout with Git LFS files or submodules holds pointers or empty directories, and a publish uploads no LFS object.

## Autonomy Gates `[confirmed]`

Two gates: plan approval before execute, and the PR's merge. Execute runs unattended in the sandbox.

### Plan gate `[confirmed]`

The plan session runs with `--permission-mode plan`, and its text is stored in `coding_tasks.plan`. Who clears the gate depends on `trigger_source`:

| Source | Gate |
|-|-|
| `user` | the plan is posted to the chat with **Approve**, **Revise** (cancels the task and asks what should change; the next turn delegates anew) and **Cancel**. The tapper must resolve to the Cogmo user who owns the conversation, else `identity_rejected`; a stranger's tap never reaches the handler. Setup maps every allowlisted Telegram id to one Cogmo user, so each of them can tap a keyboard they can see ([transport/identity.md](transport/identity.md)) |
| `user`, with `profiles.coding_autoapprove_mode = 'on'` (default `off`, set by `/profile autoapprove <name> [on\|off]`) | the plan run clears it; the plan is still shown. A task with no conversation reads as `off`. The mode is read by the attempt that commits |
| `evolution`, `signal_pipeline` | the plan run clears it: there is nobody to tap. The PR is the one human checkpoint, and a bad plan wastes only its own tokens |
| `skill_draft` | the plan run clears it. The owner has approved the skill's spec card ([skill-drafts.md](skill-drafts.md)) |

Clearing the gate stamps `plan_approved_at` and records `coding/task/plan-approved` owed in one transaction, so a Cancel that lands first stands: the tap's, which locks the row at `awaiting_approval`, or the plan hand-off's own (`parkPlan`), conditional on `planning` and the run's token. `plan_approved_at` says when the gate cleared, not that a human cleared it, and nothing on the row does: a `user` task the profile auto-approves gets the same stamp. A Temporal rebuild stamps an automated task's plan in a transaction of its own and sends the trigger after it.

**Approval doesn't expire.** The branch is isolated from the base until merge, and the plan is on the row. The gate has no timeout: no run is held open while it waits.

**Approval idempotency.** `approvePlanIfPending` is atomic, so a second tap changes nothing and shows "already approved". The event is recorded owed again anyway: an owed row is deleted once sent, so a tap can't tell a double tap from a first one whose trigger was refused, and this event is the only trigger of `coding-task-execute`. The duplicate collapses on `plan-approved-<taskId>`, and past retention the claim is conditional on `awaiting_approval`. `planGateEmission` (`plan-gate.ts`) holds that rule for both callers.

### Sandbox isolation `[confirmed]`

**The container is the security boundary.** There is no per-tool-call gate, deny list or decision log; the user sees tool calls in the progress stream. Two reasons:

1. The CLI resolves tool decisions itself unless it is given `--permission-prompt-tool stdio`, which the Agent SDK adds for a `canUseTool` callback, and a subscription token may not be used with the Agent SDK ([Subscription Auth](#subscription-auth-confirmed-but-for-codex)).
2. The blast radius is bounded:
   - **The daemon** must be rootless, so an escape from the container reaches the daemon's user. `SANDBOX_ALLOW_ROOTFUL_DAEMON=true` accepts a rootful one, where it can reach the host's root ([sandbox.md → Runtime](sandbox.md#runtime-confirmed)).
   - **The Docker API proxy** rebuilds every container and exec create from an allowlist: no child is privileged, joins a host namespace or mounts a host path, and requests are forwarded only for the task's own objects. What it leaves open, such as a pull from any registry a public name reaches, is under [sandbox.md → Enforced today](sandbox.md#enforced-today-confirmed).
   - **The container** has no capabilities and runs under `no-new-privileges`.
   - **Credentials:** the author's session holds the Claude token and no other. `[residual]` It has network access and a home volume it can write, and every task gets the same long-lived token. So a hijacked session can copy the token out, and ending the task doesn't end its use: only its expiry or a revocation at Anthropic does. The PAT and the signing key are in the publish container, and the PAT in teardown's push container; neither runs code from the worktree.
   - **Time:** each session has wall-clock and idle caps ([Per-callsite exec timeouts](#per-callsite-exec-timeouts-confirmed)).

What leaves the sandbox: a push from the publish and teardown containers, bounded by the PAT's scope, so give the bot account write access only to registered repos; outbound HTTP; and child containers, under the proxy's policy. The Cogmo process opens the PR.

**CLI invocation contract**

| Flag or variable | Plan | Execute | Why |
|-|-|-|-|
| `-p`, `--output-format stream-json`, `--verbose` | ✅ | ✅ | headless, machine-readable; `stream-json` needs `--verbose` |
| `--input-format stream-json` | ✅ | ✅ | the prompt is one `{type:"user"}` line |
| `--include-partial-messages` | ✅ | ✅ | streams text to the user |
| `--permission-mode plan` | ✅ | ❌ | read-only by CLI contract |
| `--permission-mode bypassPermissions` | ❌ | ✅ | the default mode denies its own prompts with nobody to answer, and gives up; `acceptEdits` still asks before Bash, with the same end. `acceptEdits` with `--restricted` [where the author runs no code](#a-repo-whose-author-runs-no-code-confirmed) |
| `--resume <sessionId>` | ❌ | ✅ | execute resumes the plan's session; a fix pass starts a fresh one |
| `ANTHROPIC_DEFAULT_MODEL=<CODING_CLAUDE_MODEL>` | ✅ | ✅ | every session's model; `opus` by default, the newest the pinned CLI knows. A resumed session starts on it too, whatever model planned it, unless the account's organization sets a default or restricts models. It has the lowest rank: the repo's `model` in `.claude/settings.json` wins, and `ANTHROPIC_MODEL` over both ([precedence](https://code.claude.com/docs/en/model-config#set-a-default-model-for-new-sessions)). The CLI ignores `default`, `inherit`, `opusplan` and `haiku` here, so the setting refuses them. On an account that can't use the model the CLI tries older Opus versions, which Cogmo logs and the task doesn't report; when none is available the session fails `cli_exit_error` |
| `--model`, `--effort` | ❌ | ❌ | `--model` would outrank the repo's settings; effort is the model's default unless the repo sets one |
| `--permission-prompt-tool stdio` | ❌ | ❌ | the sandbox is the boundary |
| `--bare` | ❌ | ❌ | it would skip the repo's `CLAUDE.md`, which should count |
| `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` | ✅ | ✅ | a `-p` run otherwise stays open, silent, while a background command runs ([docs](https://code.claude.com/docs/en/headless#background-tasks-at-exit)), so a leftover dev server trips the idle cap and fails a finished task |
| `CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1` | ✅ | ✅ | undocumented, found in the CLI binary. Remote flags, cached in the home volume, decide part of the tool list, so sessions and cassettes would differ by whether one reached the internet. It turns off any other remotely gated behaviour too; only the tool list was measured |

**Shutdown contract.** Stdin's EOF is the CLI's graceful-shutdown signal. A runner writes one user frame and closes stdin; the CLI emits `result` and exits. It needs a real pipe: the CLI has exited 0, silently, when its stream input was a regular file. `claude-cli.integration.test.ts` pins this through the hijacked Docker stream, for plan and execute, within 4 minutes, under the CLI's 5-minute idle cap. Re-check it at every CLI bump.

### Merge gate `[confirmed]`

A task ends in a **ready-for-review PR**. Cogmo never merges and never pushes to `main`. The PR isn't a draft: verify has passed, the one reviewer is the user, and a draft only adds a click and suppresses some CI.

**The skills repo is the exception:** its PR is a record, and register advances `main`: for a draft once its owner approves the deploy, for another task when its PR opens, without a tap unless the risk tier is `approve` ([skills-deploy.md → Register](skills-deploy.md#register-confirmed)).

## Git Identity `[confirmed]`

A fine-grained PAT and an Ed25519 SSH signing key on a dedicated bot GitHub account, stored encrypted as one secret, `github_identity:<name>` (`GitHubIdentitySchema`: `pat`, `sshPrivateKey`, `sshPublicKey`, `login`, `id`). A repo picks one through `coding_repos.identity_name`.

`cogmo setup` asks for the PAT (`COGMO_GITHUB_PAT` when non-interactive), checks it against GitHub's `/user`, generates the key and prints the public half, to be added to the account as a **signing key**, which is what makes commits show as verified. The private key never leaves the encrypted table except as below, and one can't be imported. Nothing scopes or expires the PAT: limit it to the registered repos and rotate it quarterly.

### Credential delivery

A per-task directory on the host, `${SANDBOX_ASKPASS_DIR}/<rootTaskId>/`, mounted read-only at `/tmp/cogmo-askpass/` in the one container that pushes, from the `publish` create to its release (`src/sandbox/askpass.ts`). Teardown's push container gets one with the PAT alone: the signing key is written with it, and unlinked before the mount.

| File | Mode | Holds |
|-|-|-|
| the per-task directory | 0700 | this is what keeps the files private on the host |
| `helper` | 0755 | a script that prints the PAT, named by `GIT_ASKPASS` |
| `pat` | 0644 | the PAT. World-readable because the container's non-root user reads it through a mapped uid |
| `signing-key` | 0600 | the private key: `ssh-keygen -Y sign` refuses anything broader |
| `signing-key.pub` | 0644 | the public key |

Signing is per invocation: `git -c gpg.format=ssh -c user.signingkey=<path>`. No `~/.git-credentials` or `~/.netrc` is written, so `gh`, `npm`, `pip` and `curl` in a container have no credential. `deleteByTaskId` removes the directory, and may be repeated. `[residual]` The files are on disk while the push runs, and a process in that container could read them; only Cogmo's git runs there.

`[proposed]` **A vault socket** instead: a helper that serves credentials on a per-task Unix socket, so none reaches the container's disk and closing the socket ends further reads. A credential already copied stays good until it expires. It costs a few hundred lines, a helper per tool that needs auth, and harder debugging. It pays off with a **GitHub App**, whose installation tokens expire after an hour; the App also gives a cleaner audit trail. A PAT is enough for one user until then.

## Repo Registry `[confirmed]`

A repo must be registered before Cogmo works on it, in Telegram with `/repo add`, `/repo list` and `/repo remove`. There is no CLI command.

- `/repo add` alone opens a dialog: name, URL, check command (`skip` for none), confirm. Cogmo then clones it into `${COGMO_REPOS_DIR}/<name>` with the default identity's PAT, through a one-shot askpass helper on the host (`src/secrets/git-askpass.ts`).
- `/repo add <name> <path> <url> [<check command>]` registers a clone that exists. The command is the rest of the message, but for spaces around it.

The check command is stored as `verify_command`. Without one the column holds the no-op `true`: verify runs it and passes, so **nothing is checked**. The reply to `/repo add`, `/repo list`, the author's prompts, the progress message after execute and the pull request each say so (`src/agent/coding/verify-command.ts`). Changing the command later takes an edit in the database.

`/repo add` sets none of these:

| Column | Today |
|-|-|
| the allowed backends | `claude`, and not read |
| the devcontainer | null, since nothing parses one yet `[proposed]`. A task runs the row's `image` when it has one, else `COGMO_DEVBASE_IMAGE` |

## Memory Layers `[proposed]`

| Layer | Scope | Storage |
|-|-|-|
| In-session `[confirmed]` | one CLI session, resumed by `session_id` | the CLI's own session file, on the task's home volume |
| Task `[confirmed]` | one `coding_tasks` row | Cogmo's database |
| Task-runner | Cogmo's guidance, the coding profile's steering rules | `~/.claude/CLAUDE.md` in the task's home, rendered at its start |
| Repo knowledge | facts about a repo across tasks | the repo's own `CLAUDE.md` |

**Repo knowledge belongs in the repo**, where people and Claude Code both look. A copy in Cogmo's memory would split the source. So the Observer, after a task, files a small coding task (`trigger_source = 'evolution'`) that proposes the `CLAUDE.md` edit, under the usual PR gate. The skills repo is excluded: its `CLAUDE.md` is generated.

## Base Image `[confirmed]`

`cogmo/devbase` is the image of a task whose repo stores none, which is every repo `/repo add` registers (`COGMO_DEVBASE_IMAGE`; by default the release's published build, or `latest` outside a release image): Ubuntu 26.04 with Node 26 and pnpm, Python 3.14 and uv, git, fd, jq, curl, and the Claude Code CLI, run by the non-root user `vscode` (uid 1000). It has no Codex, Go or Rust.

- A task can't install system packages: `no-new-privileges` blocks `sudo`. A deployment whose repos need more sets `COGMO_DEVBASE_IMAGE` to an image that has them.
- The pins (`claude`, npm, pnpm, uv) live in `docker-bake.hcl` alone; the Dockerfile's ARGs have no defaults, and `docker-bake.integration.test.ts` holds the two together.
- **The CLI's session files are an upstream contract:** resuming depends on where it writes them. The exact pin and `claude-cli.integration.test.ts`, which plans and then resumes, catch a change at a bump. No test asserts the path.

`[proposed]` A managed-policy `/etc/claude-code/CLAUDE.md` in the image, with invariants a repo can't override ([Injected context](#injected-context)), and cache volumes under [sandbox.md → Cache volume scoping](sandbox.md#cache-volume-scoping).

## Progress UX `[confirmed]`

One message per task, edited in place: the plan with its keyboard, then the execute session's text and tool calls. It ends at execute, saying that verify is next or that nothing is checked: verify publishes nothing, and its outcome isn't rendered. `[proposed]` A status header with the repo, the branch, the step and the tokens. Diffs are never rendered; the PR is the place for them.

### Progress stream `[confirmed]`

`CodingStreamingRegistry` (`streaming-registry.ts`) fans progress out in process. Events would be too frequent, and would put model text into workflow history. The runs write through `planStream` and `executeStream` (`progress-stream.ts`), a failed run posts its last notice through `notifyCodingStream`, and on `coding/task/start` the Telegram adapter subscribes one renderer per task and chat (`progress-subscriber.ts`).

The registry holds a task only while something is subscribed, and the task's status in the database is the backstop that releases it:

| What arrives | What the registry does |
|-|-|
| A publish with no subscriber | drops it |
| `failed`, or `execute_complete` on success | releases the task, then delivers the event |
| `execute_complete` on failure | delivers it; the `failed` right after carries the reason and ends the stream |
| Nothing: Revise or Cancel at the gate, `reconcileCodingRun` | a ten-minute sweep releases a task the database reports terminal or gone twice in a row. The second sweep is the grace the last event gets after its status write |

- The sweep is an interval in the process that holds the streams, which a cron can't promise while two processes overlap in a rolling deploy.
- A task awaiting approval keeps its stream, so execute edits the message the plan went to.
- Events aren't replayed. A listener that throws is logged, and one that hangs holds nothing. After a restart the task runs on and its message stops updating. `[residual]` When anyone but the publisher ends the task while its stream is live, what is published after the sweep's grace is dropped.

## Still to build `[proposed]`

| What | Notes |
|-|-|
| Codex backend | a second `CodingBackend`, chosen by `coding_tasks.backend`, which nothing reads yet |
| Devcontainer parsing | `image`, `features`, `postCreateCommand`, `forwardPorts`; `cogmo/devbase` when a repo has none |
| Vault socket, then a GitHub App | [Credential delivery](#credential-delivery) |
| The sandbox proxy as a sidecar | when an in-process crash first disrupts a live task ([sandbox.md → Deployment Topology](sandbox.md#deployment-topology-proposed)) |
| A self-modification surface | steering rules, base prompts and other database rows change through domain operations gated by the evolution stage, not through a coding task ([evolution.md](evolution.md)). Code and skills keep the PR gate |
| Parallel tasks on a repo | `max_concurrent_tasks` above 1, with an install lock on shared caches ([Concurrency](#concurrency-confirmed-except-where-marked)) |
| BuildKit | the proxy denies `/session`, so `buildx` doesn't work in a task. It needs inspection of the gRPC stream, for `FROM` registries, secret mounts and the build context |
| The Observer's repo-knowledge loop | [Memory Layers](#memory-layers-proposed) |
| A "still want to proceed?" message | when execute would start more than a day after approval; a reminder, not an expiry |
