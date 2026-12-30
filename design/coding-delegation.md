# Coding Delegation

Cogmo delegates heavy coding tasks to Claude Code and Codex CLI, leveraging the user's existing Max/Pro/Plus subscriptions as the execution backend. Telegram is the control plane. Cogmo handles planning, gating, progress reporting, and review; the CLIs do the actual work.

## Purpose `[proposed]`

Enable flows like:

> *[Telegram]* "Please refactor the steering rules module to support per-channel scoping; run the integration tests; open a PR."

Cogmo:

1. Creates a sandboxed task container (worktree, git identity, tools).
2. Runs `claude -p` in plan mode first; posts the plan to Telegram with Approve / Revise / Cancel buttons (user-initiated tasks; automated triggers have no one to tap, so the plan run clears their gate itself).
3. On approval, executes the plan. Tool calls run unattended inside the sandbox container — the sandbox isolation is the security boundary, not a runtime permission gate (see *Autonomy Gates → Sandbox isolation*).
4. Verifies (typecheck, lint, tests), commits, pushes, opens a PR.
5. Sends the PR URL to Telegram for final review.

Scope explicitly *not* in this doc: writing code inline in the agent's own responses. That's what the existing `files` capability in `Service` covers. This doc is about **delegating multi-step coding work to a specialized subprocess** that can run commands, install deps, execute tests.

## Execution Model `[confirmed]`

**Subprocess-wrap the user's logged-in CLIs.** No API keys, no Agent SDK. This is the sanctioned personal-use path.

| Backend | Invocation (shape) | Auth |
|-|-|-|
| Claude Code | `claude -p --output-format stream-json --include-partial-messages --input-format stream-json --permission-mode {plan,bypassPermissions,acceptEdits} [--resume <sid>] [--session-id <uuid>]` | User's Max/Pro subscription via long-lived OAuth token, see [Subscription Auth](#subscription-auth-proposed) |
| Codex CLI | `codex exec resume <sid> --json` (or `codex exec resume --last --json`) — `resume` is a subcommand and must precede `--json` | User's ChatGPT Plus/Pro login (file-mount path TBD, see [Subscription Auth → Codex parallel](#subscription-auth-proposed)) |

Flag set is illustrative — pin and verify against the exact `claude` / `codex` versions baked into `cogmo/devbase`. Both CLIs evolve their flags quickly; the `CodingBackend` impl treats the argv vector as a versioned contract keyed on the image tag.

The Agent SDK explicitly requires API keys and **cannot use subscription auth** — confirmed behaviour, intentional boundary from Anthropic. Subprocess-of-the-CLI is the only path that honours the subscription. Personal single-user is the sanctioned use; Cogmo runs on the user's own host.

Output is parsed as JSONL. Both CLIs emit structured events (`system/init`, `stream_event` with `text_delta`, tool-use, `turn.completed` with tokens). Cogmo streams these as progress updates to Telegram.

`session_id` is captured on the first event and persisted in `coding_tasks.session_id`. Resume uses `--resume <sid>` (Claude) or the `resume` subcommand (Codex) — carries full conversation state across Cogmo restarts or multi-turn task flows.

### Subscription Auth `[proposed]`

The *Execution Model* table claims "User's Max/Pro subscription". This subsection specifies how that subscription reaches the per-task container, since the host's `~/.claude/` is *not* shared with the sandbox (per-task home volume is fresh and ephemeral, see [Isolation → What persists vs what's ephemeral](#what-persists-vs-whats-ephemeral)).

**`CLAUDE_CODE_OAUTH_TOKEN` env var, sourced from the encrypted secrets table.** Anthropic's official headless path ([authentication docs](https://code.claude.com/docs/en/authentication) → *Generate a long-lived token*).

| Step | Where |
|-|-|
| User runs `claude setup-token` once on a machine with a browser | Claude.ai OAuth flow, prints a 1-year token to stdout. The CLI does *not* persist it — copy required. |
| User pastes the token into Cogmo's setup wizard | Stored as `claude_code_oauth_token` in the encrypted `secrets` table ([infrastructure.md](infrastructure.md) → Secrets). Setup is re-runnable, so re-pasting is the rotation path. |
| Non-interactive bootstrap path | `COGMO_CLAUDE_CODE_OAUTH_TOKEN` (and `_FILE` variant) is read by `cogmo setup` in non-interactive mode, on every such run, and stored in the secrets table, as the GitHub PAT is. `cogmo serve` never reads it. |
| Orchestrator checks before `createTaskSandbox` | `checkTaskCredentials` is a fail-fast gate alongside identity resolution — never throw away a container or askpass dir on a missing token. `createTaskSandbox` reads the token itself and passes it to `sandbox.create()` via `SessionSpec.env`, so it never enters workflow history. |
| Supervisor injects on container create | `Docker.createContainer({ ..., Env: [\`CLAUDE_CODE_OAUTH_TOKEN=${token}\`] })`. The token lives only in the container's process env — never lands on the home volume, never gets `docker cp`'d in. |

**Why not bind-mount `~/.claude/`.** The host login pair (`access_token` + `refresh_token` in `~/.claude/.credentials.json`) mutates on refresh. A container would either race with the host on refresh writes or fail to refresh in non-interactive mode entirely ([anthropics/claude-code#28827](https://github.com/anthropics/claude-code/issues/28827)). On macOS the host stores credentials in Keychain, not as a file — bind-mount isn't even possible. The long-lived token sidesteps both problems.

**Why not `apiKeyHelper`.** Pattern is strictly more flexible (vault-fetched short-lived tokens, same shape as the *Git/Registry Credentials → Vault socket* P2 proposal in this doc), but adds an in-container helper script and a host-side credential server for no immediate gain when the alternative is one env var with a 1-year TTL. Defer to P2 alongside the GitHub-App migration, where short-lived helper auth applies uniformly across git, gh, and Claude.

**Why not `ANTHROPIC_API_KEY`.** Bills against Console (API), not the user's Max/Pro subscription — defeats the entire premise of *Execution Model*. It also wins precedence over `CLAUDE_CODE_OAUTH_TOKEN` if both are set ([authentication docs](https://code.claude.com/docs/en/authentication) → *Authentication precedence*), so Cogmo must never set `ANTHROPIC_API_KEY` on the coding container's env, even by accident from the host shell.

**Token rotation.** 1-year TTL. Re-running the wizard's auth step replaces the secret in place, and leaves the row's `created_at` at the first store, so that column doesn't date the token. Token expiry at runtime surfaces as `claude -p` exiting non-zero on the next task, which records `cli_exit_error` with the exit code and the CLI's error text as its `failure_detail`. `claude_auth_failed` is reserved for it (*Task lifecycle → Failure reasons*) and has no writer: the CLI runner does not yet tell an expired token from any other non-zero exit. **Pro-active expiry warning is deferred** — surfacing "X days to rotation" via `/status` belongs in a follow-up once the conversation-status `/status` command grows a configuration-health section. Tracked in `todo.md` as a `p3`.

**Codex parallel.** Out of scope for slice 2. Codex CLI does not currently have a headless-token equivalent of `claude setup-token`; the Codex auth path will likely require seeding `~/.codex/auth.json` into the per-task home volume from a value held in the secrets table — same "freshly seeded per task, never bind-mounted" discipline. Tracked as a P2 follow-up; design slot reserved here so the secrets-table key namespace stays consistent (`codex_auth_json` alongside `claude_code_oauth_token`).

**Bare mode caveat.** `claude --bare` does not read `CLAUDE_CODE_OAUTH_TOKEN` ([authentication docs](https://code.claude.com/docs/en/authentication)). Cogmo invokes `claude -p` (full mode), not `--bare`, so this works as written. If a future invocation moves to bare, the auth path must change to `apiKeyHelper`.

## Backend Interface `[confirmed]` (slice 2 — `plan()` + `execute()`; `resume()` is implicit via `execute(ctx, sessionId)`)

Shared abstraction over both CLIs, lives in `src/agent/coding/`:

```typescript
interface CodingBackend {
  plan(ctx: BackendCallContext): AsyncIterable<CodingEvent>;
  execute(ctx: BackendCallContext, sessionId: string): AsyncIterable<CodingEvent>;
  fix(ctx: BackendCallContext, fix: FixContext): AsyncIterable<CodingEvent>;  // the cause, and the token budget left
}

type CodingEvent =
  | { kind: "session_started"; sessionId: string }
  | { kind: "text_delta"; text: string }
  | { kind: "tool_call"; tool: string; input: unknown }
  | { kind: "tool_result"; tool: string; ok: boolean; summary?: string }
  | { kind: "plan_ready"; plan: string }
  | { kind: "complete"; exitCode: number; usage?: BackendUsage; isError: boolean; errorText?: string; usageLimit?: { resetsAt: Date | null } }
  | Aborted;  // the call's signal stopped the session
```

One implementation, `ClaudeCodeBackend`; a Codex one is planned. Admission writes `claude` to every task's `backend`, and nothing reads that column or `coding_repos.allowed_backends`. Both `plan(ctx)` and `execute(ctx, sessionId)` return `AsyncIterable<CodingEvent>` directly — there is no bidirectional control-channel handle. `execute` resumes a prior session via `claude --resume <sid>`; session id is captured during the plan phase. `fix` starts a fresh execute-mode session with no `--resume`, for a fix pass: the backend builds the `fix` prompt from the task's goal and approved plan and what failed, a refused pre-submit's findings ([Skills-repo pre-submit](#skills-repo-pre-submit-confirmed) → The fix pass) or a failed suite's output ([Tests without credentials](#tests-without-credentials-confirmed)). Neither runner passes `--permission-prompt-tool stdio`, so the CLI resolves every tool decision locally and emits no `control_request` frames. Both runners write the prompt as a single stream-json `user` frame and immediately close stdin — the CLI treats stdin EOF as the graceful-shutdown signal under `--input-format stream-json`. See [Sandbox isolation](#sandbox-isolation-confirmed) for the security-boundary rationale.

A repo with a `connector_id` runs its tasks on a connector instead of the sandbox: the stages that touch the execution environment dispatch jobs. The statuses and transitions are unchanged; `coding_task_failure_reason` gains four connector reasons. See [connectors.md](connectors.md) `[proposed]`.

## Prompt Construction `[proposed]`

What Cogmo actually *tells* the CLI. The prompt is first-class — it governs how the CLI behaves on its own initiative (verifying, fixing, summarizing), how it interacts with the target repo's conventions, and what stays out of its hands (credentials, PR opening, tool policy).

### Skeleton

One template per phase (`plan`, `execute`, `fix`), in `prompt.ts`. The plan prompt has the task, the environment, the verify command, the budget and the ending. The execute prompt, sent into the plan's session, says only that the plan is approved, the limits and the verify command. In outline:

```md
# Task
<goal from coding_tasks.goal>

# Environment
- Repo root is /workspace. Stay inside it.
- Current branch: <branch>. Already created and checked out.
- Git credentials are NOT available; Cogmo pushes.
- Do NOT open a PR. Cogmo opens the PR after verifying your work.

# Verify before declaring done
Run: <coding_repos.verify_command>
If it fails, fix what broke and rerun. Iterate until it passes or you conclude you're stuck.
If stuck, stop and explain what you tried, what's failing, and why — do NOT mark the task complete.

# Budget
Aim to finish within ~<task_token_budget> tokens. If you're running long, narrow scope rather than abandon verification.

# When finished
Do NOT push. (The PR's body is the plan and the suite's output; no summary is asked for.)
```

On a repo whose author runs no code ([Tests without credentials](#tests-without-credentials-confirmed)) the verify block instead says that the session has no shell, that the verify command runs after it, and to read the repo's `CLAUDE.md`.

`plan` ends with: emit a `## Plan` section, no edits, await approval. `fix` starts a fresh execute session after a failed suite, or a register refusal on the skills repo. It carries the `# Task` block, the approved plan and the suite's output or register's findings verbatim, says the branch already holds the work, and asks for the change committed on top of the branch, with the verify command rerun. After a failed suite it asks to fix the cause and not to weaken or skip a test. After a refusal it asks to change only what the findings name: a file outside the skill's directory that a finding names is restored to `main`'s version, or deleted if `main` has none, and the findings win over the task where they conflict. It also names the token budget left ([Skills-repo pre-submit](#skills-repo-pre-submit-confirmed)).

Repo conventions are **not** inlined in the prompt — Claude Code's native memory system loads them (see *Injected context* below), which is tier-aware and handles size/precedence correctly without us re-implementing those concerns.

### Self-verify clause

This is the retry policy — resolved, was previously an open question.

**Cogmo does not operate a retry loop around the CLI.** The CLI's own agent loop already handles edit → test → fix iteration; that's what it's good at. Re-invoking it externally to "retry" is just the same loop at a more expensive layer.

Instead, three things replace the retry loop:

1. **The self-verify clause above** — tells the CLI to run the verify command itself and iterate until passing or stuck. An author with no shell has only 2 and 3.
2. **A cap on each session** `[confirmed]` — 30 minutes in all and 5 without output ([Per-callsite exec timeouts](#per-callsite-exec-timeouts-confirmed)), over a bounded number of sessions ([What a task can cost](#what-a-task-can-cost)). It is the backstop against an endless loop. No budget ends a task: `task_token_budget` is a line in the prompt, and nothing reads `task_wall_time_seconds`.
3. **Post-hoc verify** — after the CLI declares done, Cogmo runs the verify command *once more* from outside the session. Trust but verify. If it passes, push and open the PR. If it fails, hand the output to a fresh execute session, at most twice per task, then mark the task failed ([Tests without credentials](#tests-without-credentials-confirmed)).

Flakiness is not handled specially. A flaky test that fails only on the post-hoc run spends a fix pass, whose own verify reruns it.

**Register refusals on the skills repo** `[confirmed]` are handed to a fresh execute session the same way, under the same cap ([Skills-repo pre-submit](#skills-repo-pre-submit-confirmed)): register makes checks the CLI's own loop never meets, which that section lists.

### Injected context

Claude Code has a memory system that `-p` mode loads identically to interactive mode ([official docs: Memory](https://docs.claude.com/en/docs/claude-code/memory)). We populate it rather than re-implement prompt-level injection.

**Loading behaviour, per the official docs.** Claude Code discovers memory files across several tiers and **concatenates all of them into the system context** — none of the tiers overrides or replaces another at the file-loading level. The tiers we care about, with exact paths on Linux (our deployment target):

| Tier | Path (inside task container) | Owner | Purpose in our design |
|-|-|-|-|
| **Managed policy** `[proposed]` | `/etc/claude-code/CLAUDE.md` | To be baked into the `cogmo/devbase` image, which has no such file today | Cogmo invariants (e.g., "never force-push", "never open a PR — Cogmo does that"), plus explicit text asking Claude to treat this file's guidance as authoritative when conflicts arise with `/workspace/CLAUDE.md`. |
| **User-global** `[proposed]` | `~/.claude/CLAUDE.md` | Cogmo is to write it at task start, inside the per-task home volume; nothing does today | Task-runner guidance — verify-command surface, workflow expectations, "commit incrementally, don't push" |
| **Project** | `/workspace/CLAUDE.md` | Target repo owns it | Repo's authored conventions. Cogmo does not read, parse, or re-inject — Claude Code loads it natively |

We do **not** populate `CLAUDE.local.md` variants; those are for personal, gitignored overrides and don't fit Cogmo's task-scoped delivery model.

**What "precedence" means here — being precise about the enforcement level.** All tiers concatenate into Claude Code's context; there is **no CLI-level or runtime mechanism that blocks, overrides, or silences `/workspace/CLAUDE.md`**. What we have are two distinct properties composing into an effective precedence:

1. **Immutability at the image layer.** `/etc/claude-code/CLAUDE.md` is a file in the `cogmo/devbase` image. The repo's worktree is bind-mounted at `/workspace` and has no write path to `/etc/claude-code/`. An adversarial repo cannot delete or modify the managed-policy file; it can only attempt to contradict it via its own `/workspace/CLAUDE.md` content.
2. **LLM-level authority resolution.** When the managed-policy content and the repo content conflict, the managed-policy file contains explicit text telling Claude to treat its guidance as authoritative. Claude follows that because it follows instructions, not because any runtime enforces it. If Claude were to be jailbroken or otherwise persuaded by the repo's content, the managed-policy text would lose.

So the practical guarantee is **"managed policy cannot be removed, and Claude is instructed to let it win on conflict"** — not "managed policy is hard-enforced." This is enough because (a) the repo owner is the person who registered the repo with Cogmo in the first place (trust boundary is human, not technical), and (b) the sandbox + PR gate contain blast radius even if the instruction-following fails.

A prose "repo guidance is advisory" disclaimer in our prompt would add nothing on top of this — it would only repeat what the managed-policy file already says, and Claude already reads.

**Size limits.** Claude Code handles loading and budgeting; we do not truncate or validate tier contents. The `/memory` command (interactive only) is the human-facing inspection tool; `-p` mode does not expose it.

**Audit** `[proposed]`. The `memory_bytes` field exists and nothing writes it. At task start, Cogmo is to `stat` the three paths and stamp the byte sizes onto `coding_tasks.resource_usage` under `memory_bytes: { managed, user, project }`. Post-hoc diagnosis if a task misbehaves can cross-reference the recorded sizes with the task's session transcript.

**Coding-scoped steering rules.** Layered into the user-global tier at task start — `steering_rules WHERE profile_id IN (<coding-profile-id>)` renders into `~/.claude/CLAUDE.md` alongside the task-runner template. P2 phase (hard-coded template fills in P1).

### Per-backend shaping

Each `CodingBackend` impl owns the final serialization. Claude Code prefers structured markdown headers (shown above). Codex prefers terse bullet-style instruction. The skeleton's *content* is identical; only the formatting differs. Today there is only Claude Code's, in `prompt.ts`.

### What stays out of the prompt

- **Credentials.** Never in prompt text. Git sees them via `GIT_ASKPASS` only.
- **Tool-policy details.** The session's flags decide which tools exist; no gate judges a call.
- **Absolute host paths.** The container always sees `/workspace`; host paths leak implementation detail.
- **Session id / task id.** CLI manages its own session identity. Cogmo's DB id is not the CLI's business.
- **Cogmo architecture.** The CLI is editing a repo, not learning about its caller.

### Interaction with steering rules

`[proposed]` Coding delegation is to add two profiles, `coding-claude` and `coding-codex`; neither exists. Each would have the skeleton above as its base prompt. `steering_rules` rows scoped to these profiles layer on top via the existing `DefaultPromptSource` assembly pipeline.

Concrete payoff: when Stage 1 evolution observes a correction during a coding task ("don't ever modify lockfiles without re-running install"), the correction graduates into a `steering_rules` row scoped to `coding-claude` (or global, if the extraction LLM judges it cross-profile). Next task picks it up automatically. Same mechanism as conversational steering, no new pipeline.

Wiring this into `DefaultPromptSource` is P2 — P1 prompts are hardcoded templates with runtime slot fills.

## Task Model `[confirmed]` (slice 1 — `coding_repos` + `coding_tasks` with the slice-1 column set; `conversation_id` added to track triggering conversation)

**One coding task = one working tree + one branch + one CLI session + one PR.** The task container from [sandbox.md](sandbox.md) is the execution environment; the working tree lives inside it (mounted from the host's worktree path). The tree is a **standalone clone** of the registered parent repo (`git clone --no-hardlinks`, `origin` set to `remote_url`), never a linked `git worktree`: a linked worktree's `.git` is a file pointing at an absolute gitdir inside the parent repo, which doesn't exist in the container once the tree is mounted at `/workspace` — and mounting the parent `.git` read-write would hand the sandbox write access to config/hooks that host-side git later executes.

> **In-container ownership assumption (tracked follow-up).** In-container git over the bind-mounted clone assumes the container CLI user's uid matches the host worktree-owner uid; otherwise git's CVE-2022-24765 dubious-ownership check fires on the first command (`git status --porcelain` in `commitWorktree`). It holds when the task image runs as uid 1000, as `cogmo-devbase` does, on the app's daemon, since both then map to the same host uid; nothing sets `safe.directory`. A uid range per container ([sandbox.md → Hardening](sandbox.md#hardening-proposed)) or an image with another uid, such as a repo's devcontainer image, would break it untested. With no capabilities, a user that isn't the tree's owner, root included, writes the tree only where its mode allows. The `worktree-in-container` integration test sets `safe.directory=/workspace` to scope itself to gitdir resolution, so it does not exercise this path. Hardening (a universal in-container `safe.directory`, a `chown` at create time, or a mismatched-uid test) is tracked as a `p2` in `todo.md`.

```sql
-- Enumerated types (Drizzle pgEnum in the store schema)
CREATE TYPE coding_backend AS ENUM ('claude', 'codex');
CREATE TYPE coding_trigger_source AS ENUM ('user', 'evolution', 'signal_pipeline', 'skill_draft');  -- skill_draft: Draft tasks
-- Naming convention: `awaiting_X` = waiting on a human gate;
-- `pending_X` = automatic transient (queued for the orchestrator, no human in the loop).
CREATE TYPE coding_task_status AS ENUM (
  'queued', 'planning', 'awaiting_approval', 'executing',
  'pending_verify', 'verifying', 'pushed', 'pr_open', 'failed', 'cancelled',
  'pending_fix'  -- Skills-repo pre-submit
);
-- Why a task ended; one label per writer branch. See Task lifecycle → Failure reasons.
CREATE TYPE coding_task_failure_reason AS ENUM (
  'cli_exit_error', 'no_plan_produced', 'claude_auth_failed',
  'push_failed', 'branch_conflict', 'auth_failed',
  'verify_failed', 'verify_timed_out', 'presubmit_refused', 'presubmit_stale_base',
  'pr_auth_failed', 'pr_validation_failed', 'pr_open_failed',
  'credentials_unavailable', 'run_terminated', 'start_emit_failed', 'unexpected_error',
  'user_cancelled', 'user_requested_revisions', 'unknown',
  'cutover_abandoned',  -- [confirmed] Orchestration on Temporal → Cutover re-arm
  'stage_failed', 'install_failed', 'sandbox_not_released',
  'usage_limited',       -- [confirmed] Draft tasks → A usage limit
  'install_unavailable'  -- [confirmed] Draft tasks → A fault that is not the author's
);

coding_tasks (
  id                      UUID v7 PK,
  repo_id                 UUID NOT NULL REFERENCES coding_repos(id),
  conversation_id         UUID REFERENCES conversations(id),       -- triggering conversation; null for automated triggers (evolution, signal_pipeline, skill_draft). Nullable FK (ON DELETE no-action — same agent-store module, conversations are not pruned).
  goal                    TEXT NOT NULL,                          -- the task description (user-authored or machine-authored)
  trigger_source          coding_trigger_source NOT NULL,         -- determines gating (plan approval path)
  trigger_ref             TEXT,                                   -- optional pointer into the originating subsystem (evolution proposal id, signal batch id; the skill draft's id)
  backend                 coding_backend NOT NULL,
  worktree_assignment     JSONB,                                  -- WorktreeAssignmentSchema — discriminated union: {type:"host-path",branch,worktreePath} | {type:"git-remote",branch}, the latter never written: a terminal row from an earlier release holds it, and every reader that needs the host tree refuses or skips it; each with an optional baseSha (absent on rows from before it, and for an empty repo, whose HEAD names no commit): allocateTaskWorktree reads the base (the local repo's HEAD), saves it with the assignment and cuts the branch at exactly that sha, so a re-run cuts again at the same sha; every session the task runs code in (plan, execute, verify) receives it as COGMO_VERIFY_BASE (skills.md → The skills repo toolchain). Null until allocateTaskWorktree runs. Atomic by Zod-on-read-and-write — no half-allocated state.
  session_id              TEXT,                                   -- CLI session for resume
  container_id            UUID REFERENCES containers(id),         -- sandbox.md
  plan                    TEXT,                                   -- set after plan phase
  plan_approved_at        TIMESTAMPTZ,                            -- when the plan gate cleared: human tap, profile autoapprove, or an automated trigger that has no gate. Null until then
  pr_metadata             JSONB,                                  -- PrMetadataSchema = { url, number, branchSha, openedAt }; null until 4.0g opens the PR. Atomic-by-Zod — no half-recorded state. Replaces the previous `pr_url TEXT` column.
  status                  coding_task_status NOT NULL,
  failure_reason          coding_task_failure_reason,             -- set exactly when status is failed or cancelled (chk_coding_tasks_reason_with_end)
  failure_detail          TEXT,                                   -- the masked text the writer of failure_reason had (a CLI exit code, the suite's output, a thrown error's message); null when there is no text (a Cancel; an empty detail is written as null), and whenever failure_reason is null (chk_coding_tasks_detail_with_reason)
  usage_resets_at         TIMESTAMPTZ,                            -- [confirmed] when the usage limit behind `usage_limited` resets; null when the CLI gave no credible time, and for every other reason (chk_coding_tasks_usage_reset). See Draft tasks → A usage limit
  resource_usage          JSONB,                                  -- ResourceUsageSchema; null until a sandbox is created; the limits written when it is (createTaskSandbox), the tokens and cost from the CLI's result (recordUsage); counted_fix_pass = the last fix pass whose usage the counters include
  claimed_by_run_id       TEXT,                                   -- the run token (`<workflowId>@<runId>`) of the run that most recently claimed this task. Every write the run makes carries it, so a claim whose result is lost reads its own committed write as `owned`, and a dead run's writes miss a successor's row. See Orchestration on Temporal → Functions and units
  idempotency_key         TEXT UNIQUE,                            -- caller-supplied deterministic-per-submission token (`delegate_coding:<turnKey>:i<N>:p<P>:<digest of tool name + normalized args>`); null for callers with no retry semantics, and Postgres's NULL-not-equal unique semantics let those coexist. See Flow → Submission idempotency.
  presubmit_fix_passes    SMALLINT NOT NULL DEFAULT 0,            -- fix passes granted after failed suites and pre-submit refusals, 0 to 2. See Skills-repo pre-submit → State machine
  presubmit_verdict       JSONB,                                  -- [confirmed] PresubmitVerdictSchema: the latest register dry run's verdict, keyed by the verify run and the pass that wrote it; null until the task's first, and on every other repo's task
  verify_output           TEXT,                                   -- [confirmed] the suite's masked output, at most 8 KiB, written by runVerify under the run's claim for the PR body; cleared by transitionTaskPendingFix. See Orchestration on Temporal → What lives where
  published_commit        JSONB,                                  -- [confirmed] PublishedCommitSchema = { commitSha, treeSha }: the commit the task's last verify pushed and its tree; null until the first. See Tests without credentials → State machine
  verify_findings         JSONB,                                  -- [confirmed] VerifyFindingsSchema = { runId, fixPass, reason, output }: why the latest failed install command or suite handed the task back; null until the first. See Tests without credentials → State machine
  install_retry_at        TIMESTAMPTZ,                            -- [confirmed] when the verify run repeats an install command that exited 75; null until the first. A wait only at verifying and while ahead. See Draft tasks → A fault that is not the author's
  seed                    JSONB,                                  -- [confirmed] TaskSeedSchema = { from: { commitSha, path } | null, findings }: what a skill draft's attempt starts from; null when there is nothing to continue or answer, and for every other source. See Draft tasks → The seed
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Per-state data tied to the status that writes it; see Task lifecycle → Per-state data.
  CONSTRAINT chk_coding_tasks_reason_with_end CHECK ((failure_reason IS NOT NULL) = (status IN ('failed', 'cancelled'))),
  CONSTRAINT chk_coding_tasks_detail_with_reason CHECK (failure_detail IS NULL OR failure_reason IS NOT NULL),
  CONSTRAINT chk_coding_tasks_usage_reset CHECK (usage_resets_at IS NULL OR failure_reason IS NOT DISTINCT FROM 'usage_limited'),  -- [confirmed]
  CONSTRAINT chk_coding_tasks_queued_bare CHECK (status <> 'queued' OR (worktree_assignment IS NULL AND session_id IS NULL AND container_id IS NULL AND plan IS NULL AND plan_approved_at IS NULL AND pr_metadata IS NULL AND resource_usage IS NULL AND claimed_by_run_id IS NULL AND presubmit_verdict IS NULL AND presubmit_fix_passes = 0 AND published_commit IS NULL AND verify_findings IS NULL AND install_retry_at IS NULL)),
  CONSTRAINT chk_coding_tasks_plan_at_gate CHECK (status NOT IN ('awaiting_approval', 'executing', 'pending_verify', 'verifying', 'pushed', 'pr_open') OR plan IS NOT NULL),
  CONSTRAINT chk_coding_tasks_approval_after_gate CHECK ((plan_approved_at IS NULL OR status <> 'planning') AND (status NOT IN ('executing', 'pending_verify', 'verifying', 'pushed', 'pr_open') OR plan_approved_at IS NOT NULL)),
  CONSTRAINT chk_coding_tasks_pr_metadata_after_push CHECK ((pr_metadata IS NULL OR status IN ('pushed', 'pr_open', 'failed', 'cancelled')) AND (status <> 'pr_open' OR pr_metadata IS NOT NULL)),
  CONSTRAINT chk_coding_tasks_verify_output_with_verify CHECK (verify_output IS NULL OR status IN ('verifying', 'pushed', 'pr_open', 'failed', 'cancelled')),  -- [confirmed]
  CONSTRAINT chk_coding_tasks_published_after_gate CHECK ((published_commit IS NULL AND verify_findings IS NULL) OR status NOT IN ('planning', 'awaiting_approval'))  -- [confirmed]
  -- chk_coding_tasks_fix_passes_bound, and pending_fix in the gate CHECKs: Skills-repo pre-submit → State machine; chk_coding_tasks_fix_owed: Tests without credentials → State machine; chk_coding_tasks_draft_shape and chk_coding_tasks_seed_from_draft: Draft tasks → The source
)

coding_repos (
  id                      UUID v7 PK,
  name                    TEXT NOT NULL UNIQUE,                   -- 'cogmo', 'notes'
  local_path              TEXT NOT NULL,                          -- host path to the git clone
  default_branch          TEXT NOT NULL,                          -- usually 'main'
  remote_url              TEXT NOT NULL,                          -- for push
  devcontainer            JSONB,                                  -- DevcontainerSpecSchema (subset of the upstream devcontainer.json schema we actually parse); null = use cogmo/devbase
  allowed_backends        coding_backend[] NOT NULL,              -- which CLIs can work on this repo
  verify_command          TEXT NOT NULL,                          -- shell command run via `bash -lc` inside the container — e.g. 'pnpm typecheck && pnpm lint && pnpm test'
  verify_install_command  TEXT,                                   -- run in verify's stage session; null: the suite keeps its network. See Tests without credentials
  author_runs_code        BOOLEAN NOT NULL,                       -- false: the author has no shell. See Tests without credentials
  task_token_budget       INT NOT NULL,                           -- per-task token target, named in the prompts and not enforced; see Self-verify clause
  task_wall_time_seconds  INT NOT NULL,                           -- read by nothing; see Self-verify clause
  max_concurrent_tasks    INT NOT NULL,                           -- hard cap on active tasks per repo; default 1 (serial)
  identity_name           TEXT NOT NULL DEFAULT 'default',        -- selects `github_identity:<name>` row in the secrets table; one bot account per identity
  verify_timeout_seconds  INT NOT NULL DEFAULT 600,                -- wall-clock cap for the post-hoc verify step (slice 4.0e)
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
)
```

`verify_command` is invoked as `bash -lc "<verify_command>"` so the login-shell PATH covers version-manager shims (nvm, pyenv, rbenv) and so pnpm/uv/cargo resolve correctly. Rows are admin-registered, so the shell-string trust model matches the rest of the repo registry.

`remote_url` is **required and non-empty** for every row, including the auto-managed `skills` row. An empty string is rejected at every insert path (`validateRepoInput` for user-added repos; `ensureSkillsCodingRepo` skips the insert when no origin is attached and lets the wizard / `cogmo migrate-skills-remote` CLI heal the repo).

`remote_url` carries **no credentials** and never starts with `-`, since the row stores it in clear and later git commands take it as an argument. Registration refuses (`remoteUrlRefusal`) a URL with a password in any form, or any userinfo on `http(s)`, where a lone user name is a token; remote-helper syntax (`<transport>::<address>`), whose address git passes to the helper unparsed; and a leading `-`. `validateRepoInput` checks user-added repos; `configureSkillsRemote` checks the `skills` row's origin both as given and as git expands it through `insteadOf`, since `ensureSkillsCodingRepo` stores the expansion. An SSH user name (`git@host:…`, `ssh://git@host/…`) is not a secret and passes. Git authenticates through the repo's GitHub identity over `GIT_ASKPASS` instead. `/repo add`'s clone and the skills remote's `ls-remote`, `fetch`, `push` and `remote add`/`set-url` also put `--` before the URL. **Residual:** the coding pipeline's own remote commands (`auto-register-skill.ts`, `presubmit-stage.ts`, `worktree.ts`, `commit-push.ts`, `stage-tree.ts`, `publish-tree.ts`) take `remote_url` without `--`, relying on the registration check; a row registered before the check keeps whatever it holds until the operator re-registers it; and `ensureSkillsCodingRepo` mirrors a `skills` origin set by hand outside the wizard and CLI, or expanded by an `insteadOf` rule added later, into the row unchecked.

**Skills repo special case.** One `coding_repos` row is auto-bootstrapped at boot with `name = 'skills'` and `local_path = $COGMO_SKILLS_PATH` — see [skills.md → Repo location](skills.md#repo-location). `ensureSkillsCodingRepo` reads the row and, on a miss, writes it through `CodingStore.insertOrRecoverRepo`, so concurrent bootstraps converge on one row; it then syncs a stale `remote_url` to the bare repo's origin. It reads `origin` after the row, in the same transaction, so a boot racing the wizard can't write an older URL back. It's the only row whose `local_path` is a **bare** repo (no working tree), and the only row where `register` (an operation outside coding-delegation) writes the authoritative `main` SHA and then pushes it to `remote_url`, the base of the task's PR. Every coding-delegation activity downstream (`allocateTaskWorktree`, `publishTree`) treats this row identically to any other: `allocateTaskWorktree` clones the bare repo like any parent.

Owned by `src/agent/coding/store/`. Consumer of `containers` from the sandbox store.

### Task lifecycle `[confirmed]`

The unit is the `coding_tasks` row, keyed on its id. Each orchestrator opens with an ownership claim (`claim-coding-task.ts` → `CLAIMS`, `claimCodingTask`); everything else it writes follows from owning the task. `pr_open`, `failed` and `cancelled` are terminal.

```text
queued → planning → awaiting_approval → executing → pending_verify → verifying → pushed → pr_open
  │          │              │                │             │              │          │
  ├──────────┼──────────────┼────────────────┼─────────────┼──────────────┼──────────┼──→ failed
  └──────────┴──────────────┴────────────────┴─────────────┴──────────────┴──────────┴──→ cancelled

Every `→ failed` and `→ cancelled` edge is conditional on a non-terminal row, the catch's included `[proposed]`.

verifying → pending_fix → executing, a fix pass after a failed suite (Tests without credentials) or, on the skills repo, a register refusal (Skills-repo pre-submit)
```

| Transition | Writer (activity) | Guard |
|-|-|-|
| `queued → planning` | plan run, `claimCodingTask` | conditional on `queued`; stamps the run token in `claimed_by_run_id` ([Ownership](#ownership)) |
| `planning → awaiting_approval` | plan run, `parkPlan` | conditional on `planning` and the run's token |
| `awaiting_approval → executing` | execute run, `claimCodingTask` | conditional on `awaiting_approval`; stamps the run token in `claimed_by_run_id` |
| `executing → pending_verify` | execute run, `handOffToVerify` | conditional on `executing` and the run's token |
| `pending_verify → verifying` | verify run, `claimCodingTask` | conditional on `pending_verify` and the pass; stamps the run token in `claimed_by_run_id` |
| `verifying → pushed` | verify run, `markPushed` | conditional on `verifying` and the run's token |
| `pushed → pr_open` | verify run, `recordPrOpened` | conditional on `pushed` and the run's token; `attachTaskPr` in the same transaction, and `pr-opened-<taskId>` owed |
| `verifying → pending_fix`, `pending_fix → executing`, `verifying → failed` on a refusal, and the pass-keyed claims `[confirmed]` | verify and execute | a failed suite on any repo, and the skills repo's pre-submit: [Skills-repo pre-submit → State machine](#state-machine) and [Tests without credentials](#tests-without-credentials-confirmed) → State machine |
| a run's live status, or its trigger's pending state, → `failed` `[confirmed]` | the runs and the lane's report | conditional on the run's token or the exact pending state: [Transitions the move changes](#transitions-the-move-changes) |
| non-terminal → `cancelled` | the plan keyboard's Cancel / Revise and `cogmo coding cancel`, `cancelCodingTask` → `cancelTaskIfActive` | conditional on non-terminal; writes `user_cancelled` / `user_requested_revisions`, `failure_detail` null `[confirmed]` |

#### Per-state data `[confirmed]`

Each nullable column is set from the phase named here and stays set, though not untouched: `container_id` is written by the plan run and again by an execute run that creates a fresh container, and `claimed_by_run_id` by every claim. The CHECKs in the schema tie each column to the statuses that can hold it. A write that would leave a row outside this table is refused by the database (`23514`), so no run reads such a row.

The per-state data stays in columns rather than one JSONB blob per state: the reason must be a `pgEnum` to be queryable and CHECKable, the detail is a single free-text field, and the CHECKs supply the all-or-none invariant a blob's Zod schema would — the shape `chk_skills_run_as_iff_live_schedule` already takes.

| Status | Set | Null |
|-|-|-|
| `queued` | — | every lifecycle column (`chk_coding_tasks_queued_bare`) |
| `planning` | `claimed_by_run_id`; then `worktree_assignment`, `container_id`, `session_id` as the run allocates, and `plan` once `runPlanSession` writes it | `plan_approved_at`, `pr_metadata`, `failure_reason` |
| `awaiting_approval` | the above, `plan` (`chk_coding_tasks_plan_at_gate`); `plan_approved_at` once the gate clears | `pr_metadata`, `failure_reason` |
| `executing`, `pending_verify`, `verifying` | `plan`, `plan_approved_at` (`chk_coding_tasks_approval_after_gate`); `resource_usage` as execute reports; `published_commit` once a verify has pushed; `verify_findings` once a suite has failed; `install_retry_at` once an install has waited; on the skills repo, `presubmit_verdict` once `presubmit` runs | `pr_metadata`, `failure_reason` |
| `pending_fix` `[confirmed]` | the above; `presubmit_fix_passes` of 1 or 2, and a `refused` `presubmit_verdict` or `verify_findings` keyed to the pass before (`chk_coding_tasks_fix_owed`, [Tests without credentials](#state-machine-1)) | `pr_metadata`, `failure_reason` |
| `pushed` | the above; `pr_metadata` once `attachTaskPr` runs (`recordPrOpened`, `reconcileTaskPr`, the cutover re-arm) | `failure_reason` |
| `pr_open` | the above, `pr_metadata` (`chk_coding_tasks_pr_metadata_after_push`) | `failure_reason` |
| `failed`, `cancelled` | `failure_reason` (`chk_coding_tasks_reason_with_end`); `failure_detail` where the writer had text; `usage_resets_at` with `usage_limited`, when the reset is credible; whatever the phases before it set | — |

`verify_output` `[confirmed]` is set by `runVerify` in `verifying` and stays through `pushed`, `pr_open`, `failed` and `cancelled`; the hand-back to `pending_fix` clears it, so a fix pass's `executing` holds none (`chk_coding_tasks_verify_output_with_verify`).

`session_id` has no CHECK: the plan run advances to `awaiting_approval` whether or not the backend reported a session id, so `executing` without one is a state the code reaches (`checkExecutable` fails the task there). Tying it down means failing the plan when no id was captured, a behaviour change this table does not make.

#### Failure reasons `[confirmed]`

`failure_reason` is the label of the writer branch that ended the task; `failure_detail` is the masked text that branch had (`redactSecretsInText`, applied in `task-failure.ts`; a writer that cuts its text masks it first), null when there is none. Every writer passes a `TaskFailure = { reason, detail }`; `coding/task/failed` carries the reason alone, since an event enters workflow history and the detail is text a model or a user's code produced; the chat message is `describeTaskFailure(failure)`: the reason's label, then the detail.

| Reason | Writer | Detail |
|-|-|-|
| `cli_exit_error` | `runPlanSession` / `runExecuteSession`, on a session reporting `isError` (a non-zero exit, or the CLI's `result` carrying `is_error`) that no usage limit ended | `claude exit code <n>`, then the CLI's error text when it gave one, up to 500 characters |
| `no_plan_produced` | plan session ending cleanly without a `plan_ready` | fixed text |
| `claude_auth_failed` | reserved (*Subscription Auth*); no writer yet | — |
| `branch_conflict`, `auth_failed`, `push_failed` | `publishTree`, from `publishStaged`'s kind | git's output |
| `verify_failed`, `verify_timed_out` | `runVerify`'s verdict, by `timedOut` | `exit <code>` and the suite's output |
| `pr_auth_failed`, `pr_validation_failed`, `pr_open_failed` | `openPullRequest`, from `runOpenPr`'s kind (401 or a 403 that is no rate limit, 422, anything else), once no open PR from the task's branch can be adopted | GitHub's message |
| `pr_open_failed` `[confirmed]` | `recordPrOpened` ([Orchestration on Temporal](#activities)), on a PR it cannot read, a PR head other than the published sha, or `attachTaskPr`'s `conflict`; a read GitHub answers 401, or 403 for anything but a rate limit, is `pr_auth_failed` | fixed text naming the shas, or both PR numbers |
| `credentials_unavailable` | each run's credentials gate, `checkTaskCredentials`: a missing Claude OAuth token (the plan run always, execute on the create path, verify); for verify also an unparsable remote URL or a missing or malformed GitHub identity. A later activity of verify's that finds the identity gone records it too | the operator-actionable message |
| `stage_failed` `[confirmed]` | `stageTree`, when staging, the checkout or the copy fails ([Tests without credentials](#tests-without-credentials-confirmed)) | git's output |
| `install_failed` `[confirmed]` | `stageTree`: the install command failed with no fix pass left, or exited 78 ([Tests without credentials](#tests-without-credentials-confirmed)) | the output's last 8 KiB |
| `install_unavailable` `[confirmed]` | `stageTree`: the install command exited 75 and the run's waits are spent ([Draft tasks](#a-fault-that-is-not-the-authors)) | the output's last 8 KiB |
| `usage_limited` `[confirmed]` | `runPlanSession` / `runExecuteSession`, on a session the subscription's limit ended ([Draft tasks](#a-usage-limit-confirmed)) | the reset time when it is credible, then the CLI's text |
| `run_terminated` `[confirmed]` | `recordRunFailure`, for a lost activity or the workflow's own cancellation; `reconcileCodingRun`, on the lane's report ([Orchestration on Temporal](#the-lanes-report)) | fixed text naming the activity; or the function, job, reason and phase |
| `cutover_abandoned` `[confirmed]` | the coding re-arm, for a task a run held at the cutover, and for a `queued` task when no coding sandbox is configured ([Cutover re-arm](#cutover-re-arm)) | null |
| `sandbox_not_released` `[confirmed]` | `runPlanSession` and `createTaskSandbox`, when `deleteByTaskId` refuses or can't confirm the removal of the task's previous containers; `createTaskSandbox` for a verify run opened before the three sessions; `runExecuteSession`, `stageTree`, `runVerify` and `publishTree`, when the run's container is gone or another process instance started it | fixed text |
| `start_emit_failed` | none: the admission owes the start in its own transaction. Rows an earlier release failed keep it | the send error |
| `unexpected_error` | `recordingActivity` for an activity's throw, and `recordRunFailure` for a `failed` cause: a forward activity outside `recordingActivity` that throws on its last attempt (a [hand-on write](#activities), the credentials gate, the image pull, a read), or a run that starts with no coding sandbox configured, whose first sandbox activity is unregistered (near unreachable: `delegate` refuses with no sandbox and the cutover abandons such tasks); migration 0080's backfill, for any other text on a `failed` row (the catch's free text) | From `recordingActivity`, `describeError(err)`: the CLI exec hitting its cap (the timed-out `ExecError`), a `23514` from a write the CHECKs refuse. From `recordRunFailure`, `<activity> failed: <error class>`; the worker log has the class, codes and stack frames, and the error's text is kept nowhere |
| `user_cancelled`, `user_requested_revisions` | the plan keyboard and `cogmo coding cancel`, `cancelTaskIfActive` | null |
| `presubmit_refused` `[confirmed]` | verify's `failPresubmit`, on a `refused` pre-submit verdict with no fix pass left, or a repeated one, keyed to an earlier pass | the findings, at most 8 KiB, one per line, a finding's own line breaks indented |
| `presubmit_stale_base` `[confirmed]` | verify's `failPresubmit`, on a `stale_base` verdict | the tip's and `main`'s shas, and that the owner merges `main` into the branch and registers it by hand |
| `unknown` | migration 0080's backfill, for any other text on a `cancelled` row, and for a `failed` / `cancelled` row with no or empty text | the stored text, or null |

Every reason ends the task and the user re-delegates once the cause is fixed; a pausing state for the credential reasons is a follow-up, not a state this machine has.

The runs' crash points and races are [Orchestration on Temporal → Failure modes](#failure-modes); those outside a run:

| Crash point or race | State left | Why safe, or the residual |
|-|-|-|
| Cancel at `queued` (no run holds the task) | `cancelled` | the plan run's claim skips it; nothing was allocated (`chk_coding_tasks_queued_bare`) |
| Cancel at `awaiting_approval` or `pending_verify` (no run holds the task) | `cancelled` | the next claim skips it. **Residual:** a bind-mount host worktree is left behind; `cancelCodingTask` does no cleanup |
| `delegate`'s admission transaction fails | no task | the task and its owed `coding/task/start` commit together, so a `queued` row always has its start ([owed-events.md](owed-events.md)) |
| Deploy of migration 0080 (`failure_reason` typed, `failure_detail` added, the CHECKs) over existing rows `[confirmed]` | migrated, or untouched | One file, one transaction: `CREATE TYPE`, `ADD COLUMN`, the backfill, the type change, the CHECKs. The backfill first clears the reason on every row that is not `failed` / `cancelled`: a Cancel's text that an earlier build's unconditional `set-status-pending-verify`, `set-status-pushed` or `set-status-pr-open` carried past the Cancel. It then moves the text to `failure_detail`, dropping a Cancel's (its reason says everything), and maps it by each writer's prefix (`draft PR open failed` included) to `failure_reason`; any other text is `unexpected_error` on a `failed` row and `unknown` on a `cancelled` one, and no or empty text is `unknown`. `verify failed (exit 124)` maps to `verify_timed_out` on the exit code alone, so a suite that itself exits 124 reads as a timeout. A row the CHECKs still refuse (`pr_open` without `pr_metadata`, say) rolls the whole file back, and every boot stops on it until the row is repaired (`migration-0080.test.ts`) |

Each orchestrator is a sequence of named stages, one module per stage:

| Orchestrator | Stages |
|-|-|
| `coding-task-start` (`plan.workflow.ts` → `codingPlanWorkflow`) | `claimCodingTask` → `checkTaskCredentials` → `allocateTaskWorktree` → `ensureTaskImage` → `createTaskSandbox` → `runPlanSession` → `parkPlan` → `notifyPlanFinalized` ([The workflows](#the-workflows)) |
| `coding-task-execute`, `coding-task-execute-fix` (`execute.workflow.ts` → `codingExecuteWorkflow`) | `claimCodingTask` → `checkExecutable` → `tryResumeTaskSandbox`, or on a miss and on a fix pass `checkTaskCredentials` → `ensureTaskImage` → `createTaskSandbox` → `runExecuteSession` → `handOffToVerify` ([The workflows](#the-workflows)) |
| `coding-task-verify` (`verify.workflow.ts` → `codingVerifyWorkflow`) | `claimCodingTask` → `readVerifyTimeout` → `checkTaskCredentials` → `ensureTaskImage` → `createTaskSandbox` (`stage`) → `stageTree`, on `unavailable` repeated from `ensureTaskImage` after `releaseVerifySandbox` and a wait, → `createTaskSandbox` (`suite`) → `runVerify` → `createTaskSandbox` (`publish`) → `publishTree` → `releaseVerifySandbox` → `runPresubmit`, or from a failed install command or suite with a fix pass left straight to `releaseVerifySandbox` → `handBackForFix`; then `failPresubmit`, `handBackForFix`, or `markPushed` → `openPullRequest` → `recordPrOpened` ([The workflows](#the-workflows)) |

Shared across them: `coding-run.ts` (the task and repo load), `fail-owned-task.ts` (the owned failure write and the exits it maps to), `task-failure.ts` (masking and labels), `task-watch.ts` (the ownership watch), `run-workflow.ts` (the exit's shared steps) and `task-sandbox.ts` (session spec, the live-container check, the release).


## Container Lifecycle `[confirmed]`

A task has at most one depth-0 container at a time, with the worktree bind-mounted at `/workspace`. The author's has a per-task home volume; verify's three have none ([Tests without credentials](#tests-without-credentials-confirmed)). A container past its expiry is reaped and recreated on `--resume <sid>`, and a run that ends its task tears it down ([Sunset triggers](#sunset-triggers)). The reaper, child containers, the Docker API proxy and the network and volume rows are in [sandbox.md](sandbox.md).

**Invariant: one container per task.** Sharing a container across tasks causes state contamination — `pip install` in task A pollutes task B, long-running processes leak, failures cascade. Containers are cheap; clarity is worth the cold-start cost. No cache volume is mounted into a coding task's container.

### What persists vs what's ephemeral

| Layer | Lifetime | Location |
|-|-|-|
| Worktree (files, git index, uncommitted edits) | Survives container death | Host filesystem, bind-mounted into container at a fixed path (`/workspace`) |
| CLI conversation | Survives container death. **Residual:** nothing removes the volume when the task ends | Per-task named volume `cogmo-task-home-<task-id>` mounted at `/home/vscode`, holds `~/.claude/projects/<project-hash>/<session-id>.jsonl` and the Codex equivalent |
| The git credentials | From the create that needs them to that container's removal | An askpass directory on the host, mounted only into verify's publish session and teardown's push container ([Git Identity](#git-identity-confirmed)) |
| Dependency + build caches `[proposed]` | None is mounted; every task installs into its own container | The scoping is designed in [sandbox.md → Cache volume scoping](sandbox.md#cache-volume-scoping) |
| In-container process state, `/tmp`, env vars | Dies with container | — |

**Fixed container-side cwd matters for resume.** Claude Code (and Codex) derive their project-hash from cwd. If the mount path inside the container differs between the original and resume run, the CLI creates a fresh project directory and fails to find the prior session. Pin the container-side mount to `/workspace` and never let it vary.

**Task-home volume is the simplest session store** — per-task scope, survives the container's removal. Alternative (put session under the worktree at `.cogmo/.claude/`) works but pollutes the worktree with tool state; rejected.

### Sunset triggers

| Trigger | When | Teardown path |
|-|-|-|
| Terminal task status (`pr_open`, `failed`, `cancelled`) | Verify, after its push; a run that fails or finds its task cancelled, in its exit. A task cancelled while no run holds it leaves any container to the idle TTL | Orchestrator calls `sandbox.deleteByTaskId(taskId)` → root-task cascade |
| Expiry | `CODING_TASK_IDLE_TTL_MINUTES` (default 20) after the container was created. Nothing extends it, so despite its name it isn't an idle limit, and at the default it is shorter than a session's own 30 minutes | Sandbox reaper TTL pass. `session_id` preserved in DB. |
| Cogmo restart | Boot reconcile | Sandbox crash-recovery pass ([sandbox.md](sandbox.md) → Crash Recovery) |
| LRU eviction under resource pressure `[proposed]` | Disk / RAM threshold crossed | Oldest idle task containers first; active tasks protected |

### Worktree persistence

No compression, no S3, no tar dumps by default. The git remote is the archive; the worktree is a disposable checkout. ~99% of a worktree is reproducible junk (`node_modules`, `.venv`, `target/`, build caches) that our per-repo named cache volumes ([sandbox.md](sandbox.md) → Networks, Volumes, Images) would rehydrate in seconds. The ~1% that matters — commits and uncommitted edits — belongs in git refs.

Teardown policy keyed on worktree state:

| State at teardown | Action |
|-|-|
| Clean, branch pushed | remove the clone — remote is authoritative. **Residual:** only a failed or cancelled run's exit tears down, so a task that reaches `pr_open` keeps its clone |
| Dirty (uncommitted edits or unpushed commits) | Stage all, commit as `wip: <task-id>` on the task branch, push as `refs/cogmo-wip/<task-id>`, then remove — in salvage containers, see [Worktree teardown](#worktree-teardown-confirmed) |
| Failed before first commit with no remote yet (new repo bootstrap) | `[proposed]` Fall back: tar under `~/.cogmo/archives/<task-id>.tar.zst` with 14-day TTL; only case that keeps a local dump |

`[proposed]` Resume after full teardown replays this in reverse; nothing fetches the WIP ref today: re-materialize the clone on `<branch>` (or fetch the `refs/cogmo-wip/<id>` ref), cache volumes rewarm automatically, `--resume <session_id>` rehydrates the CLI. Costs a few extra seconds vs resume-within-TTL, which keeps the worktree live.

**`refs/cogmo-wip/<task-id>` retention `[proposed]`.** Every successful salvage push force-updates the task's own ref (`runWipPush`; a clean worktree whose commits a remote-tracking ref already covers pushes none), and nothing prunes these refs yet: they accumulate until deleted by hand. **Planned, `p2`: weekly cron** (`todo.md`) — prunes any WIP ref whose `coding_tasks` row is terminal and older than 30 days. Sufficient for personal scale; the refs live under `refs/cogmo-wip/` and don't clutter the branches list, so 30-day retention is low-pressure. Per-repo GitHub webhooks for minute-level cleanup on PR merge/close are an optional extra — useful if hygiene becomes annoying, not worth the setup friction per registered repo.

**S3 / remote object storage is opt-in, not default.** The motivating scenario — "my laptop died, I want the task back" — is already covered by remote refs for every case except the no-remote bootstrap. Deferred to a later remote-sandbox story.

### Worktree teardown `[confirmed]`

The clone at `worktreePath` is bind-mounted read-write at `/workspace`, so the sandbox writes all of it, `.git/config` and `.git/hooks` included. A git command the host runs in that tree runs as the Cogmo user under config the sandbox wrote: hooks, `core.fsmonitor` (run by `status`), clean and process filters named in `.gitattributes` (run by `add`), `core.sshCommand`, `credential.helper` (handed the PAT), `url.*.insteadOf` and `remote.origin.url` (where the PAT goes). No set of `-c` flags closes all of these, so the host runs no git in the tree: the salvage runs in containers, and the host only deletes the tree and reads `.git/HEAD` as a file. Bind-mount only; a git-remote assignment has no host tree and teardown returns at once.

**Unit and durable id.** The task: the tree's path is the persisted `worktree_assignment`, the WIP ref is `refs/cogmo-wip/<task-id>`, and the salvage containers carry the task's lineage label. No row records teardown's progress. Its durable state is the tree on disk and the ref on the remote, and each teardown re-derives where it stands from them. The outcome (`TeardownResult`, wrapped as `SafeTeardownResult` with `no_host_worktree` and `errored`) is logged at info, and its kind is `teardownTaskWorktree`'s result; persisting it and sweeping kept trees is in `todo.md`.

**Sequence** (`teardownWorktree`, `src/agent/coding/teardown.ts`), inside `teardownTaskWorktree`, which a run's exit calls once `releaseTaskSandbox` has confirmed the task's containers gone:

1. Tree absent: prune legacy linked-worktree metadata in the parent repo, `no_worktree`.
2. `sandbox.deleteByTaskId`, then the verify scratch directory's removal and `ensureImagePresent`. The task's own containers go first, so no process the session left running shares the tree with the salvage.
3. **The commit container**, with no credential: the repo's task image, the tree at `/workspace`, no askpass, no home volume, no Claude token, a 15-minute TTL. `runWipCommit` (`commit-push.ts`) runs `status --porcelain --untracked-files=normal`, so a file the tree's config hides is still found; a dirty tree, `add -A` and `commit --no-verify --allow-empty -m "wip: <task-id>"` (unsigned, fixed WIP author). A tree equal to `published_commit.treeSha` is `clean`: verify published it under a commit HEAD never names. Otherwise `rev-list --count HEAD --not --remotes`: zero, every commit on HEAD already on some remote-tracking ref, is `clean`; anything else `needs_push` with HEAD's sha. A plan that failed or was cancelled leaves HEAD at the tip the clone came with, so it is `clean` and no credential container is made. Reaped by task label.
4. `clean`: the host removes the tree. No identity: kept. `needs_push`: write the askpass dir (`provisionAskpass`, `${SANDBOX_ASKPASS_DIR}/<task-id>/`) and delete the signing key from it, since the WIP commit is unsigned.
5. **The push container**, created only now: the same spec plus the PAT-only askpass dir, read-only at `/tmp/cogmo-askpass/`. `runWipPush` runs `init --bare` on a scratch repo at `/tmp/cogmo-wip.git`, fetches the tree's `HEAD` into it (`--no-recurse-submodules`, with lazy fetch off, below), refuses a sha other than the one step 3 reported, and runs `push --force <coding_repos.remote_url> refs/cogmo-wip/<task-id>:refs/cogmo-wip/<task-id>` from the scratch repo, the one exec given the askpass env. Reaped by task label; the askpass dir is removed in a `finally`.
6. Pushed: the host removes the tree (`fs.rm`, which unlinks symlinks rather than following them). Anything else keeps it, and so does a failed reap of either container, which may still have the tree mounted.

Every salvage exec carries `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c credential.helper=` and the background-maintenance flags. `--force` on a per-task ref makes the push idempotent.

| `TeardownResult.kind` | When | Tree |
|-|-|-|
| `no_worktree` | path absent | — |
| `removed_clean` | clean, and HEAD's tree is the published one or no commit on HEAD is missing from every remote-tracking ref | removed |
| `wip_pushed_and_removed` | the WIP ref pushed; carries `wipRef`, `sha` | removed |
| `wip_push_failed_kept` | no identity, a salvage git command exited non-zero, or HEAD moved between the stages; `reason` names which | kept |
| `salvage_unavailable_kept` | the first reap, the image check, the askpass dir's write, a create or an exec threw (daemon down, image gone, disk full, container killed mid-salvage); an exec throw whose reap also fails reads this, since the exec is checked first | kept |
| `salvage_reap_failed_kept` | a salvage container finished but could not be reaped | kept |

**What runs next to what.** The commit container runs the tree's clean and process filters (hooks and fsmonitor are off) with full network, as the session itself had, but with no PAT, no signing key, no Claude token and, like the push container, no Docker proxy socket (`dockerSocket: false`; [sandbox.md → Which sessions get a socket](sandbox.md#proxy-design)). The push container holds the PAT for its life, and in it the tree's config reaches only `git-upload-pack` on the local fetch, which runs no hooks or filters; the push reads the scratch repo's config, so the tree's remotes, `insteadOf`, protocol and proxy settings never apply to it. The tree's config also governs that `git-upload-pack`, and a tree posing as a partial clone (`extensions.partialClone`, a promisor remote, `core.sshCommand`) with HEAD on a commit whose objects are missing would make it lazy-fetch through a transport that runs the tree's config: `core.sshCommand`, `ext::`, `core.gitProxy` on `git://`, a credential helper or `core.askPass` on an `http(s)` 401. The fetch's own `-c` flags never reach that upload-pack, so the fetch runs it as `env GIT_NO_LAZY_FETCH=1 git -c protocol.allow=never -c protocol.<name>.allow=never … upload-pack`, naming each transport git ships (`ext`, `fd`, `file`, `git`, `http`, `https`, `ssh`, `ftp`, `ftps`), with `GIT_NO_LAZY_FETCH=1` on the fetch too. It also carries `uploadpack.allowAnySHA1InWant=true`, so `publishTree` can fetch the base commit by sha. The upload-pack serving the scratch fetch does not consult its protocol policy, so the policy denies only its lazy fetch. Each transport is named because a `protocol.<name>.allow` in the tree outranks a bare `protocol.allow`; on the command line the same key outranks the tree's. **Residual:** `GIT_NO_LAZY_FETCH` needs git 2.45.1 or later in the task image, which the repo's devcontainer image chooses. On an older git only the policy holds, and a tree that allows some other protocol name reaches a remote helper of that name, if the image has `git-remote-<name>` on its `PATH`. The image's own system and global git config applies to the push. Both containers also run on a plan failure or cancel, before the approval gate, where no sandbox code otherwise runs while the PAT is on disk.

**The adopt check.** An allocation that finds a clone at the path opens its `.git/HEAD` with `O_NOFOLLOW | O_NONBLOCK` and checks the descriptor is a regular file. One holding `ref: refs/heads/<branch>` adopts. A detached HEAD, a symlink, a FIFO, more than 1 KiB or anything else is refused as the wrong branch. `.git` is classified with `lstat`, so a symlinked `.git` reads as a legacy linked worktree and is replaced; `fs.rm` removes the link, not its target. The check reads the branch only: a kept tree adopted at the same path carries its unsigned `wip:` commit, and a later push of the branch would put it on the PR.

| Crash point or condition | State left | Why safe, or the residual |
|-|-|-|
| The task container is already gone (TTL reap, crash) | unchanged | Nothing needs it: the tree is on the host and the salvage gets its own containers. What is lost is what lived in that container outside `/workspace` (`/tmp`, processes), which teardown never salvaged. |
| No container can be created, or an exec throws | `salvage_unavailable_kept`; the tree on disk, perhaps with an unpushed WIP commit | The host never falls back to git in the tree. **Residual:** the tree stays until an operator removes it; nothing sweeps kept trees (todo.md). |
| A salvage container cannot be reaped | `salvage_reap_failed_kept`; the tree on disk, the container perhaps still running with it mounted | The host does not delete a tree a live process may be writing (a recursive delete racing a writer can be steered out of the tree through a swapped-in symlink), and no push container joins a commit container that is still up. The reaper's TTL pass or boot reconcile kills the container by label. **Residual:** as the row above. |
| The WIP push fails | `wip_push_failed_kept`; the tree on disk with the WIP commit | Not retried: teardown never throws, so `teardownTaskWorktree` returns the outcome on its first attempt; its further attempts cover only a lost worker. **Residual:** as above; the work is recoverable from the tree by hand. |
| Crash between the push and the host delete | the WIP ref on the remote, the tree on disk, the push container perhaps running | The container carries the task label, so a later `deleteByTaskId`, the reaper's TTL pass or boot reconcile kills it. The activity's next attempt finds the tree clean with commits no remote-tracking ref holds, pushes the same sha to the same ref and removes the tree. **Residual:** with no re-run (all three attempts lost, or a run whose exit never ran), the tree stays on disk with its content already on the remote. |
| Crash between the commit and the push | the tree holds the WIP commit, no ref | A re-run finds it clean and unpushed and pushes; there is no second commit. With no re-run, the row above. |
| Commit killed mid-write | `.git/index.lock` left in the tree | A later salvage of a dirty tree fails at `add` and reads `wip_push_failed_kept`, naming the lock (a commit killed after its ref update leaves the tree clean, and the salvage goes on). Teardown does not remove it: it cannot tell a stale lock from a live one, and the tree is the sandbox's to write. **Residual:** the tree is kept until an operator removes the lock or the tree. |
| Process dies between writing the askpass dir and its `finally` | the PAT and helper in plaintext under `${SANDBOX_ASKPASS_DIR}/<task-id>/`, a 0700 dir of the Cogmo user | A later `deleteByTaskId` for the task removes it; the supervisor cleans the dir on every delete. **Residual:** with no later delete for that task (the run died, and the lane's report marks the row without sweeping the sandbox), the dir stays until an operator removes it, since the reaper's passes reap containers, not askpass dirs. The askpass dir verify's `createTaskSandbox` writes has the same window. |
| The exit's teardown | — | It runs once, in the exit's non-cancellable scope; a lost attempt's retry converges through the rows above (`no_worktree` once removed). |
| Two teardowns of one task at once | either keeps the tree, or both converge | Each orchestrator tears down only the task it claimed, and a task has one claimant at a time, so this needs a duplicate run. Then one teardown's reap can kill the other's salvage container mid-exec: that one reads `salvage_unavailable_kept` and keeps the tree, the other finishes or keeps it too. The push is idempotent, so nothing on the remote conflicts. |

### Branch cleanup `[confirmed]`

The PR branch, `cogmo/<taskId>` or a draft's `draft/<taskId>` ([Names](#names-confirmed)), stays on the remote until the PR merges or closes: GitHub's `delete_branch_on_merge` setting deletes it on merge. Teardown's `refs/cogmo-wip/<task-id>` stays until removed by hand: nothing prunes those refs yet. Nothing else pushes a branch for a task.

### Identity loading

Identity bundles (PAT + SSH private key) follow [scheduling.md → No secrets in activity results](scheduling.md#no-secrets-in-activity-results-confirmed): no activity returns the PAT. Verify's activities load it by task id inside the activity that uses it (`checkTaskCredentials`, the `publish` `createTaskSandbox`, `publishTree`, `runPresubmit`, `openPullRequest`, `recordPrOpened`, `reconcileTaskPr`); teardown loads it in `safeTeardownWorktree`, for the WIP push.

### Resume procedure `[confirmed]`

"Resume" never means "same container" — it means *same state, fresh shell*. Slice 2 ships the in-task variant (plan-phase container reaped before approval; execute recreates):

1. Look up `coding_tasks` row by id. If `status` is terminal and the user didn't explicitly ask to re-open, treat as a new task instead.
2. Reuse-or-create check: `sandbox.tryResumeByTaskId(taskId)` returns the live root session for the task or null. It queries the `containers` table for `depth=0` rows this process instance created and inspects Docker. A non-null return means the prior session is still alive and the orchestrator skips step 3.
3. `sandbox.create(spec)` with the host-path worktree spec built from the assignment `allocateTaskWorktree` persisted. Fresh sandbox, same per-task lineage label. It inserts a new `containers` row and stamps `coding_tasks.container_id`.
4. An activity that needs the container looks it up again with `sandbox.tryResumeByTaskId(taskId)`, since a handle can't cross an activity boundary. Execute's and verify's run only if its `dockerId` is the state's; the plan session replaces a container it can't attach to.
5. `backend.execute(ctx, sessionId)` → `claude -p --resume <session_id> --permission-mode bypassPermissions`, or `acceptEdits` with the restricted flags where the author runs no code. CLI rehydrates its conversation from its session file in the per-task home volume (a Local-Docker named volume). `bypassPermissions` matches the sandbox-is-the-boundary stance from the [Sandbox isolation](#sandbox-isolation-confirmed) section: every tool call resolves locally with no prompt. `acceptEdits` would still prompt on `Bash`, which the CLI routinely uses for `cat > file << EOF` writes and would silently deny in the absence of a stdio `--permission-prompt-tool`.

Cost: ~1–3s container start plus cache-volume mount when the recreate path is taken.

### "Addition" disambiguation

`[proposed]` Nothing resolves a follow-up today: `delegate_coding` takes a goal and a repo, and always makes a new task. The design, for a follow-up ("also add X", "now do Y"), by the last referenced task's state:

| Prior task state | Default resolution |
|-|-|
| Non-terminal (`planning` / `executing` / `pending_verify` / `verifying` / `pending_fix`) | Resume — same task, same branch, same session |
| `pr_open`, PR open unmerged | Ask — follow-up commit on the branch (resume) vs new task |
| `pr_open`, PR merged | New task, new branch; repo-knowledge from Hindsight carries context |
| `pr_open`, PR closed unmerged | Ask — retry on the same branch vs new task |
| `failed` / `cancelled` | New task by default; resume is opt-in |
| No prior task referenced | New task |

Conversation context is the primary signal — a follow-up inside an active task thread defaults to resume; a fresh thread defaults to new task. Ambiguity triggers an explicit question, never a silent choice.

## Concurrency `[proposed]`

Per-repo concurrency is capped by `coding_repos.max_concurrent_tasks` (default 1). A task beyond the cap is refused, with no row.

**Branch and PR ownership is a non-issue.** Each task owns its own branch ([Names](#names-confirmed)) and its own PR. Two tasks editing the same files produce two PRs; the merge conflict surfaces at human review time, same as with any two humans on the same repo. No coordination required.

**The real tension would be cache contention**, once tasks share cache volumes. None does today. Shared volumes (see [sandbox.md → Cache volume scoping](sandbox.md#cache-volume-scoping)) let concurrent `pnpm install`s on the same store race. Three ships considered:

| Option | Mechanism | Trade-off |
|-|-|-|
| **A. Serialize per repo** (P1 default) | `max_concurrent_tasks = 1` | Zero races, zero parallelism |
| **B. Install-lock per repo** (P3, the relaxation path) | Parallel worktrees + containers. `<pkg-manager> install` acquires a flock on a lock file in the shared cache volume; compile, test, edit run unlocked | Install (10–30% of task time) serializes per repo; rest parallel. Cheap, targets the one real failure mode. |
| **C. Narrow the lock to racers only** (refinement of B) | Only pip holds the lock in practice — npm's cacache, cargo, and go modules handle concurrent reads + atomic writes cleanly | Measurement-driven follow-up once B ships. |

Rejected:

- **Per-task cache namespaces** — full isolation but loses the shared-cache disk win and forces cold installs per task. Only worth it if install-lock proves too painful.
- **Overlayfs copy-on-write** — full parallelism with shared-cache benefit preserved, but real complexity (overlayfs inside the container, merge-back semantics). Over-engineered for personal scale.

Industry analog: Devin, Copilot coding agent, Cursor background agents all give each parallel task a fully isolated environment (equivalent to per-task namespaces) and let git-level conflicts surface at review. They sidestep shared-cache contention by not sharing at all, at cloud-scale cost. Shared caches plus install-lock is the pragmatic single-host version of the same idea.

## Admission & Rate Limiting `[proposed]`

Automated trigger sources (`evolution`, `signal_pipeline`) can in principle queue tasks without human attention. Without guardrails, a misbehaving evolution loop can burn subscription tokens, eat host resources, and flood the PR list with noise. Only the per-repo cap is built, and nothing files such a task. The rest of this section is design: every task would pass admission before it starts, and `queued` rows would wait until they pass.

### Admission checks

Applied in order:

1. **Per-repo cap** — `coding_repos.max_concurrent_tasks`. Covered in Concurrency.
2. **Global cap** — `CODING_MAX_CONCURRENT_TASKS` (default 3). Host-level ceiling; protects CPU/RAM/disk regardless of per-repo math.
3. **Per-source quota** — rolling 24-hour task count, per `trigger_source`:
   - `user` — unlimited
   - `evolution` — default 3/day, overridable via `CODING_EVOLUTION_DAILY_QUOTA`
   - `signal_pipeline` — default 1/day, overridable via `CODING_SIGNAL_PIPELINE_DAILY_QUOTA`
4. **Failure backoff** — if the last K tasks from a given source all failed (plan unparseable, verify fail, container crash), pause that source for T hours. Exponential on recurrence (1h → 4h → 24h), resets on a successful task. Defaults: K=3, T=1h. Applied per source, not per task type.
5. **Priority** — when capacity frees up, queued `user` tasks always start before queued automated tasks. Inside a single priority tier, FIFO.

### Scheduler

A cron function ticking every minute, the shortest interval a cron expresses; its Schedule skips a tick while one runs. Each tick:

1. Query `coding_tasks WHERE status = 'queued' ORDER BY (trigger_source = 'user') DESC, created_at ASC`.
2. Walk in order; for each, evaluate the admission checks against current state.
3. Hand the first admissible task to the plan orchestrator by owing its `coding/task/start` in the tick's transaction; the orchestrator runs worktree allocation, container creation, and plan generation as one workflow. A task inserted to wait for the scheduler owes no start at insert, unlike one `delegate` admits at once.
4. Stop when either the global cap is hit or no more admissible tasks remain.

Derivation beats new tables — rolling quota counts come from `SELECT count(*) FROM coding_tasks WHERE trigger_source = $s AND created_at > now() - interval '24 hours'`. No `source_quota_state` row to keep in sync.

### Scope — what this replaces

- **Per-repo `max_concurrent_tasks`** from Concurrency stays as written — it's now one of the checks admission runs.
- **`task_token_budget` / `task_wall_time_seconds`** play no part in admission.
- **Subscription-side rate limits** (Claude Max 5-hour cap, Codex session limits) are external — the task fails `usage_limited` ([Draft tasks](#a-usage-limit-confirmed)), and nothing waits for the reset. S10b's draft will.

Lands as part of P2 phase 12 (automated self-modification surface). Without it, `evolution` tasks ship disabled.

## Flow `[confirmed]`

```text
[Telegram: "refactor steering rules to support per-channel scoping"]
        │
        ▼
Cogmo orchestrator
  1. Resolve the repo by its exact name; an unknown one is refused
  2. Insert coding_tasks row, status='queued'
  3. Allocate the working tree:
     git clone --no-hardlinks <repo> <path> && git checkout -B cogmo/<task-id> <baseSha>
     (baseSha is saved with the assignment first, so a re-run cuts at the same commit)
  4. sandbox.create({worktree, ...}) → task container up, the tree bind-mounted at /workspace
        │
        ▼
ClaudeCodeBackend.plan()
  claude -p --permission-mode plan "<goal>" ...
  Stream events back as Telegram progress
        │
        ▼
plan_ready event
  · trigger_source=user        → Telegram inline keyboard [Approve] [Revise] [Cancel]
  · trigger_source=evolution/
    signal_pipeline/skill_draft → plan run clears the gate itself (no keyboard)
        │
        ▼ (coding/task/plan-approved, from the tap or from the plan run)
ClaudeCodeBackend.execute()
  claude -p --resume <sid> --permission-mode bypassPermissions --input-format stream-json
  Sandbox is the boundary; tool calls resolve inside the container with no per-call gate
  Text + tool-use events stream to Telegram progress message (edited in place)
        │
        ▼
Verify step (inside container):
  the repo's verify_command, in a container without credentials
        │
        ▼
Push + PR:
  one signed commit pushed to remote_url from a repository Cogmo created
  the PR opened through GitHub's API by the Cogmo process: the goal as title, the plan and the suite's output as body
        │
        ▼
Telegram: "Task done. PR: <url>. Review from GitHub mobile when ready."
```

Failure at any stage: `status = 'failed'`, reason written, sandbox torn down, the user told the reason. A dirty tree's work is pushed to a WIP ref ([Worktree teardown](#worktree-teardown-confirmed)).

### Submission idempotency

Submission itself is idempotent one layer up. `delegate_coding` runs inside the turn's `toolCall` activity, which runs at least once — the row commits, the process dies before Temporal records the result, and the retried handler would mint a second task and a second sandbox. `CodingService.delegate` therefore accepts an `idempotencyKey` from the tool call's `ToolCallContext` (derived from the turn's first inbound id, the call's iteration and position, and a digest of its name and arguments — durable coordinates, never `tool_use_id`, which re-rolls whenever an iteration re-runs) and stores it on `coding_tasks.idempotency_key` under a plain `UNIQUE`. A retry recovers the original row and reports its real status. Admission owes `coding/task/start` in the transaction that inserts the row ([owed-events.md](owed-events.md)); while a recovered row is still `queued`, the retry records the start again under the same id, `task-start-<taskId>`, which changes nothing if it is already there. Unkeyed callers (CLI, evolution triggers) are unaffected, since Postgres treats nulls as not-equal under a unique constraint. Same shape as `skill_runs.idempotency_key` — see [skills.md](skills.md#at-most-once-invocation-confirmed) → At-most-once invocation. The recovery check runs *before* the admission count, because the row a retry is recovering counts against `max_concurrent_tasks` and the default cap of 1 would otherwise make every retry reject itself.

That transition is also the durable half of duplicate-event protection. Every hand-off event carries a `<verb>-<taskId>` idempotency id — `task-start-`, `plan-approved-`, `task-failed-` — from which the run's workflow id derives, so a repeat starts nothing while the namespace retains that run; the transition is what holds past it. Both matter for `coding/task/start` in particular, because the plan orchestrator's next moves are `sandbox.create` and a billable claude session.

### Per-callsite exec timeouts `[confirmed]`

Every `execStreaming()` call inside the plan, execute and verify activities carries an explicit `timeoutMs` (total wall-clock), and all but the suite and the install command an `idleTimeoutMs` (no-byte-flow watchdog), so a wedged transport — a hijacked Docker socket stall — settles the exec as `timed_out` (an `ExecError` from `wait()`) instead of blocking indefinitely. Defaults live at the callsite, not on the backend; the backend interface defaults to "no cap" for any caller that omits them. See [sandbox.md → Wall-clock and idle timeouts](sandbox.md#wall-clock-and-idle-timeouts-confirmed) for the cleanup semantics.

| Callsite | `timeoutMs` | `idleTimeoutMs` | Rationale |
|-|-|-|-|
| `runClaudePlan` / `runClaudeExecute` (plan + execute streams, and a fix pass's fresh session) | 30 min | 5 min | Total cap is the absolute upper bound for one CLI invocation against current models. Idle cap catches WS-wedged-mid-stream while still allowing legitimate gaps between tool calls and thinking blocks. |
| `stageTree`'s and `publishTree`'s git | 60 s for local commands; 5 min for the checkout, the copy of ignored files, each fetch and the push | 30 s; none on the checkout, the copy and the fetches from the worktree, which print nothing | A push can take longer on a large delta; idle cap protects against a hung TLS connection mid-upload. |
| `runVerifyStreaming` in `runVerify` (`bash -lc <verify_command>`) | `coding_repos.verify_timeout_seconds` (default 600 s) | — | A timeout once the command runs is a verdict, not an error: `runVerifyStreaming` reads `exited` and maps `timed_out` to `exitCode = TIMEOUT_EXIT_CODE (124)` and `timedOut: true`, recorded as `failure_reason = 'verify_timed_out'` with the output as `failure_detail` `[proposed]`. A start that outlasts the cap leaves nothing to judge: `execStreaming()` throws a timed_out `ExecError`, which `recordingActivity` records as `unexpected_error`. No idle cap yet (tracked in `todo.md`). |

A timeout fire is mapped to a task-level failure by the caller. The git commands and the claude runners' `exec.wait()` throw the timed-out `ExecError`, which `recordingActivity` records as `unexpected_error` `[confirmed]` with the cap in `failure_detail`, owing `coding/task/failed`.

## Orchestration on Temporal `[confirmed]`

Slice 5 of [orchestration-temporal.md → Migration record](orchestration-temporal.md#migration-record-confirmed): the three orchestrators, their reconciler and Telegram's coding progress run on Temporal. The [Task lifecycle](#task-lifecycle-confirmed), its CHECKs, the stages and the [Skills-repo pre-submit](#skills-repo-pre-submit-confirmed) state machine hold except where [Transitions the move changes](#transitions-the-move-changes) says.

### Functions and units

| Function | Trigger | Workflow (`agent/coding/`) | Flow control | Run id |
|-|-|-|-|-|
| `coding-task-start` | `coding/task/start` | `codingPlanWorkflow` (`plan.workflow.ts`) | lane `{ key: taskId, limit: 1 }` | `coding-task-start:task-start-<taskId>` |
| `coding-task-execute` | `coding/task/plan-approved` | `codingExecuteWorkflow` (`execute.workflow.ts`) | lane `{ scope: "coding-task-execute", key: taskId, limit: 1 }` | `coding-task-execute:plan-approved-<taskId>` |
| `coding-task-execute-fix` | `coding/task/presubmit-refused` | `codingExecuteWorkflow` | lane `{ scope: "coding-task-execute", key: taskId, limit: 1 }` | `coding-task-execute-fix:presubmit-refused-<taskId>-f<n>` |
| `coding-task-verify` | `coding/task/cli-done` | `codingVerifyWorkflow` (`verify.workflow.ts`) | lane `{ key: taskId, limit: 1 }` | `coding-task-verify:cli-done-<taskId>[-f<n>]` |
| `coding-task-run-failed` | `flow/function.failed`, `where` the function is one of the four above | `codingRunFailedWorkflow` (`run-failed.workflow.ts`) | none | `coding-task-run-failed:failed:<jobId>@<childRunId>`, or `…:failed:<jobId>` for a job whose child never started |
| `coding-progress` | `coding/task/start` | `codingProgressWorkflow` (`transport/coding-progress.workflow.ts`) | none | `coding-progress:task-start-<taskId>` |

A flow-layer function has one trigger, so execute's two are two functions over one workflow, sharing the lane scope `coding-task-execute` with one limit (`createRegistry` refuses two). The workflow tells the passes apart by the trigger's name.

**The unit is the `coding_tasks` row**, keyed on its id. A run is one lane job, whose workflow id is the job id, derived from the trigger's event id (the builders in `temporal/events.ts`), so from the task and the pass.

**The run token** is `<workflowId>@<runId>`, both from `workflowInfo()`; the run id is the execution's own and the same on every replay, and equals the child's first execution's because a coding workflow never continues as new and the lane starts it with no workflow retry policy. A claim stamps the token in `claimed_by_run_id`, it keys `presubmit_verdict`, and every write the run makes to the row carries it. A workflow id recurs only past the namespace's retention, and the new execution has a new run id, so a redelivery never reads an old claim as its own ([Workflow Id and Run Id](https://docs.temporal.io/workflow-execution/workflowid-runid)).

**A start is deduplicated twice.** Within retention the lane drops a job id queued or running and the server refuses a closed one (`REJECT_DUPLICATE`); past it, the claim, conditional on the trigger's status and pass, matches no row, and the run returns `skipped` before its failure path.

### Ownership

One contract governs every write a run makes.

- **A run owns the task from its claim to its hand-off**: while `claimed_by_run_id` is its token and the status is one of its live statuses. Plan: `planning`. Execute (both functions): `executing`. Verify: `verifying`, `pushed`.
- **Every forward write and every failure write is conditional on ownership**, the status and the token in its `WHERE`. The one write outside it attaches a PR ([GitHub](#failure-exits-and-cleanup)). `transitionTaskStatus` takes the token as a `claimant` predicate on advances. `failTaskIfOwned(tx, id, token, failure)` is the runs' failure write, and `setOwnedTaskFields(tx, id, token, fields)` their field write. Both match the token at any run's live status: one claim stamps a token, so the pair names that run's ownership. The failure write returns `failed`; `ours` (the row is `failed` under this token: an earlier attempt's write landed, its announcement with it); `left` with `via: "ended" | "moved"` and the status; or `not_found`.
- **A failure commits with its announcement.** `failTaskIfOwned`'s transaction records `coding/task/failed` (`task-failed-<taskId>`, the reason) as an owed event ([owed-events.md](owed-events.md)). A task enters `failed` once, so the id carries one payload.
- **A hand-off is the run's last owned write**: one transaction moves the task to its parked status and records its successor's trigger as an owed event, after the run has released what the successor doesn't take. A stream notice after it runs outside the failure path; its failure is logged.

`left` with `via: "moved"` means a successor or a parked status holds the task, and the run touches nothing more. `via: "ended"` (`cancelled`, or `failed` by another writer) means no run owns the resources, and the run reclaims them. `ours` takes the recorded arm.

| Hand-off | One transaction | Released before it |
|-|-|-|
| plan → execute | `planning → awaiting_approval`; when the gate clears in the run (profile auto-approve, or a trigger with no interactive gate), the `plan_approved_at` stamp and `plan-approved-<taskId>` | Nothing: execute resumes the plan's container and worktree |
| execute → verify | `executing → pending_verify`; `cli-done-<taskId>[-f<n>]` | The execute container (removal attempted; `sandbox.deleted_at` stamped once confirmed) |
| verify → execute-fix | `verifying → pending_fix` (the pass moves, the verify output clears); `presubmit-refused-<taskId>-f<n>` | The verify container (removal attempted) and the askpass dir |
| verify, published | `verifying → pushed`; then `pushed → pr_open` with `pr-opened-<taskId>` | The verify container (removal attempted) and the askpass dir, after the push |

So a parked status proves its predecessor's cleanup was attempted, bar the plan's container, which execute takes over. A removal that fails is logged and leaves the container to the reaper's TTL pass; no successor uses it.

**Events.** Every coding event a run sends is owed, recorded in the transaction of the write that owes it; the activity wakes the relay after its commit, and no coding workflow calls `emit`. The ids are the builders' in `temporal/events.ts`. `pr-opened` carries `taskId` and `prNumber`; its `prUrl` becomes optional and is not sent, and a consumer reads `pr_metadata` by task id. `coding/task/failed`'s reason enum gains `cutover_abandoned`. The coding events join `OWED_EVENT_TYPES` with these recorders, and each has a consumer guard ([owed-events.md → Consumer guards](owed-events.md#consumer-guards)).

### What lives where

| State | Where | Notes |
|-|-|-|
| The task's lifecycle | `coding_tasks.status` and its per-state columns | The lifecycle of record. Nothing reads a status from history. |
| A run's position | Workflow-local `phase` ([The workflows](#the-workflows)), read through the `codingRunState` query | Orchestration only. Lost with history after retention; the row says what a later reader needs. |
| Ids and verdicts | Workflow history: activity arguments and results | `taskId`, the token, `fixPass`, `SandboxSessionState` (container row id, Docker id), `branchSha`, `prNumber`, exit codes, durations, outcome kinds, failure reasons. |
| Goal, plan, prompts, CLI output, suite output, push output, PR URL, GitHub messages, findings, error text | `coding_tasks` (`goal`, `plan`, `failure_detail`, `presubmit_verdict`, `pr_metadata`, `verify_output`), the CLI's session file on the task's home volume, the worker log | Never an activity argument or result, an event or a failure's type or details. An activity loads what it needs by task id. |
| Credentials | `secrets`, loaded inside the activity that uses them; the askpass dir on the host, by task id | Never in history. |
| The sandbox | The task's containers and their `containers` rows | Held across activities by `SandboxSessionState`; an activity that runs commands in the container finds it with `sandbox.tryResumeByTaskId`, and execute's and verify's check it against the state's `dockerId`. |
| Progress | `CodingStreamingRegistry`, in process | Each publishing activity takes the task's stateless handle (`planStream(taskId)`, `executeStream(taskId)`). |

### Activities

`createCodingTaskActivities(deps)` (`agent/coding/task-activities.ts`) returns the activities below, each one use case over the orchestrators' deps.

- **One adapter.** A forward activity's use case returns `Result<T, RunExit>`, where `RunExit` is `{ kind: "recorded"; reason }` or `{ kind: "left"; via; status }`, under `resultActivity` with both kinds `outcome`. A failure that carries text (a CLI exit, a suite, a push, a PR, a missing credential) is recorded at source through `failTaskIfOwned` and returned as `recorded`; the text stays on the row.
- **A bug is recorded too.** `recordingActivity` (`agent/coding/recording-activity.ts`) wraps the use case inside `resultActivity` ([temporal.md](../.agents/rules/temporal.md) → Errors): a throw records `unexpected_error` with `describeError`'s masked text through `failTaskIfOwned`, logs the original, and throws a non-retryable `ApplicationFailure` of type `recorded_at_source` with the detail `{ kind: "recorded_at_source", exit }`, which `readActivityFailure` parses. Once the activity's `cancellationSignal` has aborted, it rethrows a `CancelledFailure` or an abort error untouched, so the scrub interceptor reports a cancellation; any other throw takes the bug path. If the write throws as well, it throws a plain `Error` named for the activity, so no use-case failure type or detail reaches history.
- **A hand-on write is retried.** `parkPlan`, `handBackForFix`, `markPushed` and `recordPrOpened` hand on work already paid for. Each moves the task in one transaction, guarded on the status and the run's token, and an attempt that finds its own earlier commit returns that commit's outcome: the target status under its own token, or, where a successor may already hold the task, a row only the hand-off lets a successor reach. They run under `resultActivity` alone, so a throw is retried: 5 attempts, waiting 1 s, 2 s, 4 s and 8 s (`HAND_ON_WRITE`), `recordPrOpened`'s within 3 min in all. Out of attempts, `recordRunFailure` fails the task ([Failure exits](#failure-exits-and-cleanup)). A task that ended under the run's own token reads `left` ended, except that `recordPrOpened` returns its own `pr_open` as `advanced` and a row it finds `failed` on entry as `recorded`. `checkTaskCredentials` runs under `resultActivity` alone too, with 3 attempts.
- **Per-run state is rebuilt**: the sandbox through `sandbox.tryResumeByTaskId`, the stream handle from the registry, the identity and Claude token from `secrets`, the askpass materials from `askpassMaterialsFor(baseDir, taskId)`, the repo and assignment from the row.
- **Long activities heartbeat, and those that run in a container or judge the tip watch the row.** They run under `heartbeating` (`src/temporal/heartbeat.ts`). The two sessions, `stageTree`, `runVerify`, `publishTree` and `runPresubmit` also have a watch; the clone and the image pull don't, so a Cancel during one is seen at the next owned write or fence. The watch (`agent/coding/task-watch.ts`) reads the task's status and claimant on entry and every 10 s, and aborts its own controller once the run no longer owns the task. Each exec gets `AbortSignal.any([watch, cancellationSignal])` through `ExecOptions.signal` and a `signal` on `BackendCallContext`. After an abort the use case returns `left` when the watch fired, and throws a `CancelledFailure` when Temporal's signal did, never the exec's own error, which the scrub interceptor would report as a failure. The suite, the push, the dry run and the PR request each start only after an ownership check.

The heartbeat column gives the activity's `heartbeatTimeout`; `—` sets none. `createTaskSandbox`, `releaseVerifySandbox`, `openPullRequest`, `recordPrOpened` and `reconcileTaskPr` heartbeat with none set, only so their cancellation signal fires once the server has timed them out ([Late attempts](#late-attempts)). The last column gives each activity's `maximumAttempts`. An activity whose repeat could duplicate an effect has 1, and its failure takes the exit at once; a read, or an activity idempotent on the row or on resource ids, has 3, and a hand-on write 5. Under `recordingActivity` only a lost attempt is retried: a throw is recorded and ends the run. Every forward activity sets `cancellationType: WAIT_CANCELLATION_COMPLETED`, so an operator's cancel settles the call only when a heartbeating activity has acknowledged it and disposed its exec, or a short one has finished ([cancellation](https://docs.temporal.io/develop/typescript/cancellation)).

| Activity | Use case | Arguments → result | Start-to-close / heartbeat | Idempotency | Recorded at source | Attempts |
|-|-|-|-|-|-|-|
| `claimCodingTask` | `claim-coding-task.ts` (`CLAIMS`) | `{ taskId, token, claim: "plan" \| "execute" \| "fix" \| "verify", fixPass? }` → `owned` \| `lost` with the status | 30 s / — | Conditional UPDATE from the claim's status and pass, stamping the token; `stale` at the target under its own token is `owned` | — | 3 |
| `checkExecutable` | `check-executable.ts` | `{ taskId, trigger }` → `{ session: "resume" \| "fix" }` | 30 s / — | Read | An invariant miss fails the stream and throws non-retryable `invariant` with the detail `{ kind: "invariant", missing: "plan_approved_at" \| "session_id" \| "worktree_assignment" }`, outside the failure path | 3 |
| `checkTaskCredentials` | `check-task-credentials.ts` | `{ taskId, token, scope? }` → `present` \| `RunExit` | 30 s / — | Read, then the owned write | `credentials_unavailable`: the Claude token (plan, execute's create path); with `scope: "verify"`, the remote URL's owner and repo and the GitHub identity as well as the Claude token, which no verify session uses | 3 |
| `allocateTaskWorktree` | `allocate-task-worktree.ts` | `{ taskId, token }` → `allocated` \| `RunExit` | 15 min / 1 min | The persisted assignment and `baseSha`; the [adopt check](#worktree-teardown-confirmed). A cancel kills the clone and checkout | — | 1 |
| `ensureTaskImage` | `ensure-task-image.ts` | `{ taskId }` → — | 30 min / 1 min | Pulls if absent; a cancel aborts the pull | — | 1 |
| `tryResumeTaskSandbox` | `task-sandbox.ts` | `{ taskId }` → `SandboxSessionState \| null` | 1 min / — | Read; only a container this process started | — | 3 |
| `createTaskSandbox` | `create-task-sandbox.ts` | `{ taskId, token, phase }` → `SandboxSessionState` \| `RunExit` | 5 min / — | Once the run reads itself the owner (`confirmOwned`), removes the task's containers (`deleteByTaskId`) and creates one only once they are confirmed gone; a run that lost the task removes nothing. Labelled with the task. Writes `container_id` (plan, execute) and the usage block (execute) under the token in the same activity. Verify's `stage` creates the scratch directory anew; its `publish` removes it, writes the askpass dir after the removal, which wipes it, and mounts it by task id ([Tests without credentials](#tests-without-credentials-confirmed)). `verify`, scheduled only by a run opened before the three sessions, creates nothing and fails the task. The askpass write and the create are fenced ([Late attempts](#late-attempts)) | `sandbox_not_released` when the removal is refused or unconfirmed, and for `verify`; `credentials_unavailable` when the Claude token (plan, execute) or the GitHub identity (`publish`) is gone | 1 |
| `runPlanSession` | `plan-session.ts` | `{ taskId, token }` → `completed` \| `RunExit` | 35 min / 1 min | Attaches to the task's live container if this process started it (`tryResumeByTaskId`); otherwise removes the task's containers (`deleteByTaskId`) and creates one as `createTaskSandbox` does. Writes `session_id`, then `plan`, under the token | `cli_exit_error`, `usage_limited`, `no_plan_produced`; `sandbox_not_released` when the removal is refused or unconfirmed; `credentials_unavailable` when the Claude token is gone | 1 |
| `parkPlan` | `plan-gate-stage.ts` | `{ taskId, token }` → `parked` \| `RunExit` | 30 s / — | Reads the profile's mode, then the plan hand-off's transaction; `approvedAt` minted in it, or an existing stamp's reused (`planGateEmission`). `awaiting_approval` under its own token, or a later status under a successor's, is its own earlier commit, kept whatever the profile's mode reads by then; it wakes the relay again | — | 5 |
| `notifyPlanFinalized` | `plan-gate-stage.ts` | `{ taskId }` → — | 30 s / — | Reads the plan and its approval stamp from the row: a stamped plan shows no keyboard; after the hand-off, logged | — | 1 |
| `runExecuteSession` | `execute-session.ts` | `{ taskId, token, state, session, fixPass }` → `{ tokens: { input, output } \| null }`, the session's own counts \| `RunExit` | 35 min / 1 min | Runs only in the run's own container, live in this process (`tryResumeByTaskId` naming `state`'s container). Usage set, or added keyed by the pass, under the token | `cli_exit_error`, `usage_limited`; `sandbox_not_released` when the container is gone or another instance started it | 1 |
| `handOffToVerify` | `execute-outcomes.ts` | `{ taskId, token, fixPass }` → `handed_off` \| `RunExit` | 2 min / — | Reads the run's ownership first (`confirmOwned`), so a run that lost the task removes nothing; then removes the task's containers through their rows (`deleteByTaskId`), then one transaction: the hand-off, `deleted_at` when the removal was confirmed, and `cli-done` owed. An unconfirmed removal is logged and leaves the row for the reaper | — | 1 |
| `readHandOff` | `execute-outcomes.ts` | `{ taskId, token, fixPass }` → `handed_off` \| `ended` \| `moved` | 30 s / — | Read: after a lost hand-off result, from one read of the row, whether the hand-off committed and, if not, where the task went ([The workflows](#the-workflows) → `exit`); a retry reads afresh, each read self-consistent | — | 3 |
| `readVerifyHandOff` | `verify-outcomes.ts` | `{ taskId, token, fixPass, handOff: "pending_fix" \| "pushed" \| "pr_open" }` → `handed_off` \| `ended` \| `moved` | 30 s / — | Read: as `readHandOff`, for verify's hand-back, its `markPushed` and its PR record | — | 3 |
| `readVerifyTimeout` | `verify-stage.ts` | `{ taskId }` → seconds | 30 s / — | Read | — | 3 |
| `stageTree` | `stage-tree.ts` | `{ taskId, token, state, fixPass, retryInSeconds? }` → `{ sha }` \| `hand_back` \| `unavailable` \| `RunExit` | 30 min / 1 min | Commits a dirty worktree unsigned, so a repeat would find it clean at the same sha; the checkout goes to an emptied directory | `stage_failed`, `install_failed`, `install_unavailable`; `sandbox_not_released` as for `runVerify` | 1 |
| `runVerify` | `verify-stage.ts` | `{ taskId, token, state, timeoutSeconds, fixPass? }` → `passed` \| `hand_back` \| `RunExit` | the repo's `verify_timeout_seconds` + 5 min / 1 min; the proxy is built from `readVerifyTimeout`'s result, and the suite runs under the same `timeoutSeconds` | One transaction: `verify_output`, and on a failing verdict `verify_findings`, or with no pass left (or no `fixPass`, a run opened before the hand-back) the failure | `verify_failed`, `verify_timed_out`; `sandbox_not_released` when `state` is not the run's live container | 1 |
| `publishTree` | `publish-tree.ts` | `{ taskId, token, state, stagedSha }` → `{ branchSha }` \| `RunExit` | 25 min / 1 min | Writes `published_commit` under the token after the push. A repeat would sign another commit over the same tree, so it has one attempt | `branch_conflict`, `auth_failed`, `push_failed`; `credentials_unavailable` when the GitHub identity is gone; `sandbox_not_released` as for `runVerify` | 1 |
| `commitAndPush` | `verify-publish.ts` | `{ taskId, token, state }` → `RunExit` | 10 min / 1 min | Registered for the replay of a run opened before the three sessions; it runs nothing | `sandbox_not_released` | 1 |
| `releaseVerifySandbox` | `presubmit-hand-back.ts` | `{ taskId, token }` → `released` \| `RunExit` | 2 min / — | Fenced before the removal and again before the askpass dir's release ([Late attempts](#late-attempts)); removes the task's containers through their rows (`deleteByTaskId`); `left` removes nothing. One attempt: the removal goes by the task's label, so a stalled attempt must not outlive a retry that lets the run hand the task on | A failed removal is logged and left to the next create or the reaper; it does not fail the task | 1 |
| `runPresubmit` | `presubmit-stage.ts` | `{ taskId, token, fixPass, branchSha }` → `proceed` \| `fail` \| `hand_back` | 6 min / 1 min: `REGISTER_TIMEOUT_MS` bounds the fetch and the dry run together | The verdict keyed by token and pass, first write winning (`setTaskPresubmitVerdict`): an attempt that finds its run's verdict for the pass decides from it, with no second dry run, and one whose write loses to an overlapping attempt's returns the stored verdict's decision. Each attempt fetches into its own scratch ref, named by task, run, pass and attempt | `credentials_unavailable` when the GitHub identity is gone | 3 |
| `handBackForFix` | `presubmit-hand-back.ts` | `{ taskId, token, fixPass }` → `handed_off` \| `RunExit` | 30 s / — | The hand-off's transaction (`transitionTaskPendingFix`). A count past the run's pass is its own earlier commit, unless the task ended under its token | — | 5 |
| `failPresubmit` | `presubmit-hand-back.ts` | `{ taskId, token }` → `RunExit` | 30 s / — | The failure built from the row's verdict | `presubmit_refused`, `presubmit_stale_base` | 1 |
| `markPushed` | `verify-publish.ts` | `{ taskId, token }` → `advanced` \| `RunExit` | 30 s / — | `verifying → pushed`; `pushed` under its own token is its own earlier commit. A result lost on the last attempt is resolved by `readVerifyHandOff` (`pushed`), which goes on to the PR | — | 5 |
| `openPullRequest` | `open-pr.ts` | `{ taskId, token, branchSha }` → `{ prNumber }` \| `RunExit` | 2 min / — | Before creating, and after a failed create (a timeout, a 5xx, a 422, but not a refused credential), adopts an open PR from the configured repository's task branch into its default branch whose head is `branchSha`. Each request ends at 25 s or at the activity's cancellation, and a response whose body is not the pull request or list GitHub sends counts as a failed request. The create is fenced ([Late attempts](#late-attempts)). Reads the goal, plan and verify output from the row | `pr_auth_failed`, `pr_validation_failed`, `pr_open_failed`; `credentials_unavailable` when the GitHub identity is gone | 1 |
| `recordPrOpened` | `verify-publish.ts` | `{ taskId, token, prNumber, branchSha }` → `advanced` \| `RunExit` | 3 min, all attempts together / — | Fetches the PR by number, each request ending at 25 s or at the activity's cancellation, retrying the read in place on a network error, a 5xx, a 429, a request past its deadline or a body that is not a pull request. A read that still fails, or a head other than `branchSha`, fails the task. Otherwise one transaction: `attachTaskPr`, guarded on the status and an empty `pr_metadata`, not the token; on `attached` or `already`, `pushed → pr_open` with `pr-opened-<taskId>` under the token; on `conflict`, the failure. A failure is `failTaskIfOwned`, emitting only `task-failed`. An attempt that finds the task `pr_open` or `failed` under its own token returns that outcome before it asks GitHub. It can fail the task, so its attempts never overlap: `scheduleToCloseTimeout` equals `startToCloseTimeout`, so one that times out is the last, and only one that reported its end is retried. An aborted one throws its signal's reason and starts no write: a worker shutdown is retried, and a cancel or a timeout ends in the exit's `run_terminated` | `pr_open_failed`: `PR #<n> could not be read: <error>` (`pr_auth_failed` for a 401, or a 403 that is no rate limit), `PR #<n> head <sha> is not the published <sha>`, or `PR #<held> is attached; #<n> not recorded`; `credentials_unavailable` when the GitHub identity is gone | 5 |
| `recordRunFailure` | `record-run-failure.ts` | `{ taskId, token, cause }` → `RunExit` | 30 s / — | `failTaskIfOwned` | [Failure exits](#failure-exits-and-cleanup) | 3 |
| `releaseTaskSandbox` | `task-sandbox.ts` | `{ taskId, token }` → `removed` \| `unconfirmed` | 2 min / — | The release removes every container the task's rows name and reports whether none is left; the supervisor inserts a container's row before it starts it, so every container that can run an exec has a row; a container created without one never started, and the reaper's orphan pass removes it. `sandbox.deleted_at` is written only on `removed`, and only while the token is the row's claimant (`setTaskSandboxDeletedAt`), so a run another has taken the task from stamps nothing | Logged | 3 |
| `teardownTaskWorktree` | `teardown.ts` (`safeTeardownWorktree`) | `{ taskId }` → the teardown kind, never its `reason` text | 30 min / 1 min | Re-derives from the tree and the remote. It takes no cancellation: it runs only in the exit's non-cancellable scope, where the signal fires only at its own timeout or at a worker shutdown, when the process is about to end it anyway, and a salvage cut mid-push saves nothing a retry wouldn't | The salvage never throws; a failed read of the task does, and is retried | 3 |
| `reconcileTaskPr` | `reconcile-task-pr.ts` | `{ taskId }` → `{ prNumber: number \| null }` | 2 min / — | Lists open PRs from the task's branch into the default branch, the request ending at 25 s or at the activity's cancellation; `attachTaskPr` for one. A skill draft's PR is matched at its published commit, then closed ([Closing a PR](#closing-a-pr-confirmed)) | Logged; an `unreachable` close throws | 3 |
| `notifyCodingStream` | `notify-coding-stream.ts` | `{ taskId, phase, notice: "failed" \| "ended" }`, or `{ taskId, phase: "execute", notice: "handed_off", tokens }` → — | 30 s / — | Builds the message from the row; the handed-off banner shows the session's own tokens from `runExecuteSession`, not the row's, which sums a fix pass's into the task's | Logged | 3 |

### The workflows

Each workflow's state is a discriminated union on `phase`, beside the `SandboxSessionState` it holds; `exiting` also carries the exit's cause.

| Workflow | Phases |
|-|-|
| plan | `claiming`, `checking_credentials`, `allocating`, `pulling_image`, `creating_sandbox`, `planning`, `parking`, `notifying`, `exiting` |
| execute | `claiming`, `checking`, `resuming`, `checking_credentials`, `pulling_image`, `creating_sandbox`, `executing`, `handing_off`, `notifying`, `exiting` |
| verify | `claiming`, `reading_timeout`, `checking_credentials`, `pulling_image`, `creating_sandbox`, `staging`, `awaiting_install`, `verifying`, `publishing`, `releasing`, `presubmit`, `handing_back`, `failing_presubmit`, `marking_pushed`, `opening_pr`, `recording_pr`, `exiting`; and `pushing`, in a run of the old order ([Versioning and backfill](#versioning-and-backfill)) |

```text
plan:    claim ─lost→ skipped
         credentials → allocate → image → create sandbox → plan session → park
         ── hand-off committed ── notify finalized
execute: claim ─lost→ skipped
         check executable (outside the failure path)
         [resume] try resume ─hit→ session
         credentials → image → create sandbox → session → hand off to verify
         ── hand-off committed ── notify handed_off
verify:  claim ─lost→ skipped
         read timeout → credentials → image
         → create sandbox (stage) → stage tree
         → create sandbox (suite) → run verify
             ─hand_back→ release verify sandbox → hand back for fix  ── hand-off committed
         (stage tree ─hand_back→ the same; ─unavailable→ release, wait, image, create stage again)
         → create sandbox (publish) → publish tree
         → release verify sandbox → presubmit
             ─fail→ fail presubmit → exit
             ─hand_back→ hand back for fix         ── hand-off committed
             ─proceed→ mark pushed → open PR → record PR opened
every RunExit, and every failure the catch maps → exit
```

`exit` runs, in order:

| Arrives as | Steps |
|-|-|
| `recorded`, `ours`, `left` ended | `releaseTaskSandbox` (the task's containers through their rows, stamped under the run's token); `teardownTaskWorktree`, unless the run has no assignment yet, the release is `unconfirmed`, or [the lost activity was host-side](#failure-exits-and-cleanup); `reconcileTaskPr` from `marking_pushed` on (verify); `notifyCodingStream` (`failed`, or `ended`; plan and execute) |
| `left` moved | Nothing; from `parking` at `awaiting_approval` (the hand-off committed and its result was lost), `notifyPlanFinalized`, so the keyboard is owed as on the forward path; from `handing_off`, `readHandOff` first |
| `left` from `handing_off` | `readHandOff`, whose one read decides both the evidence and the disposition; the `left` the failure write read is not used, since a Cancel may land between the two reads. `handed_off` (the row is at `pending_verify` or downstream of it, at a later pass's `executing`, or terminal under a successor's claim): `notifyCodingStream` with `handed_off`, nothing released or torn down, and the run returns `pending_verify`. `ended` or `moved`: as `left` ended or moved. A task cancelled or failed at `pending_verify` before verify claimed it still names this run's token, so reads `ended` and gets this run's cleanup, which no other run would do |
| `left` from verify's `handing_back` or `recording_pr` | `readVerifyHandOff` for the write the run was making, from one read of the row as `readHandOff`. `handed_off` (`pending_fix`, which only this pass's hand-back reaches once the run claimed, a later pass's run, or a successor's terminal row; or `pr_open` under the run's token): nothing released or torn down, and the run returns `pending_fix` or `pr_open`. `ended` or `moved`: as `left` ended or moved |

Each workflow returns `awaiting_approval`, `pending_verify`, `pr_open`, `pending_fix`, `failed`, `ended` or `skipped`, so a run the lane counts `ran` ended through its designed channel.

### Failure exits and cleanup

The forward path sits in one `try`, whose `catch` is the designed failure channel; it maps the failure to a cause and the phase it left from, and the exit runs once, outside it, so an exit activity's failure is never taken for a forward one ([temporal.md](../.agents/rules/temporal.md) → Errors):

| What reached the catch | Exit |
|-|-|
| An `ActivityFailure` typed `recorded_at_source` | Its `exit`, read with `readActivityFailure` |
| An `ActivityFailure` caused by a `TimeoutFailure`, or by the failure a worker shutdown marks on an activity that accepted its cancel (the SDK marks the task failed, not cancelled: [Worker.shutdown](https://typescript.temporal.io/api/classes/worker.Worker#shutdown); the cause is an `ApplicationFailure` typed `WorkerShutdown`, pinned by `coding-shutdown.integration.test.ts`) | `recordRunFailure` with `{ kind: "lost", activity }`: `run_terminated`, the detail a fixed text naming the activity |
| Any other `ActivityFailure` (an untyped throw) | `recordRunFailure` with `{ kind: "failed", activity, type }`: `unexpected_error` |
| The workflow's own cancellation (`CancellationScope.current().consideredCancelled`) | `recordRunFailure` with `{ kind: "cancelled" }`: `run_terminated`; the exit; the rethrow. A cancel that arrives with a mapped failure, or while the exit runs, also ends the run cancelled once the exit returns. One that arrives during the hand-off ends it cancelled once `notifyPlanFinalized`, in its own non-cancellable scope, has sent the plan |

Whether the workflow itself is cancelled is read from its scope, since `isCancellation(error)` is also true of an `ActivityFailure` whose cause is a `CancelledFailure`. It is false of an activity a worker shutdown stopped, whose cause is the `ApplicationFailure` typed `WorkerShutdown`; `wasLost` (`run-workflow.ts`) matches that type ([cancellation scopes](https://docs.temporal.io/develop/typescript/workflows/cancellation-scopes); [CancellationScope](https://typescript.temporal.io/api/classes/workflow.CancellationScope)).

**One non-cancellable scope.** `recordRunFailure` and the exit run in one `CancellationScope.nonCancellable`: a cancelled scope can't schedule activities, and a non-cancellable one is never considered cancelled ([cancellation scopes](https://docs.temporal.io/develop/typescript/workflows/cancellation-scopes)). The exit sends nothing: the announcement is owed with the failure, so an unreachable publisher can't hold cleanup.

**Quiescence before destruction.** A timed-out activity may still run in a stalled process, and an exec handle can settle before its container lets go, so the exit removes the task's containers through their rows, and tears the worktree down only when `releaseTaskSandbox` reports none left: `deleteByTaskId` resolves only once each container is confirmed gone, one another path is still removing included, and a container not confirmed in 20 s keeps its live row, so a retried release finds it again ([sandbox.md → Lifecycle](sandbox.md#lifecycle-confirmed)); that ends every exec in them (CLI, suite, push). `unconfirmed` keeps the tree (a kept tree, [Worktree teardown](#worktree-teardown-confirmed)), as does a lost `allocateTaskWorktree`, host-side work the exit can't stop; both log the task. A lost `runPresubmit` leaves only its scratch ref, which is inert. A container created after the sweep goes to the reaper's TTL pass.

**GitHub.** A push of the task's branch at one sha is idempotent upstream: a repeat is a fix pass pushing a descendant, and the teardown's salvage reads the remote. A PR create is not, so `openPullRequest` adopts only an open PR from the configured repository's task branch into the default branch at the published sha, the revision verify passed. `reconcileTaskPr`, on a row that is `failed` or `cancelled`, attaches an open PR from that branch into the default branch, whatever its sha but for [a skill draft's](#closing-a-pr-confirmed), and advances nothing. `attachTaskPr(tx, id, metadata)` is the one write outside ownership: `SET pr_metadata WHERE status IN ('pushed', 'pr_open', 'failed', 'cancelled') AND pr_metadata IS NULL`, returning `attached`; when it sets nothing, one read of the row returns `already` (the same PR), `conflict` (another PR, logged, never overwritten) or `not_attachable` (no row, or a status before the push). Its writers are `recordPrOpened`, the exit's `reconcileTaskPr` and the cutover re-arm.

**An exhausted exit activity** fails the workflow, and [the lane's report](#the-lanes-report) finishes the task. Verify releases its sandbox as a forward activity after the push.

### Late attempts

A timed-out attempt can still be running when the workflow has moved to its exit, and the exit's cleanup can finish before it acts. An activity whose effect no guarded write covers fences it (`fenceEffect`): immediately before the effect it rereads ownership under the run's token, which a failed, cancelled or handed-on task no longer satisfies, and stops when the activity's cancellation signal has fired. Each fenced activity heartbeats, since the signal fires on a timeout only once a heartbeat learns of it, at most the SDK's heartbeat throttle (30 s) after the server timed the attempt out. A refused fence is the run's `left` exit; a fired signal throws, and the worker discards the result.

| Late attempt | What it does | Window left |
|-|-|-|
| `createTaskSandbox` resumes after the exit cleaned up | The removal of the task's containers is fenced, so a late attempt removes nothing. For verify, the fence before the askpass write refuses, so nothing is written. Past that fence, the dir is written, then fenced again after every load, immediately before the create, and after it. A refused fence removes the dir unless a successor holds the task (`moved`); a fired signal removes it regardless, since no path hands a task to a successor from a create that never returned: its run fails or is cancelled. The attempt removes the dir itself rather than leave it to the exit: an exit that finished before the attempt wrote it has already run its removals (the release's `deleteByTaskId`, the teardown's `finally`), the reaper's passes remove containers and never an askpass dir, and nothing else runs for a failed or cancelled task, so the PAT would stay on disk. A container created before the refusal is left to the reaper's TTL pass, since a removal goes by the task's label and could take the exit's salvage container | A stall between a fence and its effect. The askpass dir is one path per task, so the dir the attempt removes can be the one the exit's salvage wrote for its WIP push, which then fails `wip_push_failed_kept` and keeps the tree: a kept tree is recoverable, and a leaked PAT is not |
| `openPullRequest` with a lookup that hangs | Each request ends at 25 s or at the signal, and the activities' timeouts fit their requests (`github-budgets.ts`); the create is fenced, so a lookup that resolves after the task failed opens no PR | A create that GitHub accepts after the fence: the exit's `reconcileTaskPr`, if it runs later, attaches it; otherwise the PR stays untracked, and the operator closes it |
| `releaseVerifySandbox` resumes after the exit's release | The fence before the removal refuses, so it removes nothing; a second fence before the askpass release keeps the exit's salvage dir | A stall inside `deleteByTaskId` itself, which removes by the task's label: it can take the exit's salvage container. Closing it needs a removal scoped to the run's own containers, which `SandboxClient` does not offer |

### Sandbox, restarts and deploys

The container lives on the Docker daemon, independent of the process; `SandboxSessionState` in history names it. The plan's container stays up for execute (`tryResumeTaskSandbox`).

| Event | What happens |
|-|-|
| The process dies mid-activity | A heartbeating activity times out a minute after the last heartbeat the server received, a short one at its start-to-close ([activity timeouts](https://docs.temporal.io/develop/typescript/activities/timeouts)); the server can time out an activity a stalled process is still running. With no attempt left, the catch records `run_terminated` and the exit removes the containers first; a [hand-on write](#activities) runs again on the next worker, except `recordPrOpened`, which a killed worker ends. |
| A deploy mid-session | `serve` drains activities for 5 s (`shutdownGraceTime`), then cancels the rest ([WorkerOptions](https://typescript.temporal.io/api/interfaces/worker.WorkerOptions); [infrastructure.md → Shutdown](infrastructure.md#shutdown-confirmed)). A heartbeating activity aborts its exec on the signal and throws a `CancelledFailure`, which the SDK marks failed; one that doesn't acknowledge before the process exits times out. Either reads as lost: `run_terminated`; a resumed session is [not in this slice](#not-in-this-slice). |
| A deploy between activities | The workflow resumes from history on the new build. A change to a workflow's command order goes behind `patched()` ([versioning](https://docs.temporal.io/develop/typescript/workflows/versioning)). Boot's crash reconcile reaps the previous instance's containers in the background; `runPlanSession` and `runExecuteSession` never attach to one, and `createTaskSandbox` removes the task's containers before it creates its own. |
| A deploy with tasks parked | Nothing runs; the next trigger's run starts on the new build. |

A coding workflow issues a few dozen activities, far under the history limits, so none continues as new ([continue-as-new](https://docs.temporal.io/develop/typescript/workflows/continue-as-new)).

### Cancellation

A user's Cancel (the plan keyboard, `cogmo coding cancel`) is one write, `cancelTaskIfActive`; the row is the source of truth ([temporal.md](../.agents/rules/temporal.md) → Functions).

- **A parked task, or a job waiting in its lane**: the claim matches no row and the run returns `skipped`. `defineFunction` refuses `cancelOn` with `concurrency`, and nothing needs it.
- **A long activity running**: its watch aborts the exec within 10 s while reads succeed; a failed or slow read delays it. The activity returns `left` ended. An effect already in flight can land: a push stays on the remote, and `reconcileTaskPr` attaches a PR.
- **Between activities**: the next owned write returns `left` ended.
- **An operator's workflow cancel** reaches an activity only through a heartbeat, which the SDK may throttle ([cancellation](https://docs.temporal.io/develop/typescript/cancellation)); the call settles once the activity acknowledges or finishes, and the catch's own-cancellation row runs. A terminate runs no workflow code; [the lane's report](#the-lanes-report) records it.

### Concurrency

Each orchestrator has its own lane scope keyed on `taskId`, limit 1: `lane:coding-task-start:<taskId>`, `lane:coding-task-execute:<taskId>` (both execute functions), `lane:coding-task-verify:<taskId>`. No scope spans orchestrators. A lane holds its slot for a whole run ([orchestration-temporal.md → Semantic differences](orchestration-temporal.md#semantic-differences-from-inngest)); runs of different functions for one task are sequenced by [ownership](#ownership): a successor starts from its predecessor's hand-off, and the predecessor owns nothing after it.

### The lane's report

A coding run's workflow fails only when its designed channel couldn't run: an exit activity exhausted its attempts, a claim or `checkExecutable` failed before the `try`, the workflow was cancelled (after its cleanup) or terminated, or the lane threw. The lane reports each as `flow/function.failed` ([Lane](orchestration-temporal.md#lane)) with `childRunId` (the child's first execution's run id, absent when it never started) and the event id `failed:<jobId>@<childRunId>`, or `failed:<jobId>` without one: the report names the execution whose token the row holds, and a later execution of the same job id reports under its own id.

**What the consumer receives is closed.** `coding-task-run-failed` starts only for the four orchestrator functions, through `where` ([Surface](orchestration-temporal.md#surface)). Their triggers carry ids only, and each coding workflow turns any `TemporalFailure` that reaches its top, other than its own cancellation, into a non-retryable `ApplicationFailure` of type `coding_run_failed` with the one detail `{ kind: "coding_run_failed", phase }`; any other throw is a workflow-task failure, which stalls the run. So the report's `failure` is that, or null (a cancel, a terminate, a timeout). The workflow parses the report with `CodingRunReportSchema` and its failure with `CodingRunFailureSchema`; a failure that schema refuses is a producer's breach, logged at error, and the report is reconciled with `failure` as null. It reads `functionId`, `jobId`, `childRunId`, `reason`, the phase and the trigger's `taskId`, `fixPass` and `approvedAt`, and calls `reconcileCodingRun` (`agent/coding/reconcile-coding-run.ts`; 30 s, 4 attempts), which tries the rows below in order in one transaction, `task-failed-<taskId>` owed in it. A claim activity still running after its run ended commits against the trigger's row; under one snapshot that conflicts with the trigger arm's UPDATE (`40001`), and the transactor's retry reads the claimed row, which the token arm matches:

| The row | Write |
|-|-|
| The trigger's exact pending state, which the job never claimed: `queued` (start); `awaiting_approval` stamped at the trigger's `approvedAt` (execute); `pending_fix` at the trigger's pass (fix); `pending_verify` at the trigger's pass, 0 when absent (verify) | `failTaskAtTrigger`, one conditional UPDATE on that state, with `run_terminated`, detail `"<functionId> run <jobId> ended: <reason>"` plus ` in <phase>` when known: no other run will take the task |
| A live status of that function, claimed by `<jobId>@<childRunId>` | `failTaskIfOwned` with the same failure |
| Anything else | Nothing: the run's exit recorded it, a successor holds the task, or a Cancel stands |

`reconcileCodingRun` exhausting its attempts fails `codingRunFailedWorkflow`, which logs `coding run failure unrecorded` at error with the task and job ids; the task stays where it was, holding its admission slot, until `cogmo coding cancel`.

### Telegram coding progress

`coding-progress` renders a task's progress through a channel action ([transport/adapters.md → Channel actions](transport/adapters.md#channel-actions)), the shape `pipeline-gate-prompt` has: the variant `follow_coding_task` (`platformAddress`, `taskId`), outcomes `following` and `follow_failed`. Its one activity, `followCodingTask({ taskId })` (`transport/coding-progress.ts`; 30 s, 3 attempts, idempotent per task and chat), loads the task's conversation and its active sessions and performs the action on each session's channel, returning `{ channelId, verdict }` per session; a task with no conversation returns none. A `no_channel` (the channel isn't running) or `unsupported` verdict is logged and that chat gets no progress.

The Telegram adapter's `act` keeps one subscriber per task and chat: a second `follow_coding_task` answers `following` and adds none. It subscribes on the registry first, then renders a snapshot of the row it reads after subscribing (status, plan, approval, failure label) through a loader its module holds. The renderer posts the plan once per task and chat, from the snapshot or the live finalized event, whichever arrives first, so a subscriber that starts after the plan finalized still shows it. A finalized event after the progress moved past the plan (a snapshot at `executing` or later, execute's events, a failure) is ignored, and the keyboard shows only while the row's gate is open: the snapshot's approval, and the event's `autoApproved`, which `notifyPlanFinalized` reads from the row's stamp. The goal and the plan reach the adapter through its loader, never through history.

### Cutover re-arm

Each orchestrator's PR adds the re-arm rows of the statuses it moves, in `agent/cutover/rearm-coding-tasks.ts` over `CodingStore.listTasksForCutover` (rows created before the cutover row), after the gate re-arm. The re-arm runs before the adapters start, so it acts on a channel only through a workflow the worker runs later. A parked task first gets the cleanup its Inngest predecessor ran after its hand-off. Every item uses its normal path's id, so a re-run lands once; the claims, conditional on status and pass, make each trigger safe. A failure write records `task-failed-<taskId>` owed, which the relay sends once the cutover is `done`. The steps run behind the handover's [fence](temporal-rebuild.md#the-steps): each transaction, dispatch, kill, container, network or volume removal and askpass release first checks that its row is still `rearming`. `deleteByTaskId` takes the fence and passes it to every step of the teardown, so a boot another has overtaken stops at its next effect. Residual: the one effect already past its check runs, and can take one object, or the askpass dir, of a run the other boot started.

| Status at the cutover | Re-arm | PR |
|-|-|-|
| `queued` | `coding/task/start`, `task-start-<taskId>`; with no coding sandbox configured, `failTaskIfNonTerminal` with `cutover_abandoned`, since no run could plan it | 2 |
| `planning` | `failTaskIfNonTerminal` with `cutover_abandoned` | 2 |
| `awaiting_approval`, unstamped, source `user` | `dispatcher.startRun` of `coding-progress` as `coding-progress:task-start-<taskId>` with the task's `coding/task/start` envelope: the worker runs it after the channels start, and the renderer posts the plan keyboard from the row | 2 |
| `awaiting_approval`, stamped; or unstamped with source `evolution`, `signal_pipeline` or `skill_draft` | `approvePlanIfPending` for the second, then `plan-approved-<taskId>`; with no coding sandbox configured, `cutover_abandoned` | 3 |
| `executing` | `cutover_abandoned` | 3 |
| `pending_fix` | Remove the task's containers through their rows (`deleteByTaskId`) and release its askpass dir, then `presubmit-refused` at the row's `presubmit_fix_passes`; a failed removal is logged, and the fix run's `createTaskSandbox` removes first. With no coding sandbox configured, `cutover_abandoned` | 3 |
| `pending_verify` | Remove the task's containers through their rows (`deleteByTaskId`) and release its askpass dir, stamping `deleted_at` under the parked row's claimant once none is left (no stamp when the removal is unconfirmed or the row names no claimant), then `cli-done` at the row's `presubmit_fix_passes`. With no coding sandbox configured, `cutover_abandoned` | 4 |
| `verifying` | The `pending_verify` row's removal, release and stamp, then `cutover_abandoned`; the tree stays on disk. With no coding sandbox configured, the askpass dir's release, then `cutover_abandoned` | 4 |
| `pushed` | `reconcileTaskPr`'s lookup and `attachTaskPr` on the `pushed` row, then the `pending_verify` row's removal, release and stamp, then `cutover_abandoned`; a re-run after a crash between them attaches again (`already`). The tree stays on disk. With no coding sandbox configured, the askpass dir is released and nothing removed | 4 |

A `pr_open` task whose `pr-opened` never reached the auto-register is in [the cutover residuals](orchestration-temporal.md#cutover-residuals) (the coding leaf row). Each trigger goes through the dispatcher on the Temporal client alone.

### Transitions the move changes

The status set and the [Task lifecycle](#task-lifecycle-confirmed)'s transitions stay. What changes is each edge's guard, who writes the failure edges, the hand-off's transaction, and one reason:

```mermaid
stateDiagram-v2
  state "owned by the run" as owned
  state "parked" as parked
  owned --> parked: the hand-off, with its successor's trigger
  owned --> failed: at source, recordingActivity, recordRunFailure, with task-failed
  owned --> failed: reconcileCodingRun (the lane's report)
  parked --> failed: reconcileCodingRun (a job that failed before its claim)
  owned --> failed: cutover_abandoned, the re-arm
```

| Transition | Writer | Guard | Writes |
|-|-|-|-|
| claim (`queued → planning`, `awaiting_approval → executing`, `pending_fix → executing`, `pending_verify → verifying`) | `claimCodingTask` | The from status and pass | `claimed_by_run_id` = the token |
| an advance, a hand-off | the forward activity | Status and token | The status; a hand-off's owed trigger; `verifying → pending_fix` clears the verify output |
| owned → `failed`, the activity's reason or `unexpected_error` | the activity, `recordingActivity` | `failTaskIfOwned`, the run's token | Reason, masked detail, `task-failed` owed |
| owned → `failed`, `run_terminated` | `recordRunFailure` | `failTaskIfOwned`, the run's token | A fixed detail naming the activity; `task-failed` owed |
| owned or parked → `failed`, `run_terminated` | `reconcileCodingRun` | The report's exact token and the function's live statuses, or the trigger's exact pending state (`failTaskAtTrigger`) | Function, job, reason and phase; `task-failed` owed |
| `pr_metadata` attached | `attachTaskPr` | The statuses its CHECK allows; null or the same PR number | `pr_metadata` |
| `planning`, `executing`, `verifying`, `pushed` → `failed`, `cutover_abandoned`; with no coding sandbox, also `queued`, an approved `awaiting_approval`, `pending_fix` and `pending_verify` | the coding re-arm | `failTaskIfNonTerminal` | Detail null; `task-failed` owed |

`cutover_abandoned` and `sandbox_not_released` join `coding_task_failure_reason` in one migration, in PR 2, and the `coding/task/failed` schema's reason enum, the failure labels and the announcer's table with them; no CHECK names it ([architecture-rules.md](../.agents/rules/architecture-rules.md)). `verify_output` and `chk_coding_tasks_verify_output_with_verify` land in one migration in PR 4, with a row in [Per-state data](#per-state-data-confirmed). The `claimed_by_run_id` comment names the token.

### Failure modes

| Crash point or race | State left | Why safe, or the residual |
|-|-|-|
| An activity commits, then its result is lost | Its write committed | A hand-on write's next attempt finds the commit and returns its outcome, so the run goes on, the event owed once. When none follows, `readVerifyHandOff` finds `markPushed`'s commit, and the run goes on, or `recordPrOpened`'s, and the run ends `pr_open`. Otherwise `recordRunFailure` fails the task, or reads `ours` when the lost write was the failure. A hand-off already committed reads `left`, moved or ended: the exit's `readHandOff` finds it committed from the row (the status, the claimant, the pass), sends the handed-off notice and releases nothing; the successor's trigger is owed (`parkPlan`'s own case is below). A claim lost this way fails before the `try`, and the report's token arm fails the task. **Residual:** a task failed for a forward write that landed; the user re-delegates. |
| A session, suite or push when the process dies | Owned, the container maybe running | Heartbeat timeout; `run_terminated`; the exit removes the containers, which stops their execs, then tears the tree down. |
| `allocateTaskWorktree` lost | Owned | `run_terminated`; containers removed; the tree is kept, since host-side work may still run. **Residual:** a kept tree, or an allocation's `<path>.partial` clone, which stays if the allocation is killed outright or stopped after the clone's object copy (before that, git removes it when the cancel stops it), and which nothing sweeps. |
| Between two writes inside one activity (session id written, plan not) | Partial, owned | The exit fails the task. |
| A PR create whose response is lost | Owned | `openPullRequest` adopts the PR on its ambiguous failure; past that, the exit's `reconcileTaskPr` attaches it to the failed row. **Residual:** a create GitHub applies after both reads leaves an open PR from the task's branch, untracked; the operator closes it. |
| `attachTaskPr` finds another PR on the row, or the PR's head isn't the published sha | `failed: pr_open_failed` | `recordPrOpened` advances nothing and sends no `pr-opened`. On a conflict the row keeps the PR it held; on a head mismatch the exit's `reconcileTaskPr` attaches the PR to the failed row, but leaves [a skill draft's](#closing-a-pr-confirmed) alone. |
| GitHub is unreachable during the cutover's `pushed` attach | `failed: cutover_abandoned` | The lookup's failure is logged and the task fails. **Residual:** a PR it opened stays untracked; the operator closes it. |
| A push the remote applies after the exit's salvage | `failed` | **Residual:** the task's branch stays on the remote, untracked; a re-delegation uses a new branch. |
| An activity throws | `failed: unexpected_error` | Recorded at source with its announcement, then the exit. |
| A hand-on write throws before it commits (a dropped connection) | Owned | The next attempt makes the same write. Out of attempts, `failed: unexpected_error` by `recordRunFailure`, then the exit; with the database still down, as when the failure write itself fails. |
| Cancel between two attempts of a hand-on write | `cancelled`, `pr_metadata` set if `recordPrOpened` read the PR | The next attempt reads `left` ended, and the exit reclaims. It returns its earlier commit's success in two cases: a successor already holds the task and sees the Cancel itself, or the commit was `pr_open`, which is terminal and refuses the Cancel. |
| An attempt of a hand-on write outlives its timeout and the next one runs | One move | Both guard the move on the status and the token, so the second finds it made. The timed-out one's result is discarded. `recordPrOpened`, which can also fail the task, never has two attempts at once ([Activities](#activities)). |
| `recordPrOpened` times out, or its worker is killed | `pushed`; `pr_open`, or `failed` with the attempt's own reason, if it committed | No attempt follows, so a late write races only the exit, which starts once the 3 min are up. A `pr_open` stands, found by `readVerifyHandOff`. From `pushed`, `failed: run_terminated`, and `reconcileTaskPr` attaches the PR if its lookup finds it. **Residual:** the task fails with its PR open; the user takes the PR from there. |
| A timed-out `checkTaskCredentials` that found a credential missing writes its failure after a later attempt found it present | `failed: credentials_unavailable` | The run's next owned write or fence reads the task ended, and the exit reclaims. **Residual:** the user re-delegates. |
| The failure write itself fails (database down) | Owned | `recordRunFailure`'s 3 attempts, then the workflow fails, the report, and `reconcileCodingRun`'s 4. **Residual:** past those, `codingRunFailedWorkflow` logs `coding run failure unrecorded`; the task stays owned, holding its admission slot, until `cogmo coding cancel`. No exit runs either way: the containers go to the reaper's TTL pass and the tree stays. |
| A claim or `checkExecutable` fails before the `try` | `failed: run_terminated`, by the report | No exit runs. **Residual:** the containers go to the reaper's TTL pass and the tree stays. |
| A terminated run's claim activity commits while the report reconciles | `failed: run_terminated`, by the report | One transaction: the claim conflicts with the trigger arm's write, and the retry's token arm fails the claimed row ([The lane's report](#the-lanes-report)). |
| A restart between `createTaskSandbox` and `runExecuteSession`, or while a task waits for approval | `failed: sandbox_not_released`, or the create path | `runExecuteSession` runs only in the container its run created or resumed, live in this process; one the previous instance started fails the task `sandbox_not_released`, and the exit's release removes it. A run that hasn't created one yet misses `tryResumeTaskSandbox` and creates one, removing the task's containers first. |
| A restart between `createTaskSandbox` and `runPlanSession` | Owned | The container's row names the previous instance, so `runPlanSession` doesn't attach to it, even while boot's crash reconcile is still running or after it failed to remove it. It removes the task's containers and creates one only once they are confirmed gone; a removal the reconcile has in progress leaves the row live and is waited for, one 20-second deadline in all, not taken as done. A removal refused or unconfirmed fails the task `sandbox_not_released`, and the exit's release tries again. The home volume is unlabelled, so neither the reconcile nor the removal touches it. |
| A restart while a verify run holds a container | `failed: sandbox_not_released` | `stageTree`, `runVerify` and `publishTree` run only in the container their run created, live in this process; one the previous instance started fails the task `sandbox_not_released`, and the exit's release removes it. No exec runs in a container boot's crash reconcile is killing. |
| No coding sandbox is configured | Nothing new admitted: `delegate` refuses | The database-only activities (`claimCodingTask`, `checkExecutable`, `readHandOff`, `readVerifyHandOff`, `recordRunFailure`, `notifyCodingStream`, `reconcileCodingRun`), a `releaseTaskSandbox` that returns `removed`, and a `teardownTaskWorktree` that keeps the tree and returns `errored` are registered either way, so a run that starts fails its task at its first sandbox activity, its exit still sends the notice, and the report still reconciles; the cutover releases the askpass dir of a `queued`, approved, `pending_fix`, `pending_verify`, `verifying` or `pushed` task and abandons it ([Cutover re-arm](#cutover-re-arm)). |
| The exit's sandbox release is `unconfirmed` | `failed` or `cancelled`, tree kept | **Residual:** a kept tree; the container goes to the reaper's TTL pass. |
| An exit activity exhausts its attempts after the row is `failed` | `failed`, announced, tree maybe kept | The exit runs once; its failure fails the workflow. The announcement was owed with the failure; the report reads the row and writes nothing. A teardown that fails keeps the tree ([Worktree teardown](#worktree-teardown-confirmed)). |
| The result of `parkPlan`'s last attempt lost after it committed | `awaiting_approval` | The exit reads `left` moved from `parking` and sends `notifyPlanFinalized`, the keyboard as the row's stamp says; nothing is released. **Residual:** if a successor took the task and it has ended since, the exit reads that end as its own and removes the successor's containers. |
| The relay or Temporal is down after a hand-off or failure commits | Parked or `failed`, the event `pending` | The relay sends it once Temporal is back ([owed-events.md → Failure modes](owed-events.md#failure-modes)). |
| The dispatcher refuses a hand-off's owed trigger | Parked, the event `refused` | **Residual:** the task holds its admission slot until an operator runs `cogmo events owed retry` after a fix, or `cogmo coding cancel`; the `events:owed` check warns meanwhile. |
| A deploy mid-session | `failed: run_terminated` | [Sandbox, restarts and deploys](#sandbox-restarts-and-deploys). A deploy during `openPullRequest` ends the task `pr_open_failed` or `pr_validation_failed` instead, since its own abort reads as a failed request (`todo.md`). |
| A deploy with a run between activities | Unchanged | Replay; `patched()` for a command-order change. |
| Workflow-task failure (a bug, non-determinism) | The run stalled, its lane slot held | The server retries the task until a deploy fixes it ([Lane](orchestration-temporal.md#lane)). |
| A duplicate trigger, within retention | One run | The lane drops it while queued or running, the server refuses it after. |
| A duplicate trigger past retention, a relay's republish, or a re-arm of a hand-off already taken | `skipped` | The claim, before the `try`; the new execution's token differs from any old claimant's. |
| Two runs of one function for one task | One | The lane's limit 1, then the claim. |
| A predecessor fails after its hand-off | Parked or a successor's | Its failure write reads `left` moved; the report's token arm matches only the predecessor's own execution, and its trigger arm only the predecessor's own unclaimed trigger state. |
| A late report after its job id recurs past retention | The new execution's | The report carries the old run id, so neither arm matches the new token. |
| Cancel at a parked status, or with the job queued in its lane | `cancelled` | The claim skips. **Residual:** the tree stays on disk; nothing sweeps it. |
| Cancel during allocation, image pull, container create | `cancelled` | The next owned write returns `left` ended; the exit reclaims. |
| Cancel during a session, the suite, the push or the dry run | `cancelled` | The watch aborts the exec; `left` ended; the exit reclaims. A push that landed stays on the remote. |
| Cancel between `pushed` and `pr_open` | `cancelled`, `pr_metadata` set if the PR opened | `recordPrOpened` writes the metadata and its transition reads `left` ended; or the exit's `reconcileTaskPr` attaches it. `pr-opened` is not sent. |
| Cancel, then the session errors before the abort | `cancelled` | The at-source write reads `left` ended. |
| An operator cancels the workflow | `failed: run_terminated` | The activity acknowledges, the catch's own-cancellation row, the exit in `nonCancellable`, the rethrow; the report finds the row failed. |
| An operator terminates the workflow | `failed: run_terminated` | No workflow code runs; the report fails and announces the task. **Residual:** the containers go to the reaper's TTL pass and the tree stays. |
| An operator terminates a lane, with a job running or queued | Owned, or parked with its trigger relayed | A terminated lane reports nothing ([Lane](orchestration-temporal.md#lane)), and the relay settled the trigger when the lane accepted it. **Residual:** the task holds its slot until `cogmo coding cancel`. Only an operator terminates a lane: the lane continues as new carrying its queue, and a workflow-task failure stalls it rather than ending it. |
| An approval arrives twice | One execute run | `approvePlanIfPending` is atomic; the second tap records `plan-approved-<taskId>` with the stored stamp, which the lane, the server or past retention the claim drops. |
| An approval arrives after a Cancel or Revise | `cancelled` | An unstamped task returns `not_pending` and owes nothing. A stamped one returns `already_approved` and re-records the trigger; the execute claim loses on the cancelled row. |
| An approval arrives late (days) | `executing` | Nothing holds the task while it waits; `tryResumeTaskSandbox` misses and the create path runs. |
| `coding-progress` starts after the plan finalized | Keyboard shown | The snapshot renders it ([Telegram coding progress](#telegram-coding-progress)). Other progress events before the subscription are lost ([Progress stream](#progress-stream-confirmed)). |
| `followCodingTask` meets `no_channel` or exhausts its attempts | No keyboard for an unstamped `user` plan | **Residual:** the task waits in `awaiting_approval` until the user asks again or an operator cancels it. |
| A failure no live subscriber renders (`run_terminated` from the report, `cutover_abandoned`, any reason after a restart) | `failed`, its `coding/task/failed` sent | The announcer posts only a skills-repo task's failures: its pre-submit's, its install command's, and any after a fix pass ([Announcing](#skills-repo-pre-submit-confirmed)). On another repo that includes a fix session's own failure, since the task's progress ends with its first execute session. **Residual:** the user learns of it by asking ([Not in this slice](#not-in-this-slice)). |
| The process restarts while a task runs | Progress lost for that task | Subscribers are in process. |
| The process restarts while `parkPlan` runs or waits for its next attempt, or before the notice after it | `awaiting_approval` | The next worker parks the plan, but a channel follows a task only on `coding/task/start`, so `notifyPlanFinalized` publishes to no subscriber. **Residual:** an unstamped `user` plan shows no keyboard and holds its admission slot until `cogmo coding cancel`. |
| The cutover lands mid-run | Re-armed, or `cutover_abandoned` | [Cutover re-arm](#cutover-re-arm). **Residual:** an abandoned task's tree stays on the host. |

### Tests

| Tier | File | What it pins |
|-|-|-|
| Unit | `recording-activity.test.ts` | A throw records `unexpected_error` and throws `recorded_at_source` with an `exit` that `readActivityFailure` parses; on a row the run doesn't own, `left`; an aborted `cancellationSignal` rethrows the cancellation untouched; a failing write throws a plain `Error`. Red first: a use case that throws under bare `resultActivity`. |
| Unit (PGlite) | `store.test.ts` | `failTaskIfOwned`'s arms (`failed`, `ours`, `left` ended and moved, `not_found`); `failTaskAtTrigger` only at the exact pending state (a different stamp or pass writes nothing); `attachTaskPr`'s `attached`, `already` and `conflict`; an advance under another token is `stale`; `task-failed` owed in the failure's transaction and rolled back with it; `transitionTaskPendingFix` clears the verify output; `listTasksForCutover`. Red first: `failTaskIfNonTerminal` fails a successor's `verifying` row. |
| Unit | each use case over fake deps (`claim-coding-task`, `check-task-credentials`, `plan-session`, `plan-gate-stage`, `check-executable`, `create-task-sandbox`, `execute-session`, `execute-outcomes`, `stage-tree`, `verify-stage`, `publish-tree`, `verify-publish`, `presubmit-stage`, `presubmit-hand-back`, `verify-outcomes`, `open-pr`, `reconcile-task-pr`, `close-task-pr`, `fetch-task-tip`, `record-run-failure`, `reconcile-coding-run`) | Each outcome arm; text stays on the row; a hand-off and its owed trigger commit together; the container is removed before the hand-off; a failing suite owes `coding/task/failed` alone; `stageTree`, `runVerify` and `publishTree` refuse a container that is not the run's live one; `openPullRequest` adopts an existing PR before and after a failed create, a 422 included; `readVerifyHandOff` resolves a lost hand-back or PR record from one read; a claim under an old execution's token is `lost`. |
| Integration | `hand-on-retries.integration.test.ts` | The real hand-on writes and credentials gate on the file's database: a first attempt that fails before its commit, or commits and loses its result, still advances the task once with its event owed once; a write out of attempts fails the task `unexpected_error`, runs the exit and frees the lane; an operator's cancel during `recordPrOpened`'s read ends the task `run_terminated`. |
| Unit | `task-watch.test.ts` | Losing ownership aborts the exec within one poll; a failed read changes nothing; Temporal's abort throws a `CancelledFailure`, the watch's returns `left`. |
| Unit | `rearm-coding-tasks.test.ts` | The action per status, cleanup before a parked trigger; a second run lands on the same ids and fails nothing twice. |
| Unit | `bundle.test.ts`, `define.test.ts`, `task-functions.test.ts` | The workflow files bundle with no forbidden import; the execute functions share one scope and limit (`task-functions.test.ts`); `where` keeps a non-coding report from starting `coding-task-run-failed`; `CodingRunFailureSchema` refuses a failure other than `coding_run_failed` (`run-exit.test.ts`); the lane's report carries the child's run id and its id. |
| Unit, replay | `temporal/flow/replay.test.ts` | Histories `coding-task-start`, `coding-task-start-cancelled`, `coding-task-start-shutdown`, `coding-task-start-left`, `coding-task-start-kept-worktree`, `coding-task-start-lost-hand-off`, `coding-task-execute`, `coding-task-execute-fix`, `coding-task-execute-shutdown`, `coding-task-execute-lost-hand-off`, `coding-task-verify`, `coding-task-verify-hand-back`, `coding-task-verify-presubmit-failed`, `coding-task-verify-pr-failed`, `coding-task-verify-lost-push-mark`, `coding-task-verify-unrecorded-failure`, `coding-task-verify-sessions`, `coding-task-verify-publish-failed`, `coding-task-verify-suite-hand-back`, `coding-task-verify-install-hand-back`, `coding-task-verify-install-waits`, `coding-task-run-failed`, `coding-progress`, recorded with `RECORD=1` by the integration files below. |
| Integration | `plan.integration.test.ts`, `execute.integration.test.ts`, `verify.integration.test.ts` | With stubbed activities on the file's task queue: a lost claim; each `RunExit`; `left` moved touches nothing; an exhausted exit activity fails the run with one exit; a cancel during the exit or answered by a mapped failure ends it cancelled; the workflow's own cancel waits for the activity, runs `recordRunFailure` and the exit in `nonCancellable` and rethrows. |
| Integration | `verify-orchestrator.integration.test.ts` | The real verify activities through the flow harness, from `pending_verify`, against Gitea and a sandbox that runs the suite and git on the host: a passing suite ends `pr_open` with the branch pushed; a failing one with a fix pass left ends `pending_fix` with its output in `verify_findings` and nothing pushed; one with none left ends `failed: verify_failed`, pushes the WIP ref and removes the tree; a Cancel mid-suite stops it within the poll. Run with their peers ([testing.md](../.agents/rules/testing.md)). The Local-Docker flow from start to `pr_open` is a manual check. |
| Integration | `plan-no-sandbox.integration.test.ts` | On a worker registered as boot registers it with no coding sandbox, a plan run fails its task at its first sandbox activity and its exit still sends the notice. |
| Integration | `run-failed.integration.test.ts` | A terminated run fails its task `run_terminated` once; a job that failed before its claim fails its parked task; a predecessor's report leaves the successor's task alone. |
| Integration | `coding-shutdown.integration.test.ts` | A worker shut down mid-plan and mid-execute, and a second worker on the queue: the session's activity fails typed `WorkerShutdown`, the task ends `failed: run_terminated` once, its container and tree are removed, no second session starts, and the lane runs its next job. |
| Integration | `transport/coding-progress.integration.test.ts` | A redelivered start follows the task once. That a late follow renders the keyboard is `progress-subscriber.test.ts`'s, and `unsupported` the adapters' tests'. |

### Build order

Each PR moves what it names wholesale, deletes the Inngest version and adds the re-arm rows of what it moves. Train builds are never deployed, so no run crosses an engine move except at the cutover, which the re-arm covers.

| # | PR | Contains | Gates |
|-|-|-|-|
| 1 | `refactor(coding): pass an abort signal to the coding execs` | `signal` on `BackendCallContext`, the claude runners, `runVerifyStreaming`, `runCommitAndPush` and the dry run; no caller passes one yet | Unit files touched |
| 2 | `feat(coding): run the plan orchestrator on temporal` | `codingPlanWorkflow` and its activities; the run token, `failTaskIfOwned` and the `claimant` predicate; `recordingActivity` with the temporal.md rule; the watch; `coding/task/start`, `plan-approved` and `failed` in `OWED_EVENT_TYPES` (`start` with `admitCodingTask`, [owed-events.md → Rollout](owed-events.md#rollout) slice 4); `coding-task-run-failed`, `where` and the lane report's `childRunId`; `coding-progress`, `follow_coding_task` in `transport/types.ts` and [adapters.md](transport/adapters.md#channel-actions), Telegram's `act` and snapshot loader; `cutover_abandoned` in the enum, the event schema and the announcer's table; `failTaskAtTrigger`; the plan's re-arm rows; its histories | Unit; plan, progress and run-failed integration files with their peers |
| 3 | `feat(coding): run the execute orchestrator on temporal` | `codingExecuteWorkflow` with both functions, `handOffToVerify`, its activities and histories; the Approve tap records `plan-approved`; `cli-done` and `presubmit-refused` owed; execute's re-arm rows | As above |
| 4 | `feat(coding): run the verify orchestrator on temporal` | `codingVerifyWorkflow`, its activities and histories; `verify_output` with its migration and CHECK; `pr-opened` owed, `prUrl` optional; `attachTaskPr`; verify's re-arm rows; `coding-task-reconcile`, the step forms and the Inngest replay tests deleted | As above; the Local-Docker flow |

Docs move with each PR.

### Rejected

- Leaving the suite's output out of the PR body: the PR loses its test evidence.
- Holding the output in a process-local memo: a restart between the suite and the PR loses it.
- Cancelling the run's workflow from `cancelCodingTask`: the cancel use case gains a Temporal client port, and the run records `run_terminated`, not the Cancel.
- Leaving a Cancel to the run's next owned write: a billed session runs on for up to 35 minutes.
- Failing every parked task at the cutover: the user re-delegates intact work.
- Re-arming parked tasks but not unstamped `user` plans: a plan whose keyboard never rendered waits for `cogmo coding cancel`.
- A second plan attempt after a deploy: it replans and bills a full plan.
- Filtering the lane's report inside the coding consumer: every laned function's trigger and failure details enter its history.
- A report event per laned function: a new event name for each.

### Not in this slice

- Resuming an execute session cut by a deploy or crash: a second attempt resumes the CLI session (`--resume`) from its session file, at the cost of the resumed session's tokens and a session that may repeat side effects.
- Announcing a failure no live subscriber renders: the announcer posting `run_terminated` and `cutover_abandoned` for any task with a conversation changes its `ANNOUNCED` table and repo filter, renders a notice for a task that failed before allocation, and needs every channel's `post_coding_failure` to render a non-skills task.
- One workflow per task waiting on an approval Update ([message passing](https://docs.temporal.io/develop/typescript/workflows/message-passing): an Update returns a verdict to the tapper and a validator can refuse it). It would replace `plan-approved` and the execute trigger, and hold a lane slot for days.
- More than one attempt for `handOffToVerify`: it removes containers by the task's label before its write, so a stalled attempt could take the container of the verify run a later attempt let start. Moving the removal out, as `releaseVerifySandbox` does for verify, would make its write a hand-on write.
- Retrying a throw out of `runPresubmit`: its verdict makes a repeat safe, but `recordingActivity` ends the run on a throw.
- Tearing down an abandoned task's tree at the cutover, and sweeping kept trees.
- Re-following progress after a restart.
- An integration test of a `TimeoutFailure` read as `run_terminated`, with the containers removed before the teardown: the activities' timeouts are the workflow's constants, so the harness can't shorten one, and the shortest is 30 s.

## Skills-repo pre-submit `[confirmed]`

A coding task on the skills repo ends in a PR that the auto-register deploys ([skills.md → Where the classifier runs](skills.md#where-the-classifier-runs)). A register refusal reaches the owner as a message after the task has ended, and never reaches the author. Register makes checks that the CLI's `.cogmo/verify` does not:

- on the server, with its TypeScript and grammar: the gates (size, syntax, entrypoint, dynamic code, effects), the classifier, the path rules (a skill's four files, in one skill directory), the Pyodide check, and ajv over the schemas;
- in skills-image sessions or the server's Pyodide child: Imports, CPython's compile, the schema import, and the skill's tests with no network interface and a 60 s cap ([skills.md → Register-time tests](skills.md#register-time-tests-confirmed-except-where-marked)), which `.cogmo/verify` runs with no network, but uncapped;
- the checks `.cogmo/verify` shares (ruff, the format check, pyrefly, the suppression rule), with the release's toolchain, which a branch cut before the latest toolchain commit does not carry.

The lockfile compile is not among them. `.cogmo/prepare` writes the lockfile with register's command and the toolchain's pinned `python-version`; only the package index moving between the two compiles makes them differ ([Residual](#residual)).

The pre-submit runs register's own checks as a dry run on the task's pushed tip, before the PR opens, and hands a refusal to a fresh execute session for a fix pass, at most twice per task. The checks are register's code, run on the commit register will read, so they match register by construction. Nothing is delivered into the sandbox: the CLI receives the findings as prompt text.

It applies to the repo named `skills`, which runs on the built-in sandbox. Once `coding_repos.connector_id` lands ([connectors.md](connectors.md)), `chk_coding_repos_skills_on_sandbox` (`name <> 'skills' OR connector_id IS NULL`) keeps that row off a connector, and its tasks copy the null. On any other repo the pre-submit passes at once.

**Alternatives.** A copy of register's checks shipped into the sandbox drifts from register: every check register adds must ship again, and the server-side checks need the server's code; a trial copy kept missing checks register makes (its path rules, a deleted skill, a stale lockfile). An endpoint the CLI calls from inside its loop needs a route from the sandbox to Cogmo, and a credential for it in a session that runs the repo's code. Resuming the same CLI session ties the fix to the session file on the task's home volume. A fresh execute session, seeded with the goal, the approved plan and the findings, needs none of that: the branch carries the work, and the size gate keeps a skill small enough for a fresh session to read.

### Placement

The `presubmit` stage runs in the verify workflow, between `publishTree` and `markPushed`:

```text
verify:  claim → credentials → stageTree → runVerify → publishTree → release → runPresubmit ──passed──▶ markPushed → openPullRequest
                                                                            │
                                                refused, not repeated, a pass left
                                                                            ▼
                                         pending_fix ──▶ execute: fix pass ──▶ pending_verify ──▶ verify
```

- **After the push.** Register reads commits: `locateSkill` diffs `main...tip` and reads the author's commits, and every later check reads blobs at the tip. That commit exists once `publishTree` makes it. Nothing earlier can be read the way register reads it. The host runs no git in a sandbox-written tree ([Worktree teardown](#worktree-teardown-confirmed)), and `SandboxSession` has no file read, so reading the tree through the sandbox would mean re-implementing register's git reads over a file list.
- **Register's read.** `runPresubmit` fetches the pushed branch from `remote_url` into the bare repo, as `autoRegisterSkill` does, under `refs/cogmo-presubmit/<task-id>-<run>-<fixPass>-<attempt>`, one flat ref per activity attempt, where `<run>` is the first 16 hex digits of the run token's SHA-256 (the token's `:` is not allowed in a ref name). No attempt, pass or run shares a ref, and none nests beneath another, so a ref an earlier build left at `refs/cogmo-presubmit/<task-id>` never blocks the fetch. That ref sits outside `refs/heads/`, so no `cogmo skills register --branch` can name it, and the activity deletes it when the dry run returns. The fetch reaches the PAT through `withGitAskpass` inside the activity. The dry run judges the fetched tip, the one the auto-register will fetch. A fetched sha other than `publishTree`'s, when something else pushed the branch, is `unavailable` (`branch_moved`): the PR names `publishTree`'s sha, and register will judge the other.
- **After `runVerify`**, so the dry run's sessions are spent only on a tip that passed `.cogmo/verify`, and a finding never competes with a red suite.
- **Before `markPushed`**, so a refused tip opens no PR and reaches no register.

### The dry run

`SkillRunner.checkRegister` runs `checkRegisterDryRun` ([skills.md → Where the classifier runs](skills.md#where-the-classifier-runs) → Dry run) with the runner's own deps: the sandbox client, lockfile compiler, capabilities and bare repo that register uses. It is register's steps 3 to 5 on a sha:

| Register step | In the dry run |
|-|-|
| 1. Lock | no: it is inside the deploy transaction |
| 2. Base, and the spec comparison, for a draft's register | both read-only: for a draft's task, a manifest that differs from the approved one is a `spec_drift` finding; a moved base is a `base_moved` verdict once drafts edit live skills |
| 3. Fast-forward | yes, read-only; `main` not an ancestor of the tip is `stale_base`, and the dry run stops there, as register does |
| 4. Read and classify | yes: host-side, no session. A `blocked` tier is a verdict, not a finding: the dry run goes on through step 5, and a refusal there wins over it, as register's would |
| 5. Lockfile, Pyodide, CPython checks, schemas, ajv | yes: sandbox sessions, and nothing of the deploy written |
| 6. No-op, 7. Pending | no: they are in the transaction, and a pending deploy is the owner's to resolve |
| 8. Writes | no |

It writes nothing that register's transaction or its post-commit steps write: no `skills` or `skill_deploys` row, no `update-ref`, no mirror push, no branch delete, no notification. Its writes are those of any register's checks: the venv its install session populates under the lockfile hash (which the real register then finds `.ready`), the wasm wheel cache, its sessions' own rows, and, where the egress proxy is on, its `skill_register_sessions` row ([With S10](#with-s10)).

```typescript
type RegisterDryRun =
  | { kind: "passed"; sha: string; riskTier: SkillRiskTier }   // auto, notify, approve
  | { kind: "blocked"; sha: string; reasons: readonly SkillRiskReason[] }   // joins with the blocked tier
  | { kind: "refused"; sha: string; findings: readonly string[] }  // register's terminal rejections, as RegisterResult.errors writes them
  | { kind: "stale_base"; sha: string; mainSha: string }
  | { kind: "unavailable"; sha: string; cause: RegisterPause; detail: string };
type RegisterPause =
  "registrar_unavailable" | "schema_import_unavailable" | "lockfile_transport";  // register's pausing rejections
// the stage adds three causes of its own, with a null sha where nothing was fetched: "fetch_failed", "branch_moved", "deadline"
// once drafts edit live skills, a draft's dry run adds (PresubmitVerdictSchema holds it already) | { kind: "base_moved"; sha: string; liveGitSha: string | null }
```

`blocked` arrives with the blocked tier ([skills.md → Risk tiers without a human](skills.md#risk-tiers-without-a-human)); until then the dry run never returns it. Each verdict maps to one transition, with its reason, in the [State machine](#state-machine) table.

**What register's code gains** (slice 1) `[confirmed]`. `prepareRegister` takes the tip's sha, and `registerSkill` resolves the branch first. `readManifestLockfile` returns the compile's error kind rather than a string. The rejection splits into terminal and pausing at the checks that know which: the gates' and the CPython runner's `registrar_unavailable`, the compile's `transport_failed`, and the schema import's `unavailable` variants. `registerSkill` flattens the rejection into `RegisterResult.errors`. `runPresubmit`'s signal joins the auto-register's 300 s deadline, the ownership watch and the activity's cancellation. The deadline's abort, a failed fetch and a moved branch map to `unavailable`; any other throw is a bug, which `recordingActivity` records as `unexpected_error`.

**Cost.** One dry run costs what one register's checks cost. The host gates take milliseconds. With a sandbox backend there is the check session. With dependencies there are also the lockfile compile and an install session, both reaching the package index, and on the wasm tier the Pyodide lookups. The container tier adds its schema-import session. A tip with a `test_skill.py` adds a test session, unless the skill has dependencies and the deployment no shared venv volume. That is one to five sessions. With no backend configured, register skips the compile and the checks, and so does the dry run.

### The fix pass

A `refused` verdict with a fix pass left moves the task to `pending_fix`, owing `coding/task/presubmit-refused` in the same transaction. That event starts `coding-task-execute-fix`, the execute workflow's second function. It claims `pending_fix → executing`, creates a fresh sandbox, and starts a fresh execute session (`claude -p`, no `--resume`, with [an author without a shell](#a-repo-whose-author-runs-no-code-confirmed)'s flags) with the `fix` prompt ([Skeleton](#skeleton)), through `CodingBackend.fix`. The branch holds the work. Then the execute tail runs: `handOffToVerify`, owing `cli-done` at the pass. The next verify run runs `runVerify`, pushes and dry-runs again. No plan gate applies, since the pass works inside the approved plan.

**The bound.** Two fix passes per task (`PRESUBMIT_FIX_PASSES`), so a task runs at most three execute sessions, three verify suites and three dry runs, then the real register. A refusal with no pass left fails the task `presubmit_refused`. So does a repeated refusal: a `refused` verdict that an earlier pass stored for the same tip sha under the same `releaseVersion`, since the same tip under the same release gets the same verdict. A flaky or slowed test suite is the exception, and the code makes none for it ([skills.md → Register-time tests](skills.md#register-time-tests-confirmed-except-where-marked) → Determinism). `runPresubmit` reports it without a dry run ([Activities](#activities)), and an unchanged tip under a new release gets a fresh dry run. Failing beats opening the PR: register would reach the same verdict, such a suite aside, after paying for its sessions again, and the PR would only be closed.

**The sandbox.** Every verify run releases its sandbox, its askpass dir and its scratch directory in `releaseVerifySandbox`: after the push and before the dry run, which needs none of them, and before a hand-back or an install wait when nothing was pushed; it removes the task's containers only once `confirmOwned` reads the row as the run's. So a hand-back owes the fix pass's trigger only after the release, which never removes the fix pass's container, though it carries the same task label. The fix pass never calls `tryResumeTaskSandbox`. It creates its sandbox through execute's create path: `checkTaskCredentials` (the Claude token), then `createTaskSandbox`, which removes the task's containers first. The container mounts the host tree, which holds the work and any commit verify made, and no askpass dir, as execute's does.

**Budgets.** `task_token_budget` is the task's, and prompt guidance only ([Self-verify clause](#self-verify-clause)). The fix prompt names the token budget left after the recorded usage. A fix pass adds its usage to the row's: `runExecuteSession` writes through `addTaskResourceUsage`, which sums tokens and cost in one UPDATE, while every other execute run writes through `setTaskResourceUsage`. The same UPDATE records the pass as `resource_usage.counted_fix_pass` and runs only while the recorded pass is below this one, so a repeat after a lost result adds nothing. Both writes carry the run's token.

**Announcing.** After the first execute session, nothing renders a failure: verify publishes nothing, and the registry released the execute stream at the first `execute_complete`. So a subscriber on `coding/task/failed` posts a skills-repo task's failure into its conversation when the reason is `presubmit_refused`, `presubmit_stale_base`, `install_failed` or `install_unavailable`, or when the task had a fix pass (`presubmit_fix_passes ≥ 1`), which covers a fix session's `cli_exit_error` and a `verify_failed` after a fix. It emits `coding/task/failure-notice` (`{ conversationId, taskId, reason }`), so a `skills/deploy/outcome` stays a register's deploy alone. `coding-failure-notice` (`transport/coding-failure-notice.ts`) posts it: its one activity, `postCodingFailureNotice` (1 min, 1 attempt), reads `failure_detail` and the branch, null when the task never pushed one, from the task row and performs a `post_coding_failure` channel action ([transport/adapters.md → Channel actions](transport/adapters.md#channel-actions)) on every active session of the conversation, several chats of one channel included. Telegram words it with `describeTaskFailure`. The result is `{ channelId, result }` per session, so the detail and branch stay out of history. A post that fails, or an attempt that dies, is not repeated: the message is lost, and the row keeps the reason and detail. For `presubmit_stale_base`, the notice names the pushed `cogmo/<taskId>` branch, so the owner can merge `main` into it and register it by hand. A task with a null `conversation_id` gets no notice. The subscriber, `coding-announce-task-failure`, runs once per task, as every `coding/task/failed` consumer does, and emits from its `announceTaskFailure` activity under id `failure-notice-<taskId>`, which names the notice's run, so a retry of that activity after a lost result posts nothing twice.

**Sizes.** The verdict on the row keeps the CPython runner's bound: the first 100 findings, each cut at 400 code points, then a count of the rest per check, where a skills-image tail past the 100 adds its own count and keeps its file. The fix prompt carries that list. `failure_detail`, and with it `coding/task/failed`, carries at most 8 KiB, as verify output does, cut at a finding boundary with a count of the rest. The chat post fits Telegram's 4096 characters the same way; any other failure a fix pass announces keeps its detail's end, where the output failed. `coding/task/presubmit-refused` carries no findings: the fix session reads them from the row.

### State machine

**Unit.** The `coding_tasks` row. A pass is its `presubmit_fix_passes`, the count of fix passes granted, from 0 to 2. Every claim, guard and id of a pass reads it.

**States.** `pending_fix` joins `coding_task_status`. It means the pre-submit refused, or the install command or the suite failed ([Tests without credentials](#state-machine-1)), and a fix pass is owed, with no run holding the task: an automatic transient, by the naming convention.

```text
verifying ──passed, blocked, unavailable──▶ pushed → pr_open
verifying ──refused, not repeated, a pass left──▶ pending_fix ──claimCodingTask──▶ executing → pending_verify → verifying
verifying ──refused otherwise──▶ failed: presubmit_refused
verifying ──stale_base──▶ failed: presubmit_stale_base
```

Every non-terminal status, `pending_fix` included, keeps its `→ failed` and `→ cancelled` edges. This table is the home of the pre-submit's transitions, and maps each verdict to one; the [Task lifecycle](#task-lifecycle-confirmed) table points here.

| Transition | Writer (activity) | Guard | Writes | Why |
|-|-|-|-|-|
| `verifying`, no status change | verify, `runPresubmit` | conditional on `verifying`; skipped when the row already holds this run's verdict for this pass, or a repeated refusal | `presubmit_verdict`, keyed by this run and pass | a re-run tells its own earlier write from an earlier pass's refusal by the key |
| `pending_verify → verifying` | verify, `claimCodingTask` | the verify claim, also matching `presubmit_fix_passes` to the trigger's `fixPass` | `claimed_by_run_id` | a trigger from an earlier pass loses here |
| `verifying → pushed` | verify, `markPushed` ([Task lifecycle](#task-lifecycle-confirmed)) | a `passed`, `blocked` or `unavailable` verdict, or `base_moved`, which the stage reads and nothing writes before drafts edit live skills | — | `base_moved` ends nothing here: the draft's register ends the draft ([skills.md → Coding failures](skills.md#coding-failures)). `blocked` is the owner's call: the author cannot fix a deployment that lacks enforcement, so register writes the `blocked` deploy row, and once the `blocked` tier ships the draft parks at `risk_blocked` for the owner's Override. `unavailable` is skipped, neither paused nor failed: `coding_tasks` has no pausing state, failing would end the task on an outage, and register runs the same checks again with its own pausing outcome |
| `verifying → pending_fix` | verify, `handBackForFix` | conditional on `verifying` under this run's token, on a `refused` verdict or `verify_findings` keyed to this run at pass `$n`, and on `presubmit_fix_passes = $n`, where `$n` is the trigger's `fixPass` and `$n < 2`; taken only when `runPresubmit`, `stageTree` or `runVerify` decided `hand_back`, so never for a repeated refusal | `presubmit_fix_passes = $n + 1`, `verify_output` cleared; `coding/task/presubmit-refused` follows only when it fires | [The fix pass](#the-fix-pass) |
| `pending_fix → executing` | execute, `claimCodingTask` at the fix pass | conditional on `pending_fix` and `presubmit_fix_passes` equal to the trigger's `fixPass` | `claimed_by_run_id` | — |
| `verifying → failed` | verify, `failPresubmit` | conditional on `verifying` under this run's token; a `refused` verdict that is repeated (keyed to an earlier pass, whose refusal of the same tip and release `runPresubmit` returned) or has no pass left, or `stale_base` | `presubmit_refused` with the findings, or `presubmit_stale_base` with both shas | `refused`: [The bound](#the-fix-pass). `stale_base`: register refuses the tip whatever the author changes, since `main` only moves forward. The fix is a merge of `main`, which Cogmo makes at an attempt's start (S9), and the sandbox's `origin/main` can lag the bare repo's. Failing here spares register's sessions and a PR, and S10 reads it as a new attempt |

Both claims match the pass, so a trigger from an earlier pass, redelivered or replayed, loses at its claim before any failure machinery. With the claim pinning the count, a count that differs at `handBackForFix` while the row is still this run's is an invariant violation, and the activity throws. Each refusal exit is conditional on `verifying` under the run's token, and a `stale` result is the run's `left`, bar its own earlier commit, which a repeat returns as its success; a result lost on the last attempt is resolved by `readVerifyHandOff` from one read of the row ([Failure exits and cleanup](#failure-exits-and-cleanup)).

**Per-state data.**

| Column | Shape | Written |
|-|-|-|
| `presubmit_fix_passes` | `SMALLINT NOT NULL DEFAULT 0` | The default is the start of every task's count, the one value an insert can mean, and it backfills the existing rows. Moved only by `handBackForFix`. `chk_coding_tasks_fix_passes_bound` holds it between 0 and 2, the bound `PRESUBMIT_FIX_PASSES` also holds, and the two change together |
| `presubmit_verdict` | `JSONB`, `PresubmitVerdictSchema`, checked by Zod on read and write (`jsonbZod`): the key, which is `runId` (the verify run that claimed the task, its `claimed_by_run_id`) and `fixPass`; `checkedAt`; the server's `releaseVersion`; and the `RegisterDryRun` variant's fields. Flat, so `->>'kind'` reads the variant | the latest dry run's verdict, written by `runPresubmit` in the run and pass its key names; null until the task's first, and on every other repo's task |

- `chk_coding_tasks_fix_owed` ties `pending_fix` to the refusal, or the failed suite, of the pass before: [Tests without credentials → State machine](#state-machine-1).
- `chk_coding_tasks_queued_bare` adds both columns at their start values. `chk_coding_tasks_plan_at_gate` and `chk_coding_tasks_approval_after_gate` add `pending_fix` to the statuses that hold `plan` and `plan_approved_at`. `chk_coding_tasks_pr_metadata_after_push` keeps `pr_metadata` null at `pending_fix` as written.
- `ADD VALUE 'pending_fix'` commits in its own migration file, ahead of the CHECKs that name it ([architecture-rules](../.agents/rules/architecture-rules.md) → splitting one migration). No CHECK names the failure reasons, so they need no split. Which slice migrates what is under [Slices](#slices).

**Failure reasons.** `presubmit_refused` and `presubmit_stale_base` join `coding_task_failure_reason` ([Failure reasons](#failure-reasons-confirmed)).

**A stuck `pending_fix`** holds the skills repo's one admission slot until a run claims it. The trigger is owed with the transition, and the cutover re-arms a parked one ([Cutover re-arm](#cutover-re-arm)), so nothing in Cogmo strands it. The owner's way out is `cogmo coding cancel <task-id>`, which cancels any non-terminal task through `cancelTaskIfActive` (`user_cancelled`) and so frees the slot; under S10 the draft's Abandon cancels its task.

**Modules.** The stage is `presubmit-stage.ts`; the claim is `claim-coding-task.ts`, the release, the hand-back and the presubmit failure are `presubmit-hand-back.ts`, and all go through the store's conditional UPDATEs, as every coding transition does. The cancel is `src/cli/coding.ts`.

### Activities

| Activity | Run | Notes |
|-|-|-|
| `runPresubmit` | verify, every repo | Returns `proceed`, `hand_back` or `fail`, never the verdict. A task outside the skills repo proceeds at once. Otherwise it reads the row's verdict first, with three outcomes. (1) A verdict keyed to this run and pass is its own earlier commit, whose result Temporal lost: it decides from it with no second dry run. (2) A `refused` verdict an earlier pass stored for the same tip sha and `releaseVersion` decides `fail`, and nothing is written. (3) Anything else runs the fetch and the dry run, deletes the scratch ref, then writes the verdict under this run's key and decides from it. Heartbeats, and a Cancel or the run's own cancellation always wins over the dry run |
| `releaseVerifySandbox` | verify, after the push, and before a hand-back or an install wait | `confirmOwned`, then `deleteByTaskId` and the askpass dir's release; `left` when the row is no longer the run's |
| `handBackForFix` | verify, `hand_back` | Conditional under the token. When it fires, its transaction records `presubmit-refused` owed, `{ taskId, fixPass: $n + 1 }` under id `presubmit-refused-<taskId>-f<n+1>`, and the relay is woken after the commit |
| `failPresubmit` | verify, `fail` | Conditional `verifying → failed` under the token, owing `task-failed-<taskId>`; the exit tears the worktree down, as on verify's other failure exits |

- **Ids per pass.** `coding/task/cli-done` carries an optional `fixPass`, and an absent one reads as 0. Its id is `cli-done-<taskId>` at pass 0 and `cli-done-<taskId>-f<n>` after; the verify workflow's id takes the same suffix. `pr-opened-` and `task-failed-` fire once per task and keep their ids. A run reads the pass from its trigger, never from the row, which its own transitions change.
- **The counter is durable**: a column moved by one conditional UPDATE guarded on its previous value, never counted from runs or activity results.
- **Idempotency.** A dry run writes no deploy state. Its verdict write is conditional on `verifying` and keyed by the run and the pass, so a re-run of the activity recovers its own verdict instead of judging it a repeat. The fetch force-updates the scratch ref. Each transition is exactly-once through its guard, and each emit through its id.

### Failure modes

Every run reaps its own sandbox: execute at its hand-off, verify in `releaseVerifySandbox` after its push and in its exit otherwise, and a fix pass at its own hand-off; execute's create path removes the task's containers before it creates one. Each reap is `deleteByTaskId`, which takes every sandbox with the task's label, so a reap that fails leaves its sandbox until the next run's. When no run follows (a task's last run, whose exit gives up on a failed release), that sandbox waits for the reaper's TTL pass, as do the sandboxes of a run that dies.

| Crash point or condition | State left | Why safe, or the residual |
|-|-|-|
| The worker dies inside `runPresubmit` (the fetch, a dry-run session), or after its verdict write | `verifying`, perhaps with the verdict written, a scratch ref in the bare repo and a session running | the heartbeat timeout retries the activity, which finds its own verdict or runs again; past its attempts the run fails the task `run_terminated`. The reaper deletes the session past its `expiresAt`. The scratch ref is inert: outside `refs/heads/`, and the mirror pushes only `main`. **Residual:** the ref stays in the bare repo until removed by hand |
| `runPresubmit` writes its verdict, then its result is lost and it runs again | `verifying`, the verdict keyed to this run and pass | the re-run finds its own key and decides from the stored verdict with no second dry run, so a refusal still gets its fix pass. The scratch ref went before the write, and this path fetches nothing |
| A throw inside `runPresubmit` other than the mapped failures | `failed: unexpected_error` | a bug, recorded at its source as in every activity |
| The dry run outlives the deadline: a sandbox create or delete, which takes no signal, stalls | `verifying`, the verdict `unavailable` (`deadline`) | `runPresubmit` races the dry run against the deadline and writes the deadline's verdict, so the PR waits no longer than the deadline. The abandoned checks run on: the abort stops what takes the signal, each session is deleted by the check that opened it once its create returns, and the reaper deletes one whose create never returns past its `expiresAt`. They read the tip by sha, so the scratch ref's delete does not cut them short. Whatever they settle to is dropped, a failure logged: only the activity writes the verdict, once, under its key |
| `handBackForFix` commits, then its result is lost | `pending_fix` | the trigger is owed with the commit, and the relay sends it; the next attempt finds its own commit and returns `handed_off`. After the last attempt, the exit's `readVerifyHandOff` reads `pending_fix`, which only this pass's hand-back reaches once the run claimed, as the run's own hand-off, so the run ends `pending_fix` and removes nothing |
| `failPresubmit` commits, then its result is lost | `failed` with its reason | the retry reads `stale` at `failed` under this run's token as its own commit, and the exit tears the worktree down; the failure was owed with the commit |
| `handBackForFix` fails past its attempts | `failed: unexpected_error`, announced | the run's exit records the failure on the `verifying` row; nothing was owed, so no fix pass starts |
| The verify run dies after `handBackForFix` commits, before it returns | `executing` under the fix pass | the lane's report fails a task only under the dead run's token, which the fix pass's claim replaced, so it leaves the task alone |
| A trigger from an earlier pass, redelivered or replayed | unchanged | its claim matches the pass and loses, before any failure machinery |
| `releaseVerifySandbox` fails to remove the sandbox | unchanged: `verifying`, and the run goes on | the failure is logged; the fix pass's `createTaskSandbox`, or the reaper, removes the container by the task's label, and the create refuses until it is gone |
| A fix pass breaks the suite | `pending_fix` again, or `failed: verify_failed`, announced | the suite's failure takes the next pass, under the shared cap ([Tests without credentials → State machine](#state-machine-1)) |
| A fix pass leaves more or other findings, edits outside the skill (`owned_paths`), or deletes it (`nothing_to_register`) | `pending_fix` again, or `failed: presubmit_refused` with the last findings | each is a finding of the next dry run, and the cap ends the loop |
| A fix pass changes nothing | `failed: presubmit_refused` | the refused verdict an earlier pass stored has the same tip sha and release, so `runPresubmit` decides `fail` from it, writes nothing, and no pass repeats it. Under a new release the tip gets a fresh dry run |
| A fix pass amends or rebases commits already pushed | `pushed` | its tree is published on the last pushed commit, whatever the worktree's history ([Tests without credentials](#tests-without-credentials-confirmed)) |
| A fix session ends in error, or a fix-pass activity throws | `failed: cli_exit_error`, `usage_limited` or `unexpected_error`, announced | as for execute |
| Cancel during the dry run or during a fix pass | `cancelled` | as a Cancel during the suite or during `runExecuteSession`: the watch stops the work within its poll, the next transition reads `left`, and the Cancel's run reclaims |
| Cancel at `pending_fix`, when no run holds the task | `cancelled` | the next claim skips it. `releaseVerifySandbox` removed the sandbox before the hand-back; one whose removal failed waits for the reaper. **Residual:** as at `pending_verify`, a bind-mount worktree stays |
| Two dry runs at once | — | a task has one verify run (concurrency 1, and the claim keyed on the pass), and the skills repo admits one task. Within a run, an attempt the server timed out can still be judging when its retry starts: each fetches into its own ref, qualified by run, pass and attempt ([Placement](#placement)), and the verdict write is first-write-wins for the run and pass, so the later write changes nothing and both attempts return the decision of the verdict that landed. The previous task's auto-register, or this task's own once a dry run past its deadline is left running, can register beside the dry run; they share only the venv populate, which `.ready` serializes, and the dry run takes no lock |
| The migrations | migrated | the enum value commits in its own file before the CHECKs that name it. No row is at `pending_fix`, and every row backfills a count of 0 and a null verdict, which the CHECKs accept |

### With S10

A draft is the outer loop. In its first version an exhausted pre-submit, a register refusal and `presubmit_stale_base` each park the draft, and the owner's Retry buys the next task ([skill-drafts.md → Why it stops](skill-drafts.md#why-it-stops)). With S10b's rounds the first two spend a round and start the next task without a tap, and a stale base starts a new attempt in the same round ([skills.md → Coding failures](skills.md#coding-failures)).

**Credentials.** The dry run is a draftless register for credentials, on a draft's task too. Where the egress proxy is on, it takes its own `skill_register_sessions` row ([skills.md → Egress proxy](skills.md#egress-proxy-proposed) → Draftless register phases), so its sessions hold the egress credentials a draftless register's hold. With S10b it never moves the attempt's `verify_phase`, which the draft's verify and register stages own.

The draft reports its own attempts, so the announcer skips a `skill_draft` task, whose conversation is null.

### Residual

**Advice, not a guarantee.** Register runs every check again, and a tip the dry run passed can still be refused:

- `main` moves between the two (`non_fast_forward`): a CLI register, an approve, a rollback, a boot's toolchain commit, or the previous skills task's auto-register, which can still be running after its `pr_open` frees the admission slot;
- the package index publishes between the two lockfile compiles (`requirements_lock_stale`);
- a release between them tightens a check;
- a flaky test suite fails there after passing here, or host contention slows it past its 60 s cap ([skills.md → Register-time tests](skills.md#register-time-tests-confirmed-except-where-marked));
- a check failed open inside the `passed` verdict: the Pyodide check on a PyPI or `pyodide-lock.json` failure, and the boundary probe on a cache it cannot fill or a probe that cannot run (`pyodide-compat.ts`), which register's own run may then refuse.

An `unavailable` verdict judged nothing.

### Slices

| # | PR | Production lines |
|-|-|-|
| 1 `[confirmed]` | The dry run and an advisory stage: `checkRegisterDryRun` (`prepareRegister` on a sha, the terminal and pausing split, `readManifestLockfile`'s error kind, the verdict union and its bounds) and `SkillRunner.checkRegister`; the keyed `presubmit_verdict` column; `presubmit-stage.ts` (the scratch-ref fetch, the deadline, the keyed verdict write and its recovery) between the push and `markPushed`. It always proceeds, so refusal rates can be measured before anything acts on them | 400–450 |
| 2 `[confirmed]` | A refusal or a stale base fails the task: `failPresubmit` with its `stale` rules, `presubmit_refused` and `presubmit_stale_base`, the 8 KiB detail; the announcing subscriber, its `coding/task/failure-notice` event and the channel's rendering of it, fitted to 4096 characters | 270–330 |
| 3 `[confirmed]` | The fresh-session fix pass: `pending_fix` and the counter, in two migration files with the CHECKs; the pass-keyed claims; `handBackForFix`, `releaseVerifySandbox` before it, the event, per-pass ids and the repeated-refusal check; the execute trigger, its `claimCodingTask` and the create path without `tryResumeTaskSandbox`; `CodingBackend.fix` and the `fix` prompt; additive usage; the announcer's fix-pass case | 440–540 |

**What each slice stores.**

- **Slice 1** `[confirmed]` stores only `coding_tasks.presubmit_verdict`: nullable JSONB, under `PresubmitVerdictSchema` with its full key from the start (`runId`, and `fixPass`, always 0 there), so later slices never change its shape. Its one generated migration adds the column, with no default and no backfill, and extends `chk_coding_tasks_queued_bare` with `presubmit_verdict IS NULL`, which every existing row meets. It changes no enum and writes no status. The `blocked` verdict joins the union with the `blocked` risk tier, which does not exist yet; adding it is additive, and stored verdicts still parse.
- **Slice 2** adds `presubmit_refused` and `presubmit_stale_base` to `coding_task_failure_reason`, in one migration file, since no CHECK names them.
- **Slice 3** adds two files. The first is `ADD VALUE 'pending_fix'`. The second holds the `presubmit_fix_passes` column, `chk_coding_tasks_fix_passes_bound`, `chk_coding_tasks_fix_owed`, the count in `chk_coding_tasks_queued_bare`, and `pending_fix` in the two gate CHECKs.

That is 1.11k to 1.32k production lines. Tests run two to three times that: replay tests on both orchestrators, PGlite tests of the guards and CHECKs, a migration test, and a test that a tip the dry run passes registers. The skill-authoring e2e dry-runs the commit its task container pushes ([testing.md](testing.md#skill-authoring-integration-confirmed) → What runs and what replays). Slice 3 holds together, since a `pending_fix` with no claimant strands the task; `cogmo coding cancel` is the owner's way out, as for a task stuck at `pending_verify`. Nothing here is new infrastructure.

## Draft tasks `[confirmed]`

A skill draft authors each attempt through a coding task of its own ([skills.md → The coding task](skills.md#the-coding-task)). The draft's workflow starts the task and reads its row until it is terminal. The task is an ordinary one: the same statuses, claims, workflows, events and cancel, with no new activity. What differs is where it comes from, what its branch is called, what it starts from, and who reports its end. Two failures that are nobody's fault, a package index that is down and a spent usage limit, are told apart for every task.

| Addition | Why |
|-|-|
| [`skill_draft`](#the-source-confirmed-except-where-marked) as a trigger source | The plan run clears its own gate; the auto-register and the failure announcer leave the task to its draft |
| [Admission](#admission-for-a-draft-confirmed) for a second kind of caller | The task, its owed start and the draft's move commit together |
| [A seed](#the-seed-confirmed) on the task: an earlier version of the skill, and findings | An attempt continues the work on today's `main`, in a fresh session |
| [`fetchTaskTip`](#the-attempts-commit-confirmed) | The commit a draft verifies, reviews and registers is kept in the local skills repo |
| [`closeTaskPr`](#closing-a-pr-confirmed) | The draft closes the PR of an attempt it superseded |
| [Names](#names-confirmed) from the task's full id, a draft's under `draft/` | Two tasks never share a branch or a directory, and no release without drafts registers a draft's branch |
| [`install_unavailable`](#a-fault-that-is-not-the-authors) | A package index that is down is not the author's failure, and the finished work waits for it |
| [`usage_limited`](#a-usage-limit-confirmed), with the reset time | A draft says when to retry, and with S10b goes on by itself |

[Tests without credentials](#tests-without-credentials-confirmed) is a prerequisite: a draft's code is written from a spec nobody reads as code, so it must never run beside a credential.

### The source `[confirmed]`, except where marked

`skill_draft` joins `coding_trigger_source`. A draft's task carries:

| Column | Value |
|-|-|
| `trigger_ref` | the draft's id |
| `idempotency_key` | `skill-draft:<draftId>:<attempt>`, the attempt counted over the whole draft |
| `conversation_id` | null, even when the draft came from a conversation: the draft posts its own cards and notices, so no plan, progress or failure of the task reaches a chat. `cogmo coding` lists the task |

Every place that reads the source, or acts on a finished skills-repo task:

| Place | For `skill_draft` |
|-|-|
| `resolveGate` (`plan-gate-stage.ts`) | `no_interactive_gate`, as `evolution`: `parkPlan` stamps `plan_approved_at` and owes `coding/task/plan-approved` in the hand-off's transaction |
| The cutover re-arm (`rearm-coding-tasks.ts`) | an unstamped `awaiting_approval` is approved, as `evolution`'s; every other status takes its existing arm |
| `autoRegisterSkill` | skipped, `draft_task`, read from the row in its snapshot transaction. The draft registers its own attempt |
| `announceTaskFailure` | skipped by its existing `no_conversation` arm. The draft turns the failure into a finding, a new attempt or a park |
| `reconcileTaskPr` | closes the PR it attaches, which it matches at the task's `published_commit` ([Closing a PR](#closing-a-pr-confirmed)) |
| `runPresubmit` | compares the tip's manifest with the draft's approved one (`spec_drift`) |

Two CHECKs hold the shape. The first lists the sources that exist without naming the new one, so it shares the `ADD VALUE`'s migration file, and a later source joins the list in its own; the second comes with its column, in a later file.

- `chk_coding_tasks_draft_shape`: `trigger_source IN ('user', 'evolution', 'signal_pipeline') OR (trigger_ref IS NOT NULL AND idempotency_key IS NOT NULL AND conversation_id IS NULL AND (worktree_assignment IS NULL OR worktree_assignment->>'branch' IS NOT DISTINCT FROM 'draft/' || id::text))`
- `chk_coding_tasks_seed_from_draft`: `seed IS NULL OR trigger_source = 'skill_draft'`

### Names `[confirmed]`

`allocateTaskWorktree` names the branch and the directory once, saves them on the row, and everything after reads the row. New tasks take the full id; a row that has names keeps them.

| | A draft's task | Any other |
|-|-|-|
| Branch | `draft/<taskId>` | `cogmo/<taskId>` |
| Directory | `<worktrees>/<repo>/<taskId>` | the same |

A UUIDv7's first 48 bits are its millisecond, so names cut to them can be shared by two tasks, and the second would adopt the first's clone.

**Who assumes the prefix:**

| Place | With `draft/` |
|-|-|
| `autoRegisterSkill`, in 3.0.0 and since | refuses any prefix but `cogmo/` (`unsafe_branch`) before it fetches. That is wanted: it is what keeps a release without drafts from putting a draft's skill live |
| Pre-submit, publish, PR open and lookup, teardown, cancel | read the branch from the row |
| `cogmo skills register --branch` | reads `refs/heads/` of the bare repo, where no draft's branch is ever fetched |
| The recorder's prompt normalizer (`llmock-coding-task.ts`) | masks the task id after either prefix, so no cassette is recorded again |
| A remote whose rules let Cogmo's identity push only `cogmo/*` | refuses the push. `deploy.md` (Coding delegation) names both prefixes |

**3.0.0 cannot name a draft's task.** It would derive `cogmo/<idShort>`, and `chk_coding_tasks_draft_shape`, which stays in the database through a rollback, refuses the write. So the task fails before its first session.

### Admission for a draft `[confirmed]`

`admitCodingTask` runs in its caller's transaction: it recovers by key, counts against the repo's cap, inserts, and owes `coding/task/start` while the row is `queued`. Its `source` says who asks:

- `{ kind: "user", conversationId }`
- `{ kind: "skill_draft", draftId, seed }`, which requires the idempotency key; `seed` is null, or `from` and the findings one by one ([The seed](#the-seed-confirmed))

`startDraftTask` calls it and moves the draft in the same transaction ([skill-drafts.md](skill-drafts.md#transitions)). A refusal is the value `rejected`: the transaction writes nothing and the draft stays without a task. After the commit the caller does what `delegate` does: wakes the relay, and logs a refused owed event. Before the transaction it checks that a coding sandbox is configured, and parks at `sandbox_unavailable` when none is, or at `repo_unconfigured` when there is no `skills` repo row. In it, a name that went live meanwhile parks at `skill_exists`. A `rejected` admission is tried again every 5 minutes.

### The seed `[confirmed]`

`coding_tasks.seed`, nullable JSONB, `TaskSeedSchema`, written at insert and never after:

| Field | Holds |
|-|-|
| `from` | `{ commitSha, path }`, or null: the commit to take a directory from, and the directory, `skills/<name>` |
| `findings` | the findings the attempt answers, as one text: masked and fitted to 32 KiB at a finding boundary by `admitCodingTask` (`fitFindings`). Empty when there are none, and then no prompt mentions them |

The column is null for every other source, and for a draft's first attempt unless the draft is a Repair, whose first attempt has `from: null` and the failures it answers. It is set while the task is `queued`, so `chk_coding_tasks_queued_bare` does not name it.

**What the worktree starts as.** Local `main`, with the seed's directory laid over it:

1. `allocateTaskWorktree` reads local `main` and saves the assignment, `baseSha` included, as for any task.
2. In the staging clone, before the rename and before any sandbox has the tree mounted, `allocateWorktree` cuts the branch at `baseSha`, fetches `from.commitSha` from the parent repo, where the draft has put it ([The attempt's commit](#the-attempts-commit-confirmed)), and, when that commit has a directory at the path, removes the clone's and runs `git restore --source=<commitSha> --staged --worktree -- <path>`, with literal pathspecs. Removing it first checks every file out under the commit's own `.gitattributes`. That makes the directory the commit's exactly, its deletions included. Without one nothing is laid over, and `main`'s stays.
3. When that changed anything, it commits the result on the task's branch and points `refs/remotes/cogmo/seed` at the commit.
4. The clone is renamed into place.

Every git command that writes files in a seeded clone reads none of the host's config, attributes or template, so no filter or hook of the host's changes the tree. The seed commit is never published: `publishTree` takes the staged tree, not its history, so the task's first published commit has `baseSha` as its parent. The ref keeps teardown as it is: `rev-list HEAD --not --remotes` reads a seeded tree nobody touched as clean, which it is, since an earlier attempt pushed its content. So an attempt that ends before its first edit needs no salvage push.

| Consequence | Why it holds |
|-|-|
| No conflict is possible | Nothing is merged: the directory comes from one side, and the rest from the other |
| A `main` that moved costs no round | The tip descends from the `main` read at allocation, so only a deploy after that read makes register refuse it, in the task (`presubmit_stale_base`) or at the draft's register (`non_fast_forward`). Either parks the draft at `main_moved`, and with S10b is a new attempt in the round |
| A mirror behind local `main` costs no round | The push carries the ancestors the remote lacks. **Residual:** until the mirror catches up the PR's diff shows them |
| Edits the last attempt made outside its skill are dropped | Only the one directory is taken |
| `COGMO_VERIFY_BASE` stays `baseSha` | So the checks see the whole skill as the change, whatever the attempt number |
| Register's identity check needs no exception | No commit of Cogmo's, and none of an earlier attempt's, is in `main..tip`: only this task's published commits are |
| `main`'s own change to the same directory is overwritten | Only Cogmo advances `main`, and a deploy or rollback of this skill while its draft is open moves the skill's sha, on which register refuses the draft's commit as stale. [Re-merge](skills.md#re-merge), which continues past such a change, must put `main`'s diff of the directory in the findings |

**Which commit.** The draft names the `published_commit` of its latest attempt that has one, read from the attempts' task rows. An attempt that failed its suite three times published nothing, so the next one starts from an older attempt's version, or from `main`. The findings then speak of code the session cannot see. A Repair's speak of the live version, which it can. So the prompt says only that they may be about another version, to be checked against the tree.

**The session is fresh.** The plan prompt carries the findings after the goal, fenced as data, as "what an earlier attempt was told". The execute session resumes the plan's and needs no repeat. A fix pass's session has no scrollback, so its prompt carries them too, below what failed.

### The attempt's commit `[confirmed]`

The auto-register also fetches a task's branch into the local skills repo, and the pre-submit deletes the ref it fetches into and proceeds when that fetch fails. So a draft fetches its own: `fetchTaskTip(deps, { taskId }, signal)` fetches the row's `published_commit` by sha from `remote_url` into `refs/cogmo-draft/<taskId>` of the bare repo, outside `refs/heads/`, where no `cogmo skills register --branch` can name it. It returns the sha, or `auth_failed`, `credentials_unavailable` or `unreachable`, a sha the remote no longer has, or one git fetches but won't keep, included. When the ref already names the sha it fetches nothing, so a repeat works while the remote is down. The fetch is ended at 60 seconds, as `unreachable`, or at the activity's cancellation, whose reason it throws; either ends git's process group, by force after 2 seconds, so no transport helper outlives it. Only an HTTPS remote is given the identity's PAT, and only at the remote's own origin: a redirect elsewhere goes without it. A task that published nothing is a caller's bug, and throws.

The draft calls it twice: in `registerDraft`, before anything reads the commit, and in `startDraftTask`, before the admission's transaction, for the commit the seed names. A failure parks at `commit_unavailable`. The ref holds the commit through an approval's wait; the draft deletes its tasks' refs when it ends, best effort, since by then a deployed commit is on `main`.

### Closing a PR `[confirmed]`

`closeTaskPr(deps, { taskId }, signal)`, a use case in `agent/coding/`, returns `Result<CloseOutcome, CloseError>`:

| Found | Does | Returns |
|-|-|-|
| the task is not terminal | nothing | error `task_running` |
| no PR on the row | looks up an open PR from the task's branch at its `published_commit`, and closes one it finds; a failed lookup is an error; none found | `closed`; `none` |
| an open PR | closes it | `closed` |
| a closed PR, by a repeat or by hand | nothing | `already_closed` |
| a merged PR | nothing | `merged` |
| 404 for the row's PR, on the read or the close, which GitHub also answers when the PAT cannot see a private repository | nothing | error `not_found` |
| no GitHub identity; 401 or 403; anything else GitHub or the network refuses, a rate limit's 403 included | nothing | error `credentials_unavailable`; `auth_failed`; `unreachable` |

The PR is closed in the repository its recorded URL names, not the one `remote_url` names now, and only while its head is the task's branch: the skills remote can change under an open draft, and the number alone could name a stranger's PR. The head's repository is compared with the PR's base repository, not with the URL, which a renamed repository leaves behind. A head that differs is `not_found`. Commits somebody pushed to the branch after the PR was recorded don't stop the close, which keeps the branch and can be undone. **Residual:** a PR whose number was never recorded, in a repository the remote has since left or one that moved to another owner, is not found and stays open.

It writes nothing to the task, and it keeps the branch: the next attempt's seed is fetched from it. An error is the draft's to repeat, in `finishDraft`. The outcome is read from GitHub's answer to the close, so one that races a merge is `merged`, or fails and a repeat reads `merged`. An aborted call throws its signal's reason.

**A PR someone merged by hand** changes nothing for the draft, which registers its attempt's sha and never reads the PR. The remote's `main` then holds a commit local `main` lacks, which the next push of `main` finds and records as `diverged`, for the owner to repair ([skills.md → Mirror state](skills.md#repo-location)). **A PR someone closed or reopened by hand** stays as they left it, but for a reopened one whose close is still owed.

`reconcileTaskPr` calls it for a `skill_draft` task that ended `failed` or `cancelled`, whether or not it attached a PR, so a failed lookup, or one that came before GitHub listed the PR, is made once more. For such a task `attachOpenTaskPr`, which it and the cutover re-arm use, also matches the head against `published_commit`, and looks nothing up without one, so a PR whose branch somebody moved is not attached and closed. An Abandon can land while the PR's create is in flight, after which the draft has nothing left to run; the coding run's own exit is what sees the PR. An `unreachable` close throws, so the activity's three attempts repeat it; any other error is logged. Its timeout is 120 s, for the lookup, the PR's read with its retries, and the close. `recordPrOpened`, which reads any other failed PR read as `pr_open_failed`, records a 401, or a 403 that is no rate limit, as `pr_auth_failed`, so a PAT that dies between the create and the read parks the draft instead of paying for another attempt.

### A fault that is not the author's

`[confirmed]`, but for what a draft does with it. An install command that exits 75 (`EX_TEMPFAIL`) says its input could not be fetched and trying later may work. The task keeps its worktree, waits, and runs the install again; no session of the author's is started. 78 keeps its meaning: nothing can make the command pass, so `install_failed` with no fix pass. The skills repo's command exits 75 in two cases:

| Case | How it knows |
|-|-|
| the toolchain itself cannot be fetched | the launcher first runs an empty script in the toolchain's own locked environment; everything that reads is Cogmo's |
| a skill's compile or fetch fails, and the index does not answer | `.cogmo/prepare` then installs its own pinned PyYAML from the index with no cache, into a temporary directory, cut at 30 seconds. If that fails too, the index is at fault, whatever `uv` printed |

A call still running nine minutes after the command started is ended: the toolchain's by the launcher, which exits 75, and a skill's by `.cogmo/prepare`, at the deadline the launcher passes in `COGMO_INSTALL_DEADLINE`. The skill's is followed by the control, so a hung index exits 75 before the step's ten-minute cap, and an install that is merely slow is charged to the author, with no further skill prepared. No text of `uv`'s is parsed, since an unknown package and an unreachable index share an exit code. The launcher leaves its login shell with `exec` before it exits, since the image's `~/.bash_logout` would replace the code.

**The wait is the verify run's.** `stageTree` takes an optional `retryInSeconds`. With it, an exit 75 writes `install_retry_at` under the run's token and returns `unavailable`; without it, the task fails `install_unavailable`. On `unavailable` the workflow releases the stage container, sleeps, runs `ensureTaskImage` again, since a deploy during the wait can name another image, creates a stage session and repeats `stageTree`: after 2 minutes, 15 minutes, 1 hour and 2 hours, the fifth try passing no `retryInSeconds`. The next try is the probe, so there is no separate one.

- `coding_tasks.install_retry_at`, nullable `TIMESTAMPTZ`, says when, and joins `chk_coding_tasks_queued_bare`. It means waiting only while the task is `verifying` and the time is ahead, so nothing clears it. It is for display: the sleep starts once the container is released, seconds later. `cogmo coding list` shows it, and `[proposed]` the draft's status message.
- The branch is taken only on a result no earlier release recorded, so it needs no `patched()`; `coding-task-verify-install-waits` is its replay history.
- The task holds its repo's slot through the wait. Another skills task would meet the same index.
- A cancel writes the row at once and frees the slot; the run sees it at its next create, so the worktree goes up to two hours later.

After the last wait a draft parks at `task_failed`, and Retry buys a new task. A user's task is announced (`ANNOUNCED` in `announce-task-failure.ts`), as `install_failed` is.

**Residuals.** An index that answers for PyYAML and not for the skill's package is charged to the author, as is an outage that ends between the failure and the control. A toolchain that can never be fetched, a fault of the release, is waited for like an outage.

**Register's own compile** (`skills/deps.ts`) takes the same control in its own container, since an outage can begin after this step: when `uv` refuses and the control fails too, it returns the existing `transport_failed` in place of `resolver_failed`, and register pauses (`lockfile_transport`) as for any compile that could not run. The pre-submit records that as `unavailable` and goes on to the PR, so no fix pass is spent, and a draft runs register's checks itself in `registering`.

### A usage limit `[confirmed]`

A session that the subscription's limit ended fails its task `usage_limited`, for every source. The CLI's stream decides, never its text:

| What the stream holds | The task |
|-|-|
| a `result` with `is_error` and `api_error = "usage_limit_reached"` | `usage_limited` |
| any other error result, a 429 without that code included | `cli_exit_error` |

`coding_tasks.usage_resets_at`, nullable `TIMESTAMPTZ`, holds the reset: `resetsAt` of the session's last `rate_limit_event` whose `status` is `rejected`, when it lies ahead and within eight days, a day past the longest window; otherwise null. `failOwnedTask` writes it with the reason, in its one UPDATE. `chk_coding_tasks_usage_reset`: `usage_resets_at IS NULL OR failure_reason IS NOT DISTINCT FROM 'usage_limited'`, since a bare `=` passes a null reason. It names the new reason, so it goes in the migration file after the `ADD VALUE`.

- **A draft** parks at `task_failed`, its card naming the reset, until the owner taps Retry. `[proposed]` With S10b it waits and goes on after the reset by itself ([skills.md → Coding failures](skills.md#coding-failures)).
- **A user's own task**, or another automated one, ends. The failure names the reset time; nothing starts it again, since its conversation has moved on, and the user asks again. It keeps no slot and no container.
- **What the limit costs.** At the plan, a worktree and a container. Later, the session's unpublished edits, as with any session that dies.

The fields are the pinned CLI's (2.1.358), read from its answers to a loopback server. It sets them from the `anthropic-ratelimit-unified-*` headers of a 429, for a subscription's token only, and ends the session at once; a 429 without those headers it retries for minutes. `claude-cli.integration.test.ts` runs the pinned CLI against such a server, with and without the headers, so a CLI bump that renames a field turns it red. **Residual:** a CLI that waits instead of ending is cut by the session's caps and fails `unexpected_error`.

### Rounds and fix passes

The task owns one counter and the draft the others, and neither writes the other's. S10's draft has `attempt` alone and starts every task on a tap; its automatic retries, its cap and `round` are S10b's:

| Counter | Counts | Bound | Moved by |
|-|-|-|-|
| `presubmit_fix_passes`, on the task | failed installs, suites and register refusals inside one task | 2, from 0 at each task | verify's hand-back |
| `attempt`, on the draft | tasks within a round, a re-merge's included | two automatic retries of attempts that judged nothing, and six tasks per draft; past either, each tap buys one task | the draft's transitions ([skills.md → Skill lifecycle](skills.md#skill-lifecycle)) |
| `round`, on the draft | versions that a check judged and refused | `max_rounds` | the same |

A fix pass never moves the draft, which reads only a terminal row. The task's reason then moves the draft once, by [Coding failures](skills.md#coding-failures): **with rounds, one is spent only when a check judged the author's work and refused it.** A session that died, a push that failed or a bug judged nothing, so it is a new attempt after a pause, and past two of those in a round, or the same reason twice in a row, the draft asks the owner.

### What a task can cost

`task_token_budget` is a line in the prompt, so nothing enforces it. What bounds a task is its sessions: a plan, an execute and at most two fix passes, each one activity attempt and each ended by the exec's 30-minute cap. That is four sessions and two hours of Claude, and the owner's Abandon cancels a task that is still running. S10b's draft cancels one that is not terminal 8 hours after its insert. The bound per draft is [skills.md → Cost bounds](skills.md#cost-bounds).

### Failure modes

The task's own crash points are [Orchestration on Temporal](#failure-modes) and [Tests without credentials](#tests-without-credentials-confirmed) → Failure modes; the draft's are [skills.md → The workflow](skills.md#the-draft-workflow). These are the ones between them:

| Crash point or race | State left | Why safe, or the residual |
|-|-|-|
| `startDraftTask` fails before its commit | no task, nothing owed | one transaction; the activity runs again |
| It commits and its result is lost | `queued`, the start owed | the repeat finds the draft with its task and returns `stale`; the key would recover the same task |
| Two admissions pass each other's count | two tasks on the repo | the cap's accepted race. The two are of different drafts, each in a directory named by its full id |
| The owed start is refused by the relay | `queued` with no run | the admission logs the refusal, and the owner's Abandon cancels it. S10b's draft does so 8 h after its insert |
| The process dies while the worktree is cut or seeded | `failed: run_terminated`; a `.partial` clone, or the whole one when only the result was lost | one attempt; a new task has its own path. **Residual:** the clone stays, as for any allocation lost today |
| The author changes nothing in a seeded attempt | as its checks decide | the seed is published as a new commit and judged again, so a repeated refusal parks the draft again, or with S10b spends one round |
| `coding/task/pr-opened` or `coding/task/failed` for a draft's task | unchanged | both subscribers read the row and skip |
| A commit cannot be fetched into the local repo, for register or for a seed | `blocked: commit_unavailable`, no further task admitted | nothing was judged; Retry fetches again. **Residual:** a commit the remote no longer has never comes, and the owner abandons the draft; GitHub keeps a PR's commits after its branch is deleted |
| The task is cancelled by the draft's Abandon, S10b's 8 h limit or `cogmo coding cancel` | `cancelled` | one conditional write (`cancelTaskIfActive`); the first two are in the draft's transaction, and the third reaches the draft when it next reads the row. A run in flight stops at its watch and cleans up. **Residual:** cancelled while parked between two runs, the worktree stays on disk, as for any task |
| Abandon while the PR is being created | `cancelled`, the PR attached and closed | the run's exit does both, after the draft's own close may have found no PR. A PR only the close's own lookup finds is closed and not attached. **Residual:** the PR stays open when the exit cannot close it, looks before GitHub lists it, or never runs. Nothing registers it, and `cogmo coding` names the task |
| `closeTaskPr` closes, and its result is lost | the PR closed | the repeat reads `already_closed` |
| The process dies while a run waits for the index | `verifying`, no container | the sleep is Temporal's, so the run goes on when a worker is back |
| `stageTree` writes `install_retry_at` and its result is lost | `failed: run_terminated` | one attempt, as for any loss there; a draft's next task is seeded from what was published |
| The task is past 8 h while it waits, with S10b | `cancelled`, the draft parked (`task_stalled`) | the draft reads the insert's time, not the run |
| Temporal is rebuilt | `queued` and `pending_*` re-armed; `planning`, `executing`, `verifying` and `pushed` → `cutover_abandoned` | as for any task. The draft's wake comes after the coding step: it waits on a re-armed task and parks on an abandoned one, whose Retry starts from what it had published |
| A deploy of each part with a task in flight | unchanged | the only new command follows a result no older run holds. A row that has names keeps them. A user's task whose base holds the older `.cogmo/prepare` still ends `install_failed` on an outage; only the launcher's control applies to it |
| Rollback to a release that has this section but no drafts | as the task's run leaves it | it knows the source, the seed, the reasons, the columns and every value S10 stores on a task, and nothing registers or announces the task. The draft row waits for the upgrade. A `skills/draft.wake` still owed is refused there as unparseable and stays listed; after the upgrade the hourly sweep wakes every open draft |
| Rollback to a release older than this section | a task not yet named → `failed: unexpected_error`, before any session; a named one not past its gate → `failed`, since `resolveGate` has no arm for the source; one past it goes on to `pr_open` | nothing goes live: that release's auto-register refuses the branch ([Names](#names-confirmed)). **3.0.0 runs a suite beside the push credentials**, as it does for every task, and a draft's code has had no reader, so a rollback past [Tests without credentials](#tests-without-credentials-confirmed) stops `cogmo serve` first, so that no draft admits another task, then cancels every draft's task that is not terminal (`cogmo coding cancel`, which writes the row alone), and only then starts the older release, whose runs find their rows cancelled. The operator's steps are in [deploy.md](../deploy.md#rolling-back-with-a-skill-draft-open). It has no label for the new reasons, refuses a `coding/task/failed` still owed with one, so that failure gets no notice, and cannot load a row with a `base_moved` verdict. The upgrade reads every row again |
| Such a rollback while a run waits for the index | `verifying`, the run stalled | its history holds a branch that release lacks. **Residual:** it stalls until the upgrade, and `workflows:stalled` warns |

**Tests.** PGlite: the CHECKs, admission with a sibling insert that rolls back, recovery by key. Unit, over real git repositories: the overlay with `main` ahead, a deletion, a commit without the directory; teardown of an untouched seeded tree; a tip fetched, twice, and refused; each `closeTaskPr` row; the auto-register's and the announcer's skips; the re-arm's arms. The launcher and `.cogmo/prepare` against an index that refuses, one that hangs in the toolchain's fetch and in a skill's, a slow install and an unknown package; `unavailable` against `install_unavailable` by `retryInSeconds`; the parser on each row of the usage-limit table, with a reset that is missing, past and too far. Workflow: an index that comes back at the third try, one that never does, and a cancel during a wait. A register compile during an outage spends no fix pass. A test holds that an assignment under `cogmo/` on a draft's task is refused by the database, and that `autoRegisterSkill` skips `draft/` even with the source's skip removed. Integration (Gitea): a seeded task from `queued` to `pr_open` on a remote whose `main` lags.

### Build order

| PR | Contains | Migration | Production lines |
|-|-|-|-|
| 1 `[confirmed]` | The source, its CHECK, [names](#names-confirmed) for every source, admission's `source`, the gate, the re-arm, the auto-register's skip; the `base_moved` pre-submit verdict's schema and decision ([With S10](#with-s10)), which nothing writes yet | `ADD VALUE 'skill_draft'`, `chk_coding_tasks_draft_shape` | 150–210 |
| 2 `[confirmed]` | The seed: its column and CHECK, the overlay, the prompts | the column and the CHECK | 150–200 |
| 3 `[confirmed]` | `closeTaskPr`, `reconcileTaskPr`'s call, `attachOpenTaskPr`'s match on the commit, `recordPrOpened`'s reason, `fetchTaskTip` | none | 170–230 |
| 4 `[confirmed]` | `install_unavailable`: the launcher's, `.cogmo/prepare`'s and register's controls, the verify run's waits | `ADD VALUE 'install_unavailable'`, `install_retry_at` | 140–190 |
| 5 `[confirmed]` | `usage_limited`: the parser, the reason, the reset on the row | two files: `ADD VALUE 'usage_limited'` and `usage_resets_at`, then its CHECK | 80–120 |

2 and 3 need 1 and can be built side by side. 4 and 5 stand alone, help every coding task at once, and can be built beside each other and beside 1. Each PR with a migration regenerates it after the one before merges. S10, which inserts the first `skill_draft` row, ships in a later release than all five, so that rolling back one release meets a build that can read everything S10 stored on a task. The owner's second approval does not rest on that gap: the branch prefix holds it on every release since 3.0.0.

### Left out

- **A merge commit of `main` and the earlier tip.** It can conflict, which needs a state and a writer; it needs a second sha beside `baseSha` for the publish, and it puts earlier attempts' commits in `main`'s history. The skill's directory is all an attempt may change, so taking the directory gives the same tree.
- **Seeding from the salvage's `refs/cogmo-wip/<taskId>`**, which would keep the work of an attempt that failed its suite. The ref is best effort and is pushed after the row turns `failed`, so an attempt would start from it or not by a race.
- **Draft ids in `coding/task/*` events.** The draft reads the row, and a Cancel emits none.
- **A quota, backoff or priority for the source** ([Admission & Rate Limiting](#admission--rate-limiting-proposed)). A draft starts from the owner's request, and its own pauses, rounds and six tasks bound it.
- **A probe of the index run by the draft, after the task has ended.** It would need code of its own and still pay for a new author session, since a failed task's worktree is gone. Repeating the install in the run that holds the work needs neither.
- **Waiting for a usage limit inside the task.** The wait can be days, against a session's 30 minutes and a slot that every skills task shares.
- **Keeping work that never passed its tests.** It takes a push on the failure path and a fallback when that fails; the findings carry over instead.

## Tests without credentials `[confirmed]`

A coding task's tests are code the task just wrote, and for a skill draft nobody reads that code before it runs. In one verify container the suite would hold what the push needs: the git identity's PAT and the signing key (the askpass mount), the Claude token (container environment) and the task's Docker socket.

**The rule.** Verify runs code a task wrote only in a session that holds no credential and cannot write what a later session with one will read, and the session that holds the push identity runs no code from the worktree. On a repo whose author runs no code, the skills repo, no session holding the Claude token runs any either. On every other repo the author keeps its shell, so what it runs there runs beside the Claude token: a residual.

| Session | Runs | Holds | Mounts | Network |
|-|-|-|-|-|
| Author (plan, execute, fix) | the CLI | the Claude token | the worktree, the task's home | the sandbox's |
| Stage | the repo's install command, when it has one; Cogmo's staging commit and checkout | nothing | the worktree at `/workspace`; the scratch directory's `tree` at `/cogmo-verify/tree` and `cache` at `/cogmo-verify/cache`, each its own bind | the sandbox's; no Docker socket |
| Suite | the repo's verify command | nothing: no token in its environment, no askpass mount | the scratch directory's `tree` at `/workspace` and `cache` at `/cogmo-verify/cache`, never the worktree or the task's home | none and no Docker socket for a repo with an install command, else the sandbox's with the task's socket |
| Publish | Cogmo's git commands, in a repository it created | the PAT and the signing key | the worktree, read-only; the askpass directory | the sandbox's; no Docker socket |

Stage, suite and publish have no home volume: their home is the container's own layer and goes with it. A suite with the Docker socket reaches neither the worktree nor the task's home through it, since the proxy refuses host binds and volumes the task does not own ([sandbox.md → Proxy design](sandbox.md#proxy-design)).

### The three sessions `[confirmed]`

```text
verify:  claim → timeout → credentials → image
         → create(stage)   → stageTree
         → create(suite)   → runVerify
         → create(publish) → publishTree → release → presubmit → PR
stageTree, runVerify ──failed, a pass left──▶ release → hand back for fix
stageTree ──unavailable──▶ release → wait → image → create(stage)
```

`createTaskSandbox` removes the task's containers and creates one only once they are confirmed gone, so each session is gone before the next starts. Only the `publish` create writes the askpass directory, and none of the three loads the Claude token. The pre-submit and the PR run on the sha `publishTree` returns.

**Phases.** Each create is `creating_sandbox`; `staging`, `verifying` and `publishing` are the three activities, `awaiting_install` is the wait before `staging` is repeated, and `releasing` onwards is unchanged. An exit from any of them takes the arm `verifying` and `pushing` take: release the containers, tear the tree down, no PR to reconcile. `handing_back` after a failed suite reads a lost result through `readVerifyHandOff`, as after a refusal.

**`SessionSpec`** gains a read-only flag on the worktree and the scratch mounts; `network: "none"` and `dockerSocket: false` exist.

**`stageTree`** `{ taskId, token, state, fixPass, retryInSeconds? }` → `{ sha }` \| `hand_back`, when the install command fails with a pass left \| `unavailable`, when it exits 75 with a wait left \| `RunExit`:

1. Run the install command, if the repo has one, as `bash -lc` in `/workspace` with `COGMO_VERIFY_BASE` and `COGMO_VERIFY_CACHE=/cogmo-verify/cache`.
2. `git add -A` and, on a dirty tree, an unsigned commit with a fixed author and hooks and fsmonitor off, as `runWipCommit` makes; a clean tree keeps its HEAD. The sha is HEAD's.
3. Empty `/cogmo-verify/tree`, since what ran in steps 1 and 2 could have left git config there, then, reading neither the user's nor the system's git config or attributes, `git init` in it, fetch the worktree's HEAD, branches, `origin/*` refs and tags into it, and check the sha out on a branch of the task's branch name. The checkout has none of the worktree's git config, so a filter the task configured cannot make the files the suite reads differ from the tree that is published.
4. For a repo with no install command, copy the worktree's git-ignored files into the checkout. Its suite finds the `node_modules` or `.venv` the author built, at the same path; a `.venv` that links to a Python in the author's home dangles. The copy overwrites no checked-out file. These files are not in the published tree, so on such a repo a suite can pass on an ignored file the PR lacks, as it can in the author's own worktree; CI on the PR is what tells.

**`runVerify`** runs the suite in that checkout, with `COGMO_VERIFY_BASE` and `COGMO_VERIFY_CACHE`. Nothing it writes reaches the worktree a later author session opens, or the repository `publishTree` reads.

**`publishTree`** `{ taskId, token, state, stagedSha }` → `{ branchSha }` \| `RunExit` runs no git inside the worktree's repository, whose config and hooks the task could write:

1. `init --bare` a scratch repository in the container, and fetch the worktree's HEAD, and the task's `baseSha` when it is the parent, into it with the salvage's fetch hardening ([Worktree teardown](#worktree-teardown-confirmed)). A HEAD other than `stagedSha` is `push_failed`. Only `git-upload-pack` reads the worktree's config, and it runs no hook or filter.
2. Resolve the parent, the first that applies, a published commit fetched from `remote_url`:
   - the row's `published_commit`;
   - the sha of the row's `refused` pre-submit verdict, for a task first pushed by a release without `published_commit`;
   - `baseSha`;
   - none, when `ls-remote` finds no branch at all, so the repo is still empty. An assignment with no `baseSha` on a repo that has any is older than the field, or was cut while the repo was empty, and the task fails `push_failed`, since the branch has no base to descend from.
3. When the staged tree is the parent's own, a fix pass that changed nothing, publish the parent again. Otherwise `commit-tree -S` over the staged tree, with that one parent, the goal as its message and the identity as its author.
4. Push that commit to the task's branch by URL, without force, then write `published_commit` under the run's token.

So a pushed commit always descends from the one before, whatever history the worktree holds, and the author's own commits arrive as one commit per verify. An unchanged tree keeps its tip's sha, which the pre-submit's repeated-refusal check compares.

### The scratch directory `[confirmed]`

`<worktreePath>.verify` on the host, beside the worktree, holding `tree/` and `cache/`. Its identity is the task's worktree assignment, so no row records it. Cogmo creates all three as it creates the worktree, so the same user mapping lets the session write them (Task Model → In-container ownership). A named volume's mount point would belong to root.

A session gets `tree` and `cache` as two binds, never their parent. A mount root cannot be replaced from inside, so no session can swap one for a symlink and choose what the next create mounts.

| When | What happens to it |
|-|-|
| `createTaskSandbox` for `stage`, after the containers are confirmed gone | removed and created empty, so no run sees an earlier run's tree or cache |
| `createTaskSandbox` for `publish`, after the containers are confirmed gone | removed, best effort: a failure is logged |
| `releaseVerifySandbox` and the exit's teardown | removed, best effort, only when the containers' removal was confirmed: a live process could steer a recursive delete through a symlink it swaps in |

A removal at `stage` that fails throws, since the suite would otherwise run in a stale tree. `runVerify` has one attempt, so a checkout is used once. The creates and `releaseVerifySandbox` touch the directory behind the fence ([Late attempts](#late-attempts)); the exit's removal, on a task that has ended, rests on the containers' confirmed removal. **Residual:** a create that stalls between its fence and the `mkdir` can leave an empty directory after the exit.

### A repo whose author runs no code `[confirmed]`

Two `coding_repos` columns, both set for the skills repo and written by `ensureSkillsCodingRepo` at every boot, as `verify_command` is:

| Column | Effect |
|-|-|
| `author_runs_code BOOLEAN NOT NULL` | `false`: every author session is started with `--restricted`, `--tools "Read,Edit,Write,Grep,Glob"`, `--strict-mcp-config` and, for execute and fix, `--permission-mode acceptEdits`, and with `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1`. The prompt carries no instruction to run anything |
| `verify_install_command TEXT`, nullable: null leaves the suite on the sandbox's network | set: the stage session runs it, and the suite session is created with no network and no Docker socket |

What the flags do, checked by running CLI 2.1.358, the pinned version, against a mock API:

- `--restricted` removes the tools that run commands, holds the file tools to the working directory with symlinks resolved, and loads no hook, setting or MCP server from the worktree or the home. The `--tools` list also drops WebFetch and subagents.
- `acceptEdits` without a prompt channel refuses a write to a protected path, `.git` and `.claude` included, where `bypassPermissions` allows it. So the author cannot plant git config that a later command would run.
- The git variable stops the CLI's own `git status` at startup.
- Restricted mode loads no `CLAUDE.md`, so the prompt tells the author to read the repo's.

The author learns a test's result from a fix pass. It has no way to delete a file or read `main`'s version of one, so the prompts, the fix prompt's restore rule included, tell it to empty the file instead: the install command resets an emptied path.

**The skills repo's install command** is a launcher kept on the repo's row, so no branch can change it: it extracts `.cogmo/`, `pyproject.toml` and `uv.lock` from the commit `COGMO_VERIFY_BASE` names into a directory outside the worktree, and runs that copy of `.cogmo/prepare`, never the worktree's, with that project, that lock and an isolated interpreter (`python -I`). The project's `prepare` group adds PyYAML, which reads the frontmatter; `.cogmo/verify` runs without that group, so no skill comes to rely on it. `.cogmo/changed.py` holds what the two scripts share: the base and the changed skills. `uv` and `ruff` are given that configuration by path and discover none, so nothing the author wrote in the worktree configures or is imported by the step. It refuses a skill path that is a symlink. Then it:

1. resets each changed path the author left empty: to the base's version, or deleted when the base has none;
2. for each skill the branch changes, writes `requirements.lock` with register's compile command, or removes it when the skill declares no dependency or nothing else of it is left;
3. formats `skill.py` and `test_skill.py`, since the suite and register refuse other layouts and the author has no formatter;
4. fetches the toolchain, its Python and the skill's locked dependencies into the cache.

The install and verify commands both set `UV_CACHE_DIR=$COGMO_VERIFY_CACHE/uv`, `UV_PYTHON_INSTALL_DIR=$COGMO_VERIFY_CACHE/python`, `UV_PYTHON_PREFERENCE=only-managed` and `UV_LINK_MODE=copy`, since the cache and the tree are separate mounts, and the verify command `UV_OFFLINE=1`; `.cogmo/verify`'s own `uv run` calls inherit them. The cache is at the same path in both sessions, as a managed Python needs.

An install command that exits 78 (`EX_CONFIG`) says no change to the branch can make it pass, and the task fails `install_failed` with no fix pass. The skills repo's exits so when the base commit has no `.cogmo/prepare`, a task cut before the release that added it. One that exits 75 (`EX_TEMPFAIL`) could not reach what it downloads: the run waits and repeats it ([A fault that is not the author's](#a-fault-that-is-not-the-authors)).

Compile and fetch take wheels only (`--only-binary :all:`), so no package's build code runs, and the fetch starts no Python with a package on its path, where a `.pth` file would run. Register's compile takes the same flag, so both write the same bytes. The skill's tests then run with no credential, no network and no Docker socket, whoever asked for them.

### State machine

The unit, its passes and its statuses are the [Skills-repo pre-submit's](#state-machine); a failed suite joins a pre-submit refusal as a cause of `pending_fix`, on every repo `[confirmed]`. `presubmit_fix_passes` counts both, and its cap of two is shared.

| Transition | Writer (activity) | Guard | Writes |
|-|-|-|-|
| `verifying`, no status change `[confirmed]` | verify, `runVerify` when the suite fails | `verifying` under the run's token, `fixPass < 2` | `verify_findings`, keyed by the run and the pass, and `verify_output` |
| `verifying`, no status change `[confirmed]` | verify, `stageTree` when the install command fails | `verifying` under the run's token, `fixPass < 2`, and an exit other than 75 and 78 from the install command | `verify_findings`, keyed by the run and the pass |
| `verifying`, no status change `[confirmed]` | verify, `publishTree` | `verifying` under the run's token | `published_commit` |
| `verifying → pending_fix` `[confirmed]` | verify, `handBackForFix` | as the pre-submit's, on either a `refused` verdict or `verify_findings` keyed to this run at pass `$n` | `presubmit_fix_passes = $n + 1`, `verify_output` cleared; `coding/task/presubmit-refused` owed, under its per-pass id |
| `verifying → failed` `[confirmed]` | verify, `runVerify` | `verifying` under the run's token, `fixPass = 2` | `verify_failed` or `verify_timed_out`, with the output's tail |
| `verifying`, no status change `[confirmed]` | verify, `stageTree` when the install command exits 75 with waits left ([Draft tasks](#a-fault-that-is-not-the-authors)) | `verifying` under the run's token | `install_retry_at` |
| `verifying → failed` `[confirmed]` | verify, `stageTree` when it exits 75 with none left | `verifying` under the run's token | `install_unavailable`, with the output's tail |
| `verifying → failed` `[confirmed]` | verify, `stageTree` | `verifying` under the run's token, and either an exit 78 from the install command or `fixPass = 2` with any exit but 75 | `install_failed`, with the output's tail |
| `verifying → failed` `[confirmed]` | verify, `stageTree` | `verifying` under the run's token | `stage_failed`, git's output |
| `verifying → failed` `[confirmed]` | verify, `publishTree` | `verifying` under the run's token | `branch_conflict`, `auth_failed` or `push_failed`, git's output |

| Column | Shape | Written |
|-|-|-|
| `verify_findings` `[confirmed]` | `JSONB`, `VerifyFindingsSchema`: `{ runId, fixPass, reason: "install_failed" \| "verify_failed" \| "verify_timed_out", output }`, the output the exit code, then what the command printed, masked, its last 8 KiB | by the pass whose install command or suite failed; kept until a later one overwrites it |
| `published_commit` `[confirmed]` | `JSONB`, `PublishedCommitSchema`: `{ commitSha, treeSha }` | by each `publishTree`, after its push |

- `chk_coding_tasks_fix_owed`: `status <> 'pending_fix' OR (presubmit_fix_passes >= 1 AND (COALESCE(presubmit_verdict->>'kind' = 'refused' AND (presubmit_verdict->>'fixPass')::int = presubmit_fix_passes - 1, false) OR COALESCE((verify_findings->>'fixPass')::int = presubmit_fix_passes - 1, false)))`. Every row at `pending_fix` before the migration satisfies the keyed refusal arm, since that hand-back matched the verdict to its pass.
- `chk_coding_tasks_queued_bare` adds both columns as null. A new `chk_coding_tasks_published_after_gate` keeps `published_commit` null at `planning` and `awaiting_approval`, and `verify_findings` with it.
- `chk_coding_tasks_verify_output_with_verify` holds as written: the hand-back clears `verify_output`, and the fix session reads the findings.
- `install_failed` and `stage_failed` join `coding_task_failure_reason`, the `coding/task/failed` schema, the labels and the announcer's table. No CHECK names them, so each shares its slice's migration file.

**The fix session** `[confirmed]` reads what its pass owes from the row: `verify_findings` or the refused verdict, whichever is keyed to the pass before; with neither it throws. A pass has one or the other, since a run whose suite failed reaches no pre-submit. Its prompt names the command that failed and carries the output fenced, as it carries register's findings.

**An install command's failure gets a fix pass** because an author without a shell can learn no other way that a dependency has no wheel or does not exist. An unreachable package index spends none: the command says so with an exit 75.

**Capture** `[confirmed]`. The suite's and the install command's output keep their last 8 KiB, where a test runner puts its failures. What is left of a secret the cut ran through is dropped, since masking no longer recognises it.

### Teardown `[confirmed]`

The worktree's HEAD is never the pushed commit, so `rev-list HEAD --not --remotes` alone would salvage every published task. The commit container also reads `HEAD^{tree}`: a clean worktree whose tree is `published_commit.treeSha` is `clean`. Anything else keeps the rule it has.

### Budgets

| Activity | Start-to-close / heartbeat | Inside | Attempts |
|-|-|-|-|
| `createTaskSandbox` (each of three) | 5 min / — | — | 1 |
| `stageTree` | 30 min / 1 min | install command 10 min; the fetch from the worktree, the checkout and the copy 5 min each; other git commands 60 s | 1 |
| `runVerify` | `verify_timeout_seconds` + 5 min / 1 min | `verify_timeout_seconds` | 1 |
| `publishTree` | 25 min / 1 min | the fetch from the worktree, the fetch of the parent and the push 5 min each; other git commands 60 s | 1 |

`stageTree`, `runVerify` and `publishTree` run under the task watch, in the run's own live container, and record their failures at source, as `runVerify` does.

### Versioning and backfill

The new order of activities sits behind `patched("coding-verify-three-sessions")`, called immediately before the first create. An open run that had not reached it takes the new order. One that had keeps the old order for its replay, and no suite of it runs beside a credential after the deploy: `runVerify` refuses a container the previous process started, and `createTaskSandbox` at phase `verify` and `commitAndPush` run nothing, each failing the task `sandbox_not_released`. All stay registered until no open run predates the patch. `stageTree`'s and `runVerify`'s `fixPass` are optional, and absent either fails the task on a failed command, so an open run never meets a result its history cannot handle.

Each slice's migration adds its own columns ([Slices](#slices-1)). `author_runs_code` is added nullable, backfilled `name <> 'skills'`, then `SET NOT NULL`; `verify_install_command`, `verify_findings` and `published_commit` start null. `/repo add` writes `true` and null, and refuses the name `skills`, whose row only Cogmo writes.

### Failure modes

| Crash point or condition | State left | Why safe, or the residual |
|-|-|-|
| The install command exits non-zero, other than 75 and 78, or outlives its cap | `verifying` with `verify_findings`, then `pending_fix`; past the cap `failed: install_failed` | a fix pass, as for the suite |
| The install command exits 78 | `failed: install_failed` | **Residual:** a skills task in flight across the upgrade; the user re-delegates |
| The install command exits 75 | `verifying`, no container, `install_retry_at` ahead; past the fourth wait `failed: install_unavailable` | the run repeats it over the same worktree; no fix pass is spent ([A fault that is not the author's](#a-fault-that-is-not-the-authors)) |
| Staging, the checkout or the copy exits non-zero; one that outlives its cap is `unexpected_error` | `failed: stage_failed` | the worktree's salvage pushes the WIP ref; no fix pass, since the author did not cause it and could not fix it |
| The process dies in `stageTree`, or its result is lost | `failed: run_terminated` | the worktree holds at most an unsigned commit, which the salvage pushes. The exit removes the scratch directory |
| The suite's process is killed, by the memory limit say, and exits non-zero | as a failed suite | the exit code is the verdict; a fix pass is told it |
| The suite's container disappears | `failed: unexpected_error` | the exec fails with no exit code, so there is no verdict |
| The process dies in `runVerify` | `failed: run_terminated` | nothing was published. The suite held no credential and had no path to the worktree |
| `stageTree` or `runVerify` writes its findings, then its result is lost | `failed: run_terminated`, `verify_findings` on the row | one attempt, so no hand-back follows. **Residual:** a fix pass lost to a crash |
| The process dies between an activity and the next create | unchanged | the workflow resumes; the create removes the earlier container first |
| The process dies between a create and its activity | `failed: sandbox_not_released` | the container is another instance's, so nothing runs in it ([Failure modes](#failure-modes)) |
| The process dies between a failed suite's release and its hand-back | unchanged | the workflow resumes and hands back |
| A create cannot confirm the earlier containers gone | `failed: sandbox_not_released` | no session starts beside the one before it. The reaper removes them |
| `releaseVerifySandbox` cannot confirm them gone | unchanged: the run goes on, the scratch directory kept | logged. A fix pass's create refuses until they are gone |
| A verify trigger repeated after the hand-back | `skipped` | the claim matches the pass |
| The scratch directory cannot be emptied at `stage`, as when a suite left a read-only directory in its checkout | `failed: unexpected_error` | the suite never runs in a stale tree. **Residual:** the directory stays until an operator removes it, and a fix pass before this verify was for nothing |
| The scratch directory's best-effort removal fails, or a run dies with no exit | unchanged | the task's next stage create empties it. **Residual:** with no later run it stays, as a kept tree does, and nothing sweeps it |
| A task cut from an empty repo finds a branch there at `publishTree` | `failed: push_failed` | the assignment records no base to descend from; the user re-delegates |
| The worktree's HEAD is not `stagedSha` at `publishTree` | `failed: push_failed` | nothing the suite did not pass is published |
| `publishTree` dies before its push | `failed: run_terminated` | the commit was in the container |
| `publishTree` pushes, then dies or loses its result | `failed: run_terminated`, `published_commit` written, null, or an earlier pass's | one attempt, since a second commit would differ in its time. Written, teardown reads the tree as clean; otherwise it pushes a WIP ref that repeats the branch. **Residual:** the branch stays on the remote with no PR, as after any lost push |
| Something else moved the task's branch off the published parent's line | `failed: branch_conflict` | no push forces. A branch deleted or moved back is recreated or advanced, since the push checks ancestry only |
| The task changed nothing | `failed: pr_validation_failed` | the base is published again and GitHub refuses a PR with no commits |
| The fix pass amended, rebased or reset the branch | `pushed` | the published parent is the row's, not the worktree's |
| The fix pass changes nothing after a failed suite | the suite runs again, at most twice | the cap ends the loop |
| `handBackForFix` commits, then its result is lost | `pending_fix` | as for a refusal: `readVerifyHandOff` reads the run's own hand-off |
| Cancel in any session | `cancelled` | the watch stops the exec within its poll; the exit reclaims |
| A deploy with a run on the old order | as [Failure modes](#failure-modes) says of a restart | `patched()` replays the old commands. Past the push, the run goes on. Before it, an activity in flight when the process stopped ends the task `run_terminated`, and the next to run fails it `sandbox_not_released`, a scheduled create included |

**Cost.** Two more container starts per verify, and on the skills repo the toolchain fetched again on each. There a failing test costs a fix pass, a fresh session of minutes and tokens, where the author's own loop would have run it in seconds, and two such passes are all a task gets.

**Residuals.**

- The stage session, and the suite of a repo with no install command, can read the task's files and reach whatever the sandbox's network reaches, as an author with a shell can.
- On a repo whose author has a shell, a filter the stage's `git add` runs can still alter the checkout, by a process it leaves running or a program it replaces, so a suite can pass on files the published tree lacks. An author with a shell can write a suite that proves nothing as easily; CI on the PR is what tells.
- On a repo whose author has a shell, the stage's `git add` runs filters the author configured in the worktree, with nothing to take. They could write the worktree a fix session opens beside the Claude token, which that author could already do.
- A branch the author merged `main` into is published as one commit with one parent, so the PR shows `main`'s changes as its own until `main` is merged again.
- A suite that relied on what the author's session left in its home (a browser download, a package manager's store) must fetch it itself.
- A checkout with Git LFS files or submodules holds pointers or empty directories, and a publish uploads no LFS object.

### Tests

| Tier | What it pins |
|-|-|
| Integration (sandbox), in Container E2E | A marker token in the author's environment, and marker files in the askpass directory and the task's home volume. A task's test file, run by `runVerify`, searches its environment, `/proc` and its mounts and finds none, on a repo of either setting; on a repo with an install command it reaches no network and no Docker socket. What a suite plants in its checkout and its home is in neither the worktree nor the publish session. A skill with a dependency goes through the skills repo's own commands: its install step fetches from PyPI and its suite passes offline |
| Integration (Gitea) | The three sessions from `pending_verify` to `pr_open`; a failed suite to `pending_fix`, a second verify, and a pushed commit descending from the first after the worktree's history was rewritten |
| Unit | The install command over a worktree with a changed `.cogmo/prepare` and a planted `pyproject.toml`, `uv.toml`, `ruff.toml` and symlinked skill paths; the author's flags per setting; each session's spec; each outcome arm of `stageTree`, `runVerify` and `publishTree`; the CHECKs and `transitionTaskPendingFix`'s guard on PGlite; teardown of a published tree |
| Replay | The old order's histories, unchanged, and new ones for the three sessions, a hand-back after a failed suite, one after a failed install command, and a failed publish |

### Slices

| # | Contains |
|-|-|
| 1 `[confirmed]` | The three sessions, the scratch directory, `published_commit` and its CHECK, teardown's rule, `stage_failed`, the patch |
| 2 `[confirmed]` | `verify_findings`, the hand-back after a failed suite, `chk_coding_tasks_fix_owed`, the fix prompt |
| 3 `[confirmed]` | `author_runs_code`, `verify_install_command`, `install_failed`, the restricted author, `.cogmo/prepare`, the networkless suite, `--only-binary` at register |

## Autonomy Gates `[confirmed]`

Two gates remain: plan approval (human reviews + approves the plan before execute) and merge (human reviews + merges the PR). The execute phase runs unattended inside the sandbox container — there is no per-tool-call runtime permission gate.

### Plan gate `[confirmed]`

Before any writes. Invoke the backend in plan mode (`claude -p --permission-mode plan` or Codex equivalent). Plan text is captured in `coding_tasks.plan` regardless of trigger source.

Gating depends on `trigger_source`:

- **`user`** — Plan posted to Telegram with inline keyboard: **Approve**, **Revise** (cancels the task and asks the user to describe what should change; the agent's next turn issues a fresh `delegate_coding`), **Cancel**. No edits happen until approved. Approval writes `plan_approved_at` and records `coding/task/plan-approved` owed in the same transaction, which triggers the execute orchestrator. Identity check: `callback.from.id` resolves via `transportStore.resolveUser` to a Cogmo `userId` and must match the conversation owner — another allowlisted user in the same chat gets `identity_rejected`, and a stranger's tap never reaches the handler ([transport/identity.md](transport/identity.md) → Allowlist enforcement).
- **`evolution` / `signal_pipeline`** — No interactive gate exists: there is no conversation to render a keyboard into and nobody to tap it. The plan run therefore clears the gate itself on the same code path as per-profile auto-approve — `parkPlan`'s transaction stamps `plan_approved_at` (`approvePlanIfPending`) and records `coding/task/plan-approved` owed — and the task parks at `awaiting_approval` for the microseconds until `coding-task-execute` claims it. The PR merge gate remains the single human checkpoint. `plan_approved_at` records when the gate cleared, not that a human cleared it; `trigger_source` is what distinguishes the two.

- **`skill_draft`** — the plan run clears the gate as for `evolution`. `[proposed]` The draft has had its own approval by then: the owner approved the skill's spec card or tapped Repair, or a panel reviews the edit ([skills.md → Two taps](skills.md#two-taps)).

This keeps automated self-improvement flows non-blocking while preserving a human veto where it matters — at PR review. An automated task that produces a bad plan wastes its own tokens and parks a PR; it cannot modify the system without the human reviewer.

**Approval does not expire.** Once a plan is approved (`plan_approved_at` set), that approval stands until the task reaches a terminal state. The plan text lives durably in `coding_tasks.plan`; the task's branch is isolated from base-branch drift until merge; container resources are freed by the idle-TTL path independently of approval freshness. If execution is resumed hours or days after approval, the preserved `session_id` rehydrates the same plan into a fresh container. State-based invalidation (code SHA drift) is the industry norm here, not time-based; our task-branch isolation makes even that a non-issue. P3 polish: post a "still want to proceed?" confirmation if execution would start >24h after approval — reminder, not expiry.

**Approval idempotency.** `approvePlanIfPending` is atomic, so a second tap makes no second state change and Telegram still surfaces the "already approved" toast. The event is recorded owed again anyway: an owed row is deleted once sent, so a tap can't tell a genuine double-tap from a first tap whose trigger was refused, and `coding/task/plan-approved` is the only trigger of the execute orchestrator. The duplicate collapses in the lane and at the server on `plan-approved-<taskId>`, and past retention the execute claim is conditional on `awaiting_approval`. `planGateEmission` (`src/agent/coding/plan-gate.ts`) holds that rule for both callers — this one and the plan orchestrator's in-run path — so the recovery contract cannot be changed on one and missed on the other.

**Per-profile auto-approve.** `profiles.coding_autoapprove_mode` (enum `off`/`on`, default `off`) lets a user opt a profile out of the Telegram approve/revise/cancel round trip. Resolved by each attempt of `parkPlan` via `coding_tasks → conversations → profiles`, so the mode read by the attempt that commits decides, and only for `trigger_source = 'user'` — automated triggers clear the gate on their own terms and never consult a profile. Null (task without a conversation) is treated as `off`. When `on` and `trigger_source = 'user'`, the plan run's `parkPlan` clears the gate itself in the plan hand-off's transaction — the same two effects, under the same emission rule, as the Telegram callback above, with `plan-approved` recorded owed. The plan still streams to Telegram for visibility; only the gating round trip is skipped. Toggle via `/profile autoapprove <name> [on|off]`. Race-safe because the hand-off and the stamp share one transaction, conditional on `planning` and the run's token — a Cancel that lands first leaves the hand-off `stale`, and the cancellation stands. An existing stamp is reused and `plan-approved` recorded again, under the rule *Approval idempotency* states above.

### Sandbox isolation `[confirmed]`

During execute phase. **The sandbox container is the security boundary.** There is no runtime per-tool-call permission gate; the CLI runs to completion against its prompt without bidirectional control-channel back-pressure. Two reasons this is the right call:

1. **The CLI doesn't expose the gate we'd need without explicit opt-in.** Anthropic's stream-json control protocol routes per-tool decisions through stdin/stdout only when `--permission-prompt-tool stdio` is passed (verified by reading the `@anthropic-ai/claude-agent-sdk` source: the SDK adds that flag only when a `canUseTool` callback is supplied, and OAuth-token auth is ToS-blocked from using the Agent SDK at all). Cogmo's CLI invocation doesn't pass it, so the CLI resolves every tool decision locally; a wrapper that reads `control_request` frames and writes `control_response` is reading frames that never arrive.
2. **The blast radius is bounded by sandbox + credential hygiene.** The namespaces of the supported rootless daemon isolate the filesystem; the Docker API proxy rebuilds every container and exec create from an allowlist, so no child is privileged, joins a host namespace or mounts a host path, forwards container and exec requests only for the task's own containers, and lets image creates only pull and through the registry-host rule; networks and volumes are held to the task's own, under a create policy and a cap. What the proxy leaves open is under [sandbox.md → Enforced today](sandbox.md#enforced-today-confirmed). The task container runs with no capabilities and under `no-new-privileges` ([sandbox.md → Hardening](sandbox.md#hardening-proposed)). The session holds the Claude OAuth token and no other credential. It has network access, so a hijacked session can use that token until the task ends. The PAT and the signing key are in verify's publish container and the PAT in teardown's push container, and neither runs code from the worktree ([Tests without credentials](#tests-without-credentials-confirmed)). On a rootless daemon an escape from the container reaches the daemon's user ([sandbox.md → Runtime](sandbox.md#runtime-confirmed)). The remaining surface has two parts:
   - what the proxy leaves open, such as a pull from any registry a public name reaches;
   - "Claude burns cycles on a long-running command", bounded by the per-session wall-clock and idle timeouts on `claude -p`.

**CLI invocation contract:**

| Flag | Plan | Execute | Why |
|-|-|-|-|
| `-p` | ✅ | ✅ | Headless mode. |
| `--output-format stream-json` | ✅ | ✅ | Required for stream-json output. |
| `--input-format stream-json` | ✅ | ✅ | Lets us frame the prompt as a `{type:"user"}` JSON line. |
| `--include-partial-messages` | ✅ | ✅ | Streams `text_delta`s so the user sees progress. |
| `--verbose` | ✅ | ✅ | Required by `--output-format stream-json`. |
| `--permission-mode plan` | ✅ | ❌ | Plan mode is read-only by CLI contract. |
| `--permission-mode bypassPermissions` | ❌ | ✅, but `acceptEdits` with `--restricted`, `--tools` and `--strict-mcp-config` [where the author runs no code](#a-repo-whose-author-runs-no-code-confirmed), which its plan gets too | Default mode prompts on every tool call; with no stdio `--permission-prompt-tool` the CLI denies its own prompts and gives up after a few turns. Sandbox isolation is the boundary, not a per-tool gate. |
| `--resume <sessionId>` | ❌ | ✅ | Execute resumes the plan-phase session; a fix pass starts a fresh one. |
| `ANTHROPIC_DEFAULT_MODEL=<CODING_CLAUDE_MODEL>` (exec env) | ✅ | ✅ | The model of every session: plan, execute, fix pass. The setting defaults to `opus`, the newest Opus the pinned CLI knows. The variable has the lowest rank, so the target repo's `model` in `.claude/settings.json` wins, and `ANTHROPIC_MODEL` in the container's env wins over both ([precedence](https://code.claude.com/docs/en/model-config#set-a-default-model-for-new-sessions)). A resumed session starts on it too, whatever model planned it, unless the account's organization sets a default or restricts models. The CLI ignores `default`, `inherit`, `opusplan` and `haiku` here, so the setting refuses them. On an account that can't use the model, the CLI tries older Opus versions, which cogmo logs (`claude switched models`) and the task doesn't report; when none is available, the session fails as `cli_exit_error` with the CLI's reason. |
| `--model`, `--effort` | ❌ | ❌ | `--model` would outrank the repo's own settings. Effort is the model's default (`medium` for Opus 5.6), unless the repo's settings set one. |
| `--permission-prompt-tool stdio` | ❌ | ❌ | Would open the bidirectional control channel. We don't want it — sandbox is the boundary. |
| `--bare` | ❌ | ❌ | Skips CLAUDE.md / hooks / MCP / skills / plugins auto-discovery. Skipped because we *do* want the repo's CLAUDE.md to influence Claude (if the repo ships one). Reconsider per-repo if the auto-discovery cost matters. |
| `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` (exec env) | ✅ | ✅ | A `-p` run otherwise stays open, silent on stdout, while a background command is still running ([headless docs](https://code.claude.com/docs/en/headless#background-tasks-at-exit)), so a leftover dev server trips the 5-min idle cap and fails a finished task. Off, every command finishes or stops within the turn. |
| `CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1` (exec env) | ✅ | ✅ | Undocumented; found in the CLI binary. The CLI otherwise fetches remote feature flags at start and caches them in the home volume, and they decide part of its tool list: with them it offers `PushNotification`, without them it doesn't. A session would then see tools that depend on whether this or an earlier session in the task reached the internet, and a cassette recorded with one list misses on the other. Off, the list is the CLI version's defaults, the same in every session. It also turns off any other remotely gated CLI behaviour; the probe that chose it measured only the tool list. |

**Shutdown contract.** Stream-json input mode uses **stdin EOF as the CLI's graceful-shutdown signal**. Both runners write one user frame and close stdin immediately; the CLI emits `result` and exits, because no background work is left to wait for (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` above). The contract is pinned by `src/agent/coding/claude-cli.integration.test.ts` against `cogmo-devbase:test` over `LocalDockerSandboxClient` (dockerode-hijacked stream): the test writes one user frame, closes stdin, and asserts both plan + execute flows emit `complete` within 4 min — well under the CLI's 5-min idle backstop. `stdin.end()` flows through dockerode's hijacked stream as a real pipe close, and the CLI needs that pipe: `claude` 2.1.138 silently exits 0 when its stream-json input is a regular file. The behaviour was originally cross-checked against `@anthropic-ai/claude-agent-sdk` (the official Node SDK published by Anthropic): the `query()` API's single-turn path closes stdin after writing the input message, then awaits the CLI's `result` event before exit. Re-verify against the SDK at any CLI version bump.

**External reach.** What can actually escape the sandbox today:
- **`git push`** — from verify's publish session and teardown's push container only, bounded by the PAT's GitHub scope. The PR is opened by the Cogmo process, not in a container. Mitigation: provision the bot account with write access only to repos in `coding_repos`.
- **Outbound HTTP** — the container has network egress. Cost surface (API spend), not safety surface.
- **`docker run` via the proxy** — child containers inherit the proxy policy (no privileged, no host-net, no host-path; `no-new-privileges`, and capabilities from a fixed allowlist); same cap as the parent.

No deny list, no auto-approve, no decision log, no Telegram inline keyboard, no `coding_tool_decisions` table. The user sees `tool_call` / `tool_result` events render in the task's progress stream — observability without runtime pause-points.

### Merge gate `[confirmed]`

The final artifact is a **ready-for-review PR**. Cogmo never pushes to `main` and never merges — the merge is the human-approval gate. The skills repo is the exception: its PR is a record, and register advances `main`: for a draft once its owner approves the deploy, and for another task on that repo when its PR opens, without a tap unless the risk tier is `approve` ([skills.md → Authoring pipeline](skills.md#authoring-pipeline-proposed)). The PR opens ready rather than as a draft: creation is already gated on the verify step passing, the sole reviewer is the user, and the draft state would only add a manual "ready for review" click (and suppress review-request notifications and some CI configurations) without guarding anything the merge gate doesn't. The user reviews the diff in GitHub Mobile (or desktop) using their normal review flow — branch protection, required checks, and reviewers apply.

## Git Identity `[confirmed]`

**P1 (slice 4):** Fine-grained PAT + Ed25519 SSH signing keypair on a dedicated `cogmo-bot` GitHub account. The PAT and signing key for one bot account are inseparable — they're stored as a single JSON-encoded bundle (`{ pat, sshPrivateKey, sshPublicKey, login, id }`, validated by `GitHubIdentitySchema`) in Cogmo's `secrets` table under the name `github_identity:<name>`. The setup wizard provisions `github_identity:default`; multiple identities can coexist and each repo selects one via `coding_repos.identity_name`.

**Setup wizard (slice 4.0b):** prompts for the PAT, validates against `GET https://api.github.com/user`, generates an Ed25519 keypair via `micro-key-producer/ssh.js` (returns OpenSSH-armored `privateKey` + `publicKey` strings + SHA-256 fingerprint), and prints the public key with a `https://github.com/settings/ssh/new` link instructing the operator to install it as a **signing key**. The private key never leaves the encrypted DB. Non-interactive setup accepts `COGMO_GITHUB_PAT` (with `_FILE` variant); pre-supplied private keys are not yet importable (slice 4 always generates a fresh keypair and prints the public key for installation).

**Per-task delivery (slice 4.0d):** the PAT is materialised into a per-task `GIT_ASKPASS` helper file under `${SANDBOX_ASKPASS_DIR}/<task-id>/` (default `/var/lib/cogmo/askpass/`); the SSH private key is dropped alongside and referenced per-invocation via `git -c gpg.format=ssh -c user.signingkey=<path> commit-tree -S`, in the scratch repository of verify's publish session. Both files exist from that session's create to its release.

**SSH commit signing:** OpenSSH key + the per-invocation `-c gpg.format=ssh -c user.signingkey=<path>` flags above. Commits show "Verified" on GitHub once the public key is registered as a *signing key* on the bot account. No GPG faff.

**P2+:** Migrate to GitHub App with installation tokens. Short-lived tokens per task, cleaner audit trail, standard practice (Dependabot, Renovate, Copilot cloud agent all use this). Deferred because App setup is fiddly for a one-user tool and P1's PAT model is functionally equivalent for audit trail + signing.

### Credential delivery: disk vs vault socket

Two viable patterns, each with real costs:

**A. Disk-based credential helper (built, for git alone)** — a per-task askpass directory on the host, mounted read-only into the one container that pushes. No `~/.git-credentials` or `~/.netrc` is written, so `gh`, `npm`, `pip` and `curl` in a container have no credential.

- ✅ Zero custom code — every CLI already understands these files.
- ✅ Easy to debug — `cat` reveals state.
- ✅ Works uniformly across git, gh, npm, pip, curl, cargo.
- ❌ Credentials sit on disk for the task's lifetime. If the container is breached or a backup captures the layer, they leak. Our no-dump worktree policy mitigates the backup path; layer snapshots remain a small residual risk.
- ❌ A rogue subprocess can read the files and exfiltrate before teardown.

**B. Vault socket (P2+ proposal)** — a helper binary inside (or adjacent to) the container exposes credentials on a Unix socket. `GIT_ASKPASS` becomes a tiny script that `curl`s the socket. Backed by Cogmo's encrypted secrets store.

- ✅ Credentials never land on container disk. Revocable instantly by closing the socket.
- ✅ Per-task scoping is natural — socket path identifies the task, same mechanism as the Docker proxy.
- ✅ Matches Cogmo's capability-interface philosophy: tool asks for credential, vault decides.
- ❌ ~200–300 lines of custom code (helper binary + client shim). Yet another moving piece.
- ❌ Compat drift — every tool that needs auth must funnel through a helper Cogmo controls. Git via `GIT_ASKPASS` is easy; `npm` / `pip` / `cargo` may need per-tool helpers or environment shims.
- ❌ Harder to debug — auth failures surface as opaque "permission denied" from the client.

**P1 decision: ship pattern A.** Pair it with short-lived PATs (fine-grained, per-repo, quarterly rotation on the bot account) and aggressive teardown. Revisit vault socket in P2 alongside the GitHub App migration, when we'll have installation tokens that auto-expire in 1 hour and benefit most from no-disk storage.

**Slice 4.0d wiring (concrete shape).** The `publish` create provisions a per-task askpass directory; teardown's push container gets one with the PAT alone:

```
${SANDBOX_ASKPASS_DIR}/<rootTaskId>/       (parent dir is 0700)
  helper           0755  — `#!/bin/sh; exec cat '/tmp/cogmo-askpass/pat'`
  pat              0644  — bot account's fine-grained PAT
  signing-key      0600  — OpenSSH-armored Ed25519 private key (ssh-keygen -Y sign refuses anything broader)
  signing-key.pub  0644  — corresponding `ssh-ed25519 ...` line
```

Helper script + PAT + public key are world-readable so the container's non-root CLI user can read them through the bind mount under runtimes that map container-uid to a host subordinate-uid (plain runc with userns, idmapped mounts without shift). Confidentiality stays with the parent dir's `0700`. The signing key is `0600` by necessity — `ssh-keygen -Y sign` refuses to load a key with broader permissions and aborts.

The directory is bind-mounted **read-only** at `/tmp/cogmo-askpass/` inside the container. `provisionAskpass` returns env vars to thread into `exec` — `GIT_ASKPASS=/tmp/cogmo-askpass/helper` and `GIT_TERMINAL_PROMPT=0`; commit signing happens via `git -c gpg.format=ssh -c user.signingkey=/tmp/cogmo-askpass/signing-key` (env vars don't drive the signing path). The sandbox client's `deleteByTaskId` calls `cleanupAskpass` in its `try/finally`, idempotent under retries and a no-op when the directory was never provisioned. See `src/sandbox/askpass.ts`.

## Repo Registry `[confirmed]`

Repos are first-class. A repo must be registered, in Telegram with `/repo add`, `/repo list` and `/repo remove`, before Cogmo will work on it. There is no CLI command for it.

**Telegram surface (slice 4.0c):** `/repo add` with no positional args opens a guided three-step dialog (name → remoteUrl → confirm). On confirm Cogmo clones the remote into `${COGMO_REPOS_DIR}/${name}` itself, threading the default GitHub identity's PAT through a one-shot `GIT_ASKPASS` helper (host-side, wiped on completion — see `src/secrets/git-askpass.ts`). The positional `/repo add <name> <path> <url>` form stays for scripting and for already-cloned repos (no PAT, no clone, just register).

Each repo has columns for these, and `/repo add` sets none of them:

- **Devcontainer** `[proposed]`: nothing parses `.devcontainer/devcontainer.json`, and the column is null for every repo, so every task runs `cogmo/devbase` (node, python, common CLIs, claude).
- **Allowed backends**: always `claude`, and not read.
- **Test command**: `/repo add` stores the no-op `true`, so verify passes without testing anything until the operator sets `verify_command` in the database.

## Memory Layers `[proposed]`

Four layers, clean separation:

| Layer | Scope | Storage |
|-|-|-|
| **In-session** | A single CLI invocation's rolling context | Claude/Codex's own session file, resumed via `session_id` |
| **Task** | The lifetime of one `coding_tasks` row — plan, approval, resource usage | Cogmo DB |
| **Task-runner (user-global)** `[proposed]` | Cogmo's task-runner guidance, coding-profile steering rules | `~/.claude/CLAUDE.md` in the per-task home volume, rendered from template at task start |
| **Repo-knowledge** | Cross-task facts about a repo — "tests always require PG running", "this module is getting rewritten" | The target repo's own `/workspace/CLAUDE.md`, authored by humans or proposed by Cogmo as a `CLAUDE.md`-edit coding task |

**Why repo-knowledge lives in the repo, not in Hindsight.** The natural sink for a fact like "this repo needs PG running for tests" is the place humans and Claude Code both already look — the repo's `CLAUDE.md`. Putting it in a Cogmo-private vector store creates a shadow copy of information the repo should own, splits the canonical source from the one humans read, and adds a Hindsight dependency for coding that its vector-recall shape doesn't particularly fit. Hindsight stays scoped to conversational memory.

**Observer for coding tasks** ([memory.md](memory.md)) runs post-task but its sink is a proposed `CLAUDE.md` edit, filed as a small follow-up coding task (`trigger_source = 'evolution'`, goal like "update `CLAUDE.md` with lesson from task `<id>`: `<fact>`"). The usual PR gate applies. The skills repo is excluded: its `CLAUDE.md` is Cogmo-owned and generated ([skills.md → Verify stage](skills.md#verify-stage)), and every coding task on it belongs to a draft. Humans review and merge, and the knowledge then loads natively on every future task via Claude Code's project-tier memory. No separate store, no dual-writes, no recall-filtering.

This reuses the whole coding-delegation pipeline (sandbox, plan gate for user triggers, PR) for its own metacognition, which keeps one pattern rather than two.

## Base Image `[proposed]`

**`cogmo/devbase`** — the default task container image when a repo has no `.devcontainer/`. Contents:

- Node 26 LTS + pnpm
- Python 3.12 + uv
- Common CLIs: git, gh, ripgrep, fd, jq, curl
- Claude Code CLI. Codex, Go and Rust wait for a task that needs them
- `[proposed]` `/etc/claude-code/CLAUDE.md` — managed-policy memory file containing Cogmo's non-negotiable invariants (see [Prompt Construction → Injected context](#injected-context)). To be baked into the image so the repo cannot override or remove it.
- Non-root user `vscode`, uid 1000 (the rootless daemon's user namespace maps it)

A task on the default `cogmo-devbase` image, which runs as a non-root user, can't install system packages: its container runs under `no-new-privileges`, which blocks `sudo`'s privilege elevation ([sandbox.md → Hardening](sandbox.md#hardening-proposed)). Until devcontainer parsing lands (progress.md), nothing sets a repo's image and every task runs `COGMO_DEVBASE_IMAGE`, so a deployment whose repos need more packages sets it to an image that has them.

Images are pinned versions in Cogmo's deployment; updates happen via image rebuilds, not in-container installs. Managed-policy memory updates = image rebuild, same cadence as toolchain updates. The toolchain pins (`claude`, npm, pnpm, uv) live in `docker-bake.hcl` alone: the Dockerfile declares its ARGs without defaults, and `docker-bake.integration.test.ts` holds the two to each other as `docker buildx bake --print` resolves them.

**Session-file layout is an upstream contract we depend on.** Claude Code writes sessions to `~/.claude/projects/<project-hash>/sessions/<session-id>.jsonl` (project-hash derived from the git repo root, not cwd). Resume correctness hinges on this layout. Mitigation:

- `cogmo/devbase` pins `claude` to an exact version; upgrades are explicit image rebuilds, never floating `:latest`.
- `claude-cli.integration.test.ts` plans and then resumes with the pinned CLI, so a layout change that breaks resuming fails there. No test asserts the file's path.

`[proposed]` Cache volumes would be mounted into the container according to the scoping rules in [sandbox.md → Cache volume scoping](sandbox.md#cache-volume-scoping): global shared volumes for integrity-checked download caches (`~/.npm`, `~/.cargo/registry`, `~/go/pkg/mod`); per-repo volumes for caches without ecosystem integrity (`~/.cache/pip`, `~/.cache/go-build`, Rust `target/`). Installed trees (`node_modules`, `.venv`) live in the worktree and are never cached cross-task.

## Progress UX `[proposed]`

One Telegram message per task, edited in place as the task progresses. Format:

```text
🔧 refactor steering rules to support per-channel scoping
   repo: cogmo · branch: cogmo/rvc1 · backend: claude
   
   ● plan approved · 4 files to edit · 2 new tests
   ▶ executing: edit src/agent/steering-rules.ts (3/4)
   
   tokens: 12.4k in / 3.8k out · elapsed: 2m14s
```

Editing one message keeps the chat clean and matches established patterns ([RichardAtCT/claude-code-telegram](https://github.com/RichardAtCT/claude-code-telegram), [gergomiklos/heyagent](https://github.com/gergomiklos/heyagent)).

Diffs are not rendered in Telegram. Link to GitHub for review. GitHub Mobile (since April 2026) natively supports reviewing Copilot cloud-agent diffs from a phone — Cogmo PRs use the same surface.

### Progress stream `[confirmed]`

The orchestrators publish progress into `CodingStreamingRegistry` (`src/agent/coding/streaming-registry.ts`), an in-process fan-out: text deltas arrive at chat cadence, too often for events, whose payloads would also put model text into workflow history, and the orchestrators and the Telegram adapter share one process. The plan run writes through `planStream(taskId)` and the execute run through `executeStream(taskId)` (`progress-stream.ts`), and each activity that has something to show takes the handle itself. A run that ends in failure posts its last notice through `notifyCodingStream`, built from the row. On `coding/task/start`, the Telegram adapter subscribes one renderer per task and chat with an active session on the task's conversation (`progress-subscriber.ts`). The message ends at execute: verify publishes nothing, and its outcome isn't rendered.

The registry holds a task only while something is subscribed to it, and the task's status in the database is the backstop that releases it:

| What arrives | What the registry does |
|-|-|
| A publish to a task with no subscriber | Drops it. Publishing holds nothing, so a retried activity can at most repeat a notice. |
| `failed` | Releases the task, then delivers the event to the subscribers it had. |
| `execute_complete`, success | Releases the task, then delivers the event to the subscribers it had. |
| `execute_complete`, failure | Delivers it. The `failed` the orchestrator publishes right after carries the reason and ends the stream. |
| No event: Revise or Cancel at the plan gate, `reconcileCodingRun` | The sweep releases a task the database reports terminal or gone (`findEndedCodingTasks`, which reads only id and status) at two consecutive sweeps. A sweep that finds it live starts the count again. The second sweep is the grace the orchestrator's final event gets after its status write. |

`CodingStreamingRegistry.create` starts the sweep on an unref'd ten-minute interval, and `close()` stops it at shutdown. It runs in the process that holds the streams, which a cron function can't guarantee once two processes overlap in a rolling deploy. One sweep runs at a time, a sweep holding nothing skips the database, and a failed lookup is logged and retried by the next sweep. A status written terminal by anyone but the publisher while the stream is live (a future `/cancel` during planning, say) drops the events published after the sweep's grace.

A task awaiting approval keeps its stream, so the execute phase edits the message the plan went to. Admission caps non-terminal tasks per repo, which bounds what the registry holds. Events aren't replayed: a subscriber sees what is published after it subscribes. A listener that throws or rejects is logged, and its siblings still get the event. The registry never awaits a listener, so one that hangs holds neither the orchestrator nor the task. A process restart loses every subscriber: the task runs on, and its message stops updating.

## Failure Modes `[proposed]`

| Failure | Handling |
|-|-|
| Plan LLM output unparseable | The task fails `no_plan_produced`; nothing is retried |
| Subscription rate-limited `[confirmed]` | The task fails `usage_limited`, naming the reset ([Draft tasks](#a-usage-limit-confirmed)). The user can delegate it again once the window resets. |
| Tests fail in post-hoc verify | Hand the output to a fix pass, two per task at most ([Tests without credentials](#tests-without-credentials-confirmed)); with none left, mark task `failed` with the verify output. Nothing was published but a WIP ref; the user delegates again. |
| Register would refuse a skills-repo tip `[confirmed]` | The pre-submit's dry run finds it before the PR opens and hands the findings to a fresh execute session, at most twice; then the task fails `presubmit_refused` ([Skills-repo pre-submit](#skills-repo-pre-submit-confirmed)) |
| Git push rejected (non-ff, protected) | Report error, do not force — user decides how to reconcile |
| Task container crash | Mark task `failed`; sandbox reaper cleans up orphans; a failed task can't be resumed |
| Cogmo restart mid-task | Sandbox crash recovery reconciles containers on boot. A run between activities resumes from history, and a parked task waits for its trigger. A run cut off in a session is *not* resumed: it fails the task `run_terminated` and its exit cleans up ([Sandbox, restarts and deploys](#sandbox-restarts-and-deploys)), which avoids silent side effects after a long outage. |
| Worker stops mid-activity | The activity's heartbeat or start-to-close timeout; the run fails the task `run_terminated` and its exit removes the containers ([Sandbox, restarts and deploys](#sandbox-restarts-and-deploys)). A run whose own exit can't run is finished by [the lane's report](#the-lanes-report). |

A task waiting on a human tap is not at risk once its plan run completes: no run is held open there, and the Approve tap's `coding/task/plan-approved` starts `coding-task-execute` as a new run. A run that dies before its hand-off is reconciled by [the lane's report](#the-lanes-report). The gate has no timeout: the human wait lasts until Approve, Revise or Cancel. Approve stamps `plan_approved_at` and records the hand-off owed in the same transaction, which the relay sends; the execute run's claim moves the task out of `awaiting_approval`, so a refused trigger leaves it there until a later tap re-records it (`planGateEmission`), an operator retries it, or the task is cancelled. Execute waits on no prompt either: under `bypassPermissions` the CLI resolves every tool call in the sandbox ([Sandbox isolation](#sandbox-isolation-confirmed)).

`coding/task/failed` carries one id per task, `task-failed-<taskId>`, and its consumer `coding-announce-task-failure` ([`src/agent/coding/leaf-functions.ts`](../apps/server/src/agent/coding/leaf-functions.ts)) runs once per task; a new consumer keys its run on `taskId` the same way.

## Why this design `[confirmed]`

Lines up with documented industry patterns (late 2025 / Q1 2026):

- **Plan-first gating** is standard — Claude Code's plan mode, Cursor's plan mode, Cursor Auto's classifier-reviewed actions all converge here.
- **PR as merge gate** is universal — GitHub Copilot coding agent, Devin, Cursor background agents all end tasks with a PR rather than trying to render diffs in chat. (Multi-tenant products open drafts because their PRs land in repos with many watchers; Cogmo opens ready-for-review since the single user is the only reviewer — see Merge gate.)
- **Worktree-per-task** is Claude Code's own `-w` flag shape and Codex's experimental multi-agent pattern.
- **Session resume** via `--resume` or `--continue` is both CLIs' native feature — use it, don't reinvent.
- **Telegram UX** patterns (inline approvals, progress-in-one-message, ANSI stripping) are well-trodden in the reference bots.

## Implementation Phases `[proposed]`

Ship order. Each phase is independently useful — stop at any point and the prior phases still work.

### P1 — core loop

1. **Sandbox primitives.** `containers`, `cogmo_instances`, `networks`, `volumes` tables; sibling-container creation against the host daemon under `runc`; label injection; root-task cascade on teardown; reaper cron (TTL + orphan + stale-row passes). Proxy is **body-level pass-through** on `POST /containers/create` (no `HostConfig` filtering yet — P2 adds the Privileged/NetworkMode/Binds/CapAdd denies). Endpoint-category blocks (`/swarm/*`, `/plugins/*`, `/nodes/*`) are *always on* regardless of phase — they're structural, not body policy.
2. **Claude backend, plan-only.** Subprocess wrap with `--permission-mode plan`, JSONL parsing, session capture. Stream plan text to Telegram. Emit `plan_ready` with inline keyboard. No execute path wired yet.
3. **Plan approval + execute.** Approval writes `plan_approved_at`, orchestrator resumes the session via `--resume <sid>`. Text-delta streaming into a single edited Telegram message. Tool calls render as observability events (`tool_call` / `tool_result`); the sandbox container is the security boundary.
4. **Verify + push + PR.** In-container `pnpm typecheck && pnpm lint && pnpm test`, git commit + sign + push, `gh pr create`. Teardown policy (worktree persistence table) executes. Resource usage written to `coding_tasks.resource_usage`.

After (5): end-to-end working flow for the single-backend, trusted-repo case.

### P2 — breadth + hardening

6. **Codex backend.** Second `CodingBackend` impl, same interface. Selection per-task via `coding_tasks.backend`.
7. **Proxy policy enforcement.** Deny `Privileged`, `NetworkMode=host`, out-of-scope host binds, dangerous caps. Runtime injection. Registry allowlist.
8. **Devcontainer parsing.** Full `.devcontainer/devcontainer.json` support via the devcontainer CLI or equivalent — `image`, `features`, `postCreateCommand`, forwardPorts. Falls back to `cogmo/devbase` when absent.
9. **Vault socket for credentials.** Replace disk-based `.git-credentials` with a per-task Unix socket helper. Enables short-lived GitHub App installation tokens without writing them to disk.
10. **GitHub App migration.** Replace bot PAT with a Cogmo GitHub App and installation tokens. ~1-hour token expiry, per-task minted via the App's private key.
11. **Extract sandbox proxy to sidecar.** Second subcommand on the same image (`cogmo sandbox-proxy`), communicating with `cogmo serve` over tRPC. See [sandbox.md → Deployment Topology](sandbox.md#deployment-topology-proposed). Triggered when an in-process crash first disrupts a live task.
12. **Automated self-modification surface.** For `trigger_source IN ('evolution', 'signal_pipeline')`, expose read/write access to non-code configuration — `steering_rules`, `profiles.base_prompt`, and similar DB-backed assets — as direct domain operations, not through coding-delegation. Data changes don't need a diff, a PR, or a sandbox; they're atomic DB writes gated by which evolution stage holds the capability. Code/skill changes continue to flow through coding-delegation with its PR gate. Specified properly in [evolution.md](evolution.md); this phase is the wiring from evolution stages into those capabilities.

### P3 — polish

13. **Parallel tasks on the same repo.** Raise `max_concurrent_tasks` past 1; add the install-lock (Concurrency option B) on shared cache volumes. Narrow the lock to known racers (pip) after measurement (option C).
14. **BuildKit policy enforcement.** Basic `buildx` works from P1 via transparent pipe on `/session`. This phase adds gRPC-level inspection via the BuildKit SDK for fine-grained policy — blocking `FROM` lines against unapproved registries, inspecting secret mounts, rejecting builds that would escape worktree scope.
15. **Observer repo-knowledge loop.** Post-task Observer extracts durable repo-facts and files a small follow-up coding task (`trigger_source = 'evolution'`) whose goal is to propose a `CLAUDE.md` edit, on any registered repo but the skills repo. Normal PR gate applies. Once merged, Claude Code loads the new knowledge natively on every future task — no Cogmo-private store.

Each phase has a clear "done" bar: the prior phase's feature works unchanged, and the new one is opt-in behind config (not a silent behavior change).

## Open Questions

_All resolved; placement of follow-on questions will be added here as they arise._
