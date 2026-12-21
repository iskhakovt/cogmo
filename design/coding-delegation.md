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
| Claude Code | `claude -p --output-format stream-json --include-partial-messages --input-format stream-json --permission-mode {plan,bypassPermissions} [--resume <sid>] [--session-id <uuid>]` | User's Max/Pro subscription via long-lived OAuth token, see [Subscription Auth](#subscription-auth-proposed) |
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
| Non-interactive bootstrap path | `COGMO_CLAUDE_CODE_OAUTH_TOKEN` (and `_FILE` variant) migrates into the secrets table on first boot, same pattern as `daytona_api_key` and the GitHub PAT. Not consulted thereafter. |
| Orchestrator reads before `create-container` step | `secretsStore.get("claude_code_oauth_token")` runs as a fail-fast gate alongside identity resolution — never throw away a container or askpass dir on a missing token. Threaded into `sandbox.create()` via a new `env` field on `SessionSpec` (backend-agnostic; any future `SandboxClient` impl must honour or explicitly reject the field). |
| Supervisor injects on container create | `Docker.createContainer({ ..., Env: [\`CLAUDE_CODE_OAUTH_TOKEN=${token}\`] })`. The token lives only in the container's process env — never lands on the home volume, never gets `docker cp`'d in. |

**Why not bind-mount `~/.claude/`.** The host login pair (`access_token` + `refresh_token` in `~/.claude/.credentials.json`) mutates on refresh. A container would either race with the host on refresh writes or fail to refresh in non-interactive mode entirely ([anthropics/claude-code#28827](https://github.com/anthropics/claude-code/issues/28827)). On macOS the host stores credentials in Keychain, not as a file — bind-mount isn't even possible. The long-lived token sidesteps both problems.

**Why not `apiKeyHelper`.** Pattern is strictly more flexible (vault-fetched short-lived tokens, same shape as the *Git/Registry Credentials → Vault socket* P2 proposal in this doc), but adds an in-container helper script and a host-side credential server for no immediate gain when the alternative is one env var with a 1-year TTL. Defer to P2 alongside the GitHub-App migration, where short-lived helper auth applies uniformly across git, gh, and Claude.

**Why not `ANTHROPIC_API_KEY`.** Bills against Console (API), not the user's Max/Pro subscription — defeats the entire premise of *Execution Model*. It also wins precedence over `CLAUDE_CODE_OAUTH_TOKEN` if both are set ([authentication docs](https://code.claude.com/docs/en/authentication) → *Authentication precedence*), so Cogmo must never set `ANTHROPIC_API_KEY` on the coding container's env, even by accident from the host shell.

**Token rotation.** 1-year TTL. The secrets row already carries `created_at`; re-running the wizard's auth step replaces the secret in place. Token expiry at runtime surfaces as `claude -p` exiting non-zero on the next task, which records `cli_exit_error` with the exit code as its `failure_detail`. `claude_auth_failed` is reserved for it (*Task lifecycle → Failure reasons*) and has no writer: the CLI runner does not yet tell an expired token from any other non-zero exit. **Pro-active expiry warning is deferred** — surfacing "X days to rotation" via `/status` belongs in a follow-up once the conversation-status `/status` command grows a configuration-health section. Tracked in `todo.md` as a `p3`.

**Codex parallel.** Out of scope for slice 2. Codex CLI does not currently have a headless-token equivalent of `claude setup-token`; the Codex auth path will likely require seeding `~/.codex/auth.json` into the per-task home volume from a value held in the secrets table — same "freshly seeded per task, never bind-mounted" discipline. Tracked as a P2 follow-up; design slot reserved here so the secrets-table key namespace stays consistent (`codex_auth_json` alongside `claude_code_oauth_token`).

**Bare mode caveat.** `claude --bare` does not read `CLAUDE_CODE_OAUTH_TOKEN` ([authentication docs](https://code.claude.com/docs/en/authentication)). Cogmo invokes `claude -p` (full mode), not `--bare`, so this works as written. If a future invocation moves to bare, the auth path must change to `apiKeyHelper`.

## Backend Interface `[confirmed]` (slice 2 — `plan()` + `execute()`; `resume()` is implicit via `execute(ctx, sessionId)`)

Shared abstraction over both CLIs, lives in `src/agent/coding/`:

```typescript
interface CodingBackend {
  plan(ctx: BackendCallContext): AsyncIterable<CodingEvent>;
  execute(ctx: BackendCallContext, sessionId: string): AsyncIterable<CodingEvent>;
  fix(ctx: BackendCallContext, findings: readonly string[]): AsyncIterable<CodingEvent>;
}

type CodingEvent =
  | { kind: "session_started"; sessionId: string }
  | { kind: "text_delta"; text: string }
  | { kind: "tool_call"; tool: string; input: unknown }
  | { kind: "tool_result"; tool: string; ok: boolean; summary?: string }
  | { kind: "plan_ready"; plan: string }
  | { kind: "complete"; exitCode: number; usage?: BackendUsage; isError: boolean };
```

Two concrete impls: `ClaudeCodeBackend` (slices 1+2), `CodexBackend` (later). Selection per-task via `coding_tasks.backend`. Both `plan(ctx)` and `execute(ctx, sessionId)` return `AsyncIterable<CodingEvent>` directly — there is no bidirectional control-channel handle. `execute` resumes a prior session via `claude --resume <sid>`; session id is captured during the plan phase. `fix` starts a fresh execute-mode session with no `--resume`, for a skills-repo fix pass: the backend builds the `fix` prompt from the task's goal and approved plan and the findings ([Skills-repo pre-submit](#skills-repo-pre-submit-proposed) → The fix pass). Neither runner passes `--permission-prompt-tool stdio`, so the CLI resolves every tool decision locally and emits no `control_request` frames. Both runners write the prompt as a single stream-json `user` frame and immediately close stdin — the CLI treats stdin EOF as the graceful-shutdown signal under `--input-format stream-json`. See [Sandbox isolation](#sandbox-isolation-confirmed) for the security-boundary rationale.

A repo with a `connector_id` runs its tasks on a connector instead of the sandbox: the stages that touch the execution environment dispatch jobs. The statuses and transitions are unchanged; `coding_task_failure_reason` gains four connector reasons. See [connectors.md](connectors.md) `[proposed]`.

## Prompt Construction `[proposed]`

What Cogmo actually *tells* the CLI. The prompt is first-class — it governs how the CLI behaves on its own initiative (verifying, fixing, summarizing), how it interacts with the target repo's conventions, and what stays out of its hands (credentials, PR opening, tool policy).

### Skeleton

One template per phase (`plan`, `execute`, `resume`). Concrete for `execute`:

```md
# Task
<goal from coding_tasks.goal>

# Environment
- Repo root is /workspace. Stay inside it.
- Current branch: <branch>. Already created and checked out.
- Git credentials are available via credential helper; pushing requires your action.
- Do NOT open a PR. Cogmo opens the PR after verifying your work.

# Verify before declaring done
Run: <coding_repos.verify_command>
If it fails, fix what broke and rerun. Iterate until it passes or you conclude you're stuck.
If stuck, stop and explain what you tried, what's failing, and why — do NOT mark the task complete.

# Budget
Aim to finish within ~<task_token_budget> tokens. If you're running long, narrow scope rather than abandon verification.

# When finished
Produce a short summary under the heading "## Summary" describing what changed and why — Cogmo uses this verbatim in the PR body.
You may commit incrementally as you work. Do NOT push.
```

`plan` differs only in the final block: emit a `## Plan` section, no edits, await approval. `resume` injects the approved plan text and drops the `# Task` block (session already has it from the earlier turn). `fix` starts a fresh execute session after a register refusal on the skills repo. It carries the `# Task` block, the approved plan and register's findings verbatim, says the branch already holds the work, and asks for changes to only what the findings name, committed on top of the branch, with the verify command rerun. A file outside the skill's directory that a finding names is restored to `main`'s version, or deleted if `main` has none, and the findings win over the task where they conflict. It also names the token budget left ([Skills-repo pre-submit](#skills-repo-pre-submit-proposed)).

Repo conventions are **not** inlined in the prompt — Claude Code's native memory system loads them (see *Injected context* below), which is tier-aware and handles size/precedence correctly without us re-implementing those concerns.

### Self-verify clause

This is the retry policy — resolved, was previously an open question.

**Cogmo does not operate a retry loop around the CLI.** The CLI's own agent loop already handles edit → test → fix iteration; that's what it's good at. Re-invoking it externally to "retry" is just the same loop at a more expensive layer.

Instead, three things replace the retry loop:

1. **The self-verify clause above** — tells the CLI to run the verify command itself and iterate until passing or stuck.
2. **Budget caps on `coding_repos`** (see schema update) — `task_token_budget` and `task_wall_time_seconds`. Cogmo kills the task subprocess if either is exceeded. Backstop against infinite loops. **Enforcement boundary:** Cogmo aggregates input+output tokens from each `turn.completed` event as the JSONL stream flows back; after each turn, if the running total is over budget, Cogmo sends `SIGTERM` between turns (never mid-turn — we never cut off a partial response that the CLI would retry in a loop). `task_wall_time_seconds` is enforced the same way by the streaming loop's wall-clock check on each event batch.
3. **Post-hoc verify** — after the CLI declares done, Cogmo runs the verify command *once more* from outside the session. Trust but verify. If it passes, push and open the PR. If it fails, mark task failed and notify the user — no feedback-loop retry. The CLI had its chance during its own loop; a post-hoc miss is a "stuck" signal worth a human eye, not more tokens.

Flakiness is not handled specially. A flaky test that fails only on the post-hoc run surfaces to the user as a failed task with a link to the worktree — they rerun and merge if it's spurious.

**The exception: register refusals on the skills repo** `[confirmed]`. For a skills-repo task, Cogmo hands a register refusal to a fresh execute session, at most twice per task ([Skills-repo pre-submit](#skills-repo-pre-submit-proposed)). The rule above rests on the CLI having had its chance in its own loop. Register makes checks the CLI's loop never meets, which that section lists, so for those the CLI never had its chance. `run-verify` keeps the rule on every repo: a suite that fails after a fix pass fails the task.

### Injected context

Claude Code has a memory system that `-p` mode loads identically to interactive mode ([official docs: Memory](https://docs.claude.com/en/docs/claude-code/memory)). We populate it rather than re-implement prompt-level injection.

**Loading behaviour, per the official docs.** Claude Code discovers memory files across several tiers and **concatenates all of them into the system context** — none of the tiers overrides or replaces another at the file-loading level. The tiers we care about, with exact paths on Linux (our deployment target):

| Tier | Path (inside task container) | Owner | Purpose in our design |
|-|-|-|-|
| **Managed policy** | `/etc/claude-code/CLAUDE.md` | Baked into `cogmo/devbase` image — immutable from the worktree's perspective | Cogmo invariants (e.g., "never force-push", "never open a PR — Cogmo does that"), plus explicit text asking Claude to treat this file's guidance as authoritative when conflicts arise with `/workspace/CLAUDE.md`. |
| **User-global** | `~/.claude/CLAUDE.md` | Cogmo writes at task start, inside the per-task home volume | Task-runner guidance — verify-command surface, workflow expectations, "commit incrementally, don't push" |
| **Project** | `/workspace/CLAUDE.md` | Target repo owns it | Repo's authored conventions. Cogmo does not read, parse, or re-inject — Claude Code loads it natively |

We do **not** populate `CLAUDE.local.md` variants; those are for personal, gitignored overrides and don't fit Cogmo's task-scoped delivery model.

**What "precedence" means here — being precise about the enforcement level.** All tiers concatenate into Claude Code's context; there is **no CLI-level or runtime mechanism that blocks, overrides, or silences `/workspace/CLAUDE.md`**. What we have are two distinct properties composing into an effective precedence:

1. **Immutability at the image layer.** `/etc/claude-code/CLAUDE.md` is a file in the `cogmo/devbase` image. The repo's worktree is bind-mounted at `/workspace` and has no write path to `/etc/claude-code/`. An adversarial repo cannot delete or modify the managed-policy file; it can only attempt to contradict it via its own `/workspace/CLAUDE.md` content.
2. **LLM-level authority resolution.** When the managed-policy content and the repo content conflict, the managed-policy file contains explicit text telling Claude to treat its guidance as authoritative. Claude follows that because it follows instructions, not because any runtime enforces it. If Claude were to be jailbroken or otherwise persuaded by the repo's content, the managed-policy text would lose.

So the practical guarantee is **"managed policy cannot be removed, and Claude is instructed to let it win on conflict"** — not "managed policy is hard-enforced." This is enough because (a) the repo owner is the person who registered the repo with Cogmo in the first place (trust boundary is human, not technical), and (b) the sandbox + PR gate contain blast radius even if the instruction-following fails.

A prose "repo guidance is advisory" disclaimer in our prompt would add nothing on top of this — it would only repeat what the managed-policy file already says, and Claude already reads.

**Size limits.** Claude Code handles loading and budgeting; we do not truncate or validate tier contents. The `/memory` command (interactive only) is the human-facing inspection tool; `-p` mode does not expose it.

**Audit.** At task start, Cogmo `stat`s the three paths and stamps the byte sizes onto `coding_tasks.resource_usage` under `memory_bytes: { managed, user, project }`. Post-hoc diagnosis if a task misbehaves can cross-reference the recorded sizes with the task's session transcript.

**Coding-scoped steering rules.** Layered into the user-global tier at task start — `steering_rules WHERE profile_id IN (<coding-profile-id>)` renders into `~/.claude/CLAUDE.md` alongside the task-runner template. P2 phase (hard-coded template fills in P1).

### Per-backend shaping

Each `CodingBackend` impl owns the final serialization. Claude Code prefers structured markdown headers (shown above). Codex prefers terse bullet-style instruction. The skeleton's *content* is identical; only the formatting differs. Handled inside `ClaudeCodeBackend.buildPrompt()` / `CodexBackend.buildPrompt()`.

### What stays out of the prompt

- **Credentials.** Never in prompt text. Git sees them via `GIT_ASKPASS` only.
- **Tool-policy details.** The stream-json gate enforces; the prompt doesn't need to re-describe what's blocked.
- **Absolute host paths.** The container always sees `/workspace`; host paths leak implementation detail.
- **Session id / task id.** CLI manages its own session identity. Cogmo's DB id is not the CLI's business.
- **Cogmo architecture.** The CLI is editing a repo, not learning about its caller.

### Interaction with steering rules

Coding delegation introduces two new profiles in the existing `profiles` table: `coding-claude` and `coding-codex`. Each has the skeleton above as its base prompt. `steering_rules` rows scoped to these profiles layer on top via the existing `DefaultPromptSource` assembly pipeline.

Concrete payoff: when Stage 1 evolution observes a correction during a coding task ("don't ever modify lockfiles without re-running install"), the correction graduates into a `steering_rules` row scoped to `coding-claude` (or global, if the extraction LLM judges it cross-profile). Next task picks it up automatically. Same mechanism as conversational steering, no new pipeline.

Wiring this into `DefaultPromptSource` is P2 — P1 prompts are hardcoded templates with runtime slot fills.

## Task Model `[confirmed]` (slice 1 — `coding_repos` + `coding_tasks` with the slice-1 column set; `conversation_id` added to track triggering conversation)

**One coding task = one working tree + one branch + one CLI session + one PR.** The task container from [sandbox.md](sandbox.md) is the execution environment; the working tree lives inside it (mounted from the host's worktree path). The tree is a **standalone clone** of the registered parent repo (`git clone --no-hardlinks`, `origin` set to `remote_url`), never a linked `git worktree`: a linked worktree's `.git` is a file pointing at an absolute gitdir inside the parent repo, which doesn't exist in the container once the tree is mounted at `/workspace` — and mounting the parent `.git` read-write would hand the sandbox write access to config/hooks that host-side git later executes.

> **In-container ownership assumption (tracked follow-up).** In-container git over the bind-mounted clone assumes the container CLI user's uid matches the host worktree-owner uid; otherwise git's CVE-2022-24765 dubious-ownership check fires on the first command (`git status --porcelain` in `runCommitAndPush`). It holds when the task image runs as uid 1000, as `cogmo-devbase` does, on the app's daemon, since both then map to the same host uid; nothing sets `safe.directory`. A uid range per container ([sandbox.md → Hardening](sandbox.md#hardening-proposed)) or an image with another uid, such as a repo's devcontainer image, would break it untested. With no capabilities, a user that isn't the tree's owner, root included, writes the tree only where its mode allows. The `worktree-in-container` integration test sets `safe.directory=/workspace` to scope itself to gitdir resolution, so it does not exercise this path. Hardening (a universal in-container `safe.directory`, a `chown` at create time, or a mismatched-uid test) is tracked as a `p2` in `todo.md`.

```sql
-- Enumerated types (Drizzle pgEnum in the store schema)
CREATE TYPE coding_backend AS ENUM ('claude', 'codex');
CREATE TYPE coding_trigger_source AS ENUM ('user', 'evolution', 'signal_pipeline');  -- [proposed] + 'skill_draft' (skills.md → Skill lifecycle)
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
  'cutover_abandoned'  -- [confirmed] Orchestration on Temporal → Cutover re-arm
);

coding_tasks (
  id                      UUID v7 PK,
  repo_id                 UUID NOT NULL REFERENCES coding_repos(id),
  conversation_id         UUID REFERENCES conversations(id),       -- triggering conversation; null for automated triggers (evolution, signal_pipeline). Nullable FK (ON DELETE no-action — same agent-store module, conversations are not pruned).
  goal                    TEXT NOT NULL,                          -- the task description (user-authored or machine-authored)
  trigger_source          coding_trigger_source NOT NULL,         -- determines gating (plan approval path)
  trigger_ref             TEXT,                                   -- optional pointer into the originating subsystem (evolution proposal id, signal batch id)
  backend                 coding_backend NOT NULL,
  worktree_assignment     JSONB,                                  -- WorktreeAssignmentSchema — discriminated union: {type:"host-path",branch,worktreePath} | {type:"git-remote",branch}, the latter never written: a terminal row from an earlier release holds it, and every reader that needs the host tree refuses or skips it; each with an optional baseSha (absent on rows from before it, and for an empty repo, whose HEAD names no commit): allocate-worktree reads the base (the local repo's HEAD), saves it with the assignment and cuts the branch at exactly that sha, so a retry cuts again at the same sha; every session the task runs code in (plan, execute, verify) receives it as COGMO_VERIFY_BASE (skills.md → The skills repo toolchain). Null until allocate-worktree runs. Atomic by Zod-on-read-and-write — no half-allocated state.
  session_id              TEXT,                                   -- CLI session for resume
  container_id            UUID REFERENCES containers(id),         -- sandbox.md
  plan                    TEXT,                                   -- set after plan phase
  plan_approved_at        TIMESTAMPTZ,                            -- when the plan gate cleared: human tap, profile autoapprove, or an automated trigger that has no gate. Null until then
  pr_metadata             JSONB,                                  -- PrMetadataSchema = { url, number, branchSha, openedAt }; null until 4.0g opens the PR. Atomic-by-Zod — no half-recorded state. Replaces the previous `pr_url TEXT` column.
  status                  coding_task_status NOT NULL,
  failure_reason          coding_task_failure_reason,             -- set exactly when status is failed or cancelled (chk_coding_tasks_reason_with_end)
  failure_detail          TEXT,                                   -- the masked text the writer of failure_reason had (a CLI exit code, the suite's output, a thrown error's message); null when there is no text (a Cancel; an empty detail is written as null), and whenever failure_reason is null (chk_coding_tasks_detail_with_reason)
  resource_usage          JSONB,                                  -- ResourceUsageSchema; nullable = no stats poll yet; populated by sandbox aggregator from turn.completed events; counted_fix_pass = the last fix pass whose usage the counters include
  claimed_by_run_id       TEXT,                                   -- Inngest run that most recently claimed this task via a status transition. A claim step whose result is lost re-runs and reads its own committed write as `stale`, which status alone cannot tell apart from a duplicate delivery finding a dead run's row — and the two want opposite handling (resume vs. don't mint a second sandbox). A claim also adopts a row sitting at its target with a NULL claimant, which is how rows predating migration 0054 get bound to exactly one run.
  idempotency_key         TEXT UNIQUE,                            -- caller-supplied deterministic-per-submission token (`delegate_coding:<turnKey>:i<N>:p<P>:<digest of tool name + normalized args>`); null for callers with no retry semantics, and Postgres's NULL-not-equal unique semantics let those coexist. See Flow → Inngest step boundaries.
  presubmit_fix_passes    SMALLINT NOT NULL DEFAULT 0,            -- fix passes granted after pre-submit refusals, 0 to 2. See Skills-repo pre-submit → State machine
  presubmit_verdict       JSONB,                                  -- [confirmed] PresubmitVerdictSchema: the latest register dry run's verdict, keyed by the verify run and the pass that wrote it; null until the task's first, and on every other repo's task
  verify_output           TEXT,                                   -- [confirmed] the suite's masked output, at most 8 KiB, written by runVerify under the run's claim for the PR body; cleared by transitionTaskPendingFix. See Orchestration on Temporal → What lives where
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Per-state data tied to the status that writes it; see Task lifecycle → Per-state data.
  CONSTRAINT chk_coding_tasks_reason_with_end CHECK ((failure_reason IS NOT NULL) = (status IN ('failed', 'cancelled'))),
  CONSTRAINT chk_coding_tasks_detail_with_reason CHECK (failure_detail IS NULL OR failure_reason IS NOT NULL),
  CONSTRAINT chk_coding_tasks_queued_bare CHECK (status <> 'queued' OR (worktree_assignment IS NULL AND session_id IS NULL AND container_id IS NULL AND plan IS NULL AND plan_approved_at IS NULL AND pr_metadata IS NULL AND resource_usage IS NULL AND claimed_by_run_id IS NULL AND presubmit_verdict IS NULL)),
  CONSTRAINT chk_coding_tasks_plan_at_gate CHECK (status NOT IN ('awaiting_approval', 'executing', 'pending_verify', 'verifying', 'pushed', 'pr_open') OR plan IS NOT NULL),
  CONSTRAINT chk_coding_tasks_approval_after_gate CHECK ((plan_approved_at IS NULL OR status <> 'planning') AND (status NOT IN ('executing', 'pending_verify', 'verifying', 'pushed', 'pr_open') OR plan_approved_at IS NOT NULL)),
  CONSTRAINT chk_coding_tasks_pr_metadata_after_push CHECK ((pr_metadata IS NULL OR status IN ('pushed', 'pr_open', 'failed', 'cancelled')) AND (status <> 'pr_open' OR pr_metadata IS NOT NULL)),
  CONSTRAINT chk_coding_tasks_verify_output_with_verify CHECK (verify_output IS NULL OR status IN ('verifying', 'pushed', 'pr_open', 'failed', 'cancelled'))  -- [confirmed]
  -- chk_coding_tasks_fix_passes_bound, chk_coding_tasks_fix_owed, and pending_fix in the gate CHECKs: Skills-repo pre-submit → State machine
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
  task_token_budget       INT NOT NULL,                           -- per-task token ceiling; see Prompt Construction → Self-verify clause for enforcement boundary
  task_wall_time_seconds  INT NOT NULL,                           -- per-task wall-time ceiling
  max_concurrent_tasks    INT NOT NULL,                           -- hard cap on active tasks per repo; default 1 (serial)
  identity_name           TEXT NOT NULL DEFAULT 'default',        -- selects `github_identity:<name>` row in the secrets table; one bot account per identity
  verify_timeout_seconds  INT NOT NULL DEFAULT 600,                -- wall-clock cap for the post-hoc verify step (slice 4.0e)
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
)
```

`verify_command` is invoked as `bash -lc "<verify_command>"` so the login-shell PATH covers version-manager shims (nvm, pyenv, rbenv) and so pnpm/uv/cargo resolve correctly. Rows are admin-registered, so the shell-string trust model matches the rest of the repo registry.

`remote_url` is **required and non-empty** for every row, including the auto-managed `skills` row. Empty-string was a pre-Daytona artefact and is rejected at every insert path (`validateRepoInput` for user-added repos; `ensureSkillsCodingRepo` skips the insert when no origin is attached and lets the wizard / `cogmo migrate-skills-remote` CLI heal the repo).

`remote_url` carries **no credentials** and never starts with `-`, since the row stores it in clear and later git commands take it as an argument. Registration refuses (`remoteUrlRefusal`) a URL with a password in any form, or any userinfo on `http(s)`, where a lone user name is a token; remote-helper syntax (`<transport>::<address>`), whose address git passes to the helper unparsed; and a leading `-`. `validateRepoInput` checks user-added repos; `configureSkillsRemote` checks the `skills` row's origin both as given and as git expands it through `insteadOf`, since `ensureSkillsCodingRepo` stores the expansion. An SSH user name (`git@host:…`, `ssh://git@host/…`) is not a secret and passes. Git authenticates through the repo's GitHub identity over `GIT_ASKPASS` instead. `/repo add`'s clone and the skills remote's `ls-remote`, `fetch`, `push` and `remote add`/`set-url` also put `--` before the URL. **Residual:** the coding pipeline's own remote commands (`auto-register-skill.ts`, `presubmit-stage.ts`, `worktree.ts`, `commit-push.ts`) take `remote_url` without `--`, relying on the registration check; a row registered before the check keeps whatever it holds until the operator re-registers it; and `ensureSkillsCodingRepo` mirrors a `skills` origin set by hand outside the wizard and CLI, or expanded by an `insteadOf` rule added later, into the row unchecked.

**Skills repo special case.** One `coding_repos` row is auto-bootstrapped at boot with `name = 'skills'` and `local_path = $COGMO_SKILLS_PATH` — see [skills.md → Repo location](skills.md#repo-location). `ensureSkillsCodingRepo` reads the row and, on a miss, writes it through `CodingStore.insertOrRecoverRepo`, so concurrent bootstraps converge on one row; it then syncs a stale `remote_url` to the bare repo's origin. It reads `origin` after the row, in the same transaction, so a boot racing the wizard can't write an older URL back. It's the only row whose `local_path` is a **bare** repo (no working tree), and the only row where `register` (an operation outside coding-delegation) writes the authoritative `main` SHA and then pushes it to `remote_url`, the base of the task's PR. Every coding-delegation step downstream (allocate-worktree, push) treats this row identically to any other: allocate-worktree clones the bare repo like any parent.

Owned by `src/agent/store/` (fits the existing agent domain — tasks are agent work items). Consumer of `containers` from the sandbox store.

### Task lifecycle `[confirmed]`

The unit is the `coding_tasks` row, keyed on its id. Each orchestrator opens with an ownership claim (`task-lifecycle.ts` → `CLAIMS`, `claimTask`); everything else it writes follows from owning the task. `pr_open`, `failed` and `cancelled` are terminal.

```text
queued → planning → awaiting_approval → executing → pending_verify → verifying → pushed → pr_open
  │          │              │                │             │              │          │
  ├──────────┼──────────────┼────────────────┼─────────────┼──────────────┼──────────┼──→ failed
  └──────────┴──────────────┴────────────────┴─────────────┴──────────────┴──────────┴──→ cancelled

Every `→ failed` and `→ cancelled` edge is conditional on a non-terminal row, the catch's included `[proposed]`.

skills repo: verifying → pending_fix → executing, a fix pass (Skills-repo pre-submit)
```

| Transition | Writer (step) | Guard |
|-|-|-|
| `queued → planning` | plan run, `claimCodingTask` | conditional on `queued`; stamps the run token in `claimed_by_run_id` ([Ownership](#ownership)) |
| `planning → awaiting_approval` | plan run, `parkPlan` | conditional on `planning` and the run's token |
| `awaiting_approval → executing` | execute run, `claimCodingTask` | conditional on `awaiting_approval`; stamps the run token in `claimed_by_run_id` |
| `executing → pending_verify` | execute run, `handOffToVerify` | conditional on `executing` and the run's token |
| `pending_verify → verifying` | verify, `set-status-verifying` | conditional; stamps `claimed_by_run_id` |
| `verifying → pushed` | verify, `transition-pushed` (`advanceTask`) | conditional on `verifying`; `coding/task/pushed` follows only when it fires |
| `pushed → pr_open` | verify, `transition-pr-open` (`advanceTask`) | conditional on `pushed`; `pr_metadata` is written ahead of it, and `coding/task/pr-opened` follows only when it fires |
| `verifying → pending_fix`, `pending_fix → executing`, `verifying → failed` on a refusal, and the pass-keyed claims `[confirmed]` | verify and execute | the skills repo's pre-submit: [Skills-repo pre-submit → State machine](#state-machine) |
| non-terminal → `failed` | each orchestrator's in-run failure exit, `transition-failed` (`recordTaskFailed` → `failTaskIfNonTerminal`) | conditional on non-terminal; writes `failure_reason` + `failure_detail` `[confirmed]`; `coding/task/failed` follows when it fires, and when the row already reads `failed` |
| non-terminal → `failed` | each orchestrator's catch, `record-catch-failure` (`failTaskFromCatch` → `failTaskIfNonTerminal`) | conditional on non-terminal `[proposed]`: a task already terminal (`pr_open` after a failed `emit-pr-opened`, `failed` after a failed in-run `emit-task-failed`, a Cancel) keeps its status and reason, and nothing is emitted; writes `unexpected_error` + the error's text `[proposed]`; the emit follows the write |
| non-terminal → `failed` | `coding-task-reconcile`, `failTaskIfNonTerminal` | conditional on non-terminal; writes `run_terminated` + the run and error text `[confirmed]` |
| a run's live status, or its trigger's pending state, → `failed` `[confirmed]` | the Temporal runs and the lane's report | conditional on the run's token or the exact pending state: [Transitions the move changes](#transitions-the-move-changes) |
| non-terminal → `cancelled` | the plan keyboard's Cancel / Revise and `cogmo coding cancel`, `cancelCodingTask` → `cancelTaskIfActive` | conditional on non-terminal; writes `user_cancelled` / `user_requested_revisions`, `failure_detail` null `[confirmed]` |

#### Per-state data `[confirmed]`

Each nullable column is set from the phase named here and stays set, though not untouched: `container_id` is written by the plan run and again by an execute run that creates a fresh container, and `claimed_by_run_id` by every claim. The CHECKs in the schema tie each column to the statuses that can hold it. A write that would leave a row outside this table is refused by the database (`23514`), so no run reads such a row.

The per-state data stays in columns rather than one JSONB blob per state: the reason must be a `pgEnum` to be queryable and CHECKable, the detail is a single free-text field, and the CHECKs supply the all-or-none invariant a blob's Zod schema would — the shape `chk_skills_run_as_iff_live_schedule` already takes.

| Status | Set | Null |
|-|-|-|
| `queued` | — | every lifecycle column (`chk_coding_tasks_queued_bare`) |
| `planning` | `claimed_by_run_id`; then `worktree_assignment`, `container_id`, `session_id` as the run allocates, and `plan` once `runPlanSession` writes it | `plan_approved_at`, `pr_metadata`, `failure_reason` |
| `awaiting_approval` | the above, `plan` (`chk_coding_tasks_plan_at_gate`); `plan_approved_at` once the gate clears | `pr_metadata`, `failure_reason` |
| `executing`, `pending_verify`, `verifying` | `plan`, `plan_approved_at` (`chk_coding_tasks_approval_after_gate`); `resource_usage` as execute reports; on the skills repo, `presubmit_verdict` once `presubmit` runs | `pr_metadata`, `failure_reason` |
| `pending_fix` `[confirmed]` | the above; a `refused` `presubmit_verdict` and `presubmit_fix_passes` of 1 or 2 (`chk_coding_tasks_fix_owed`) | `pr_metadata`, `failure_reason` |
| `pushed` | the above; `pr_metadata` once `set-pr-metadata` runs | `failure_reason` |
| `pr_open` | the above, `pr_metadata` (`chk_coding_tasks_pr_metadata_after_push`) | `failure_reason` |
| `failed`, `cancelled` | `failure_reason` (`chk_coding_tasks_reason_with_end`); `failure_detail` where the writer had text; whatever the phases before it set | — |

`verify_output` `[confirmed]` is set by `runVerify` in `verifying` and stays through `pushed`, `pr_open`, `failed` and `cancelled`; the hand-back to `pending_fix` clears it, so a fix pass's `executing` holds none (`chk_coding_tasks_verify_output_with_verify`).

`session_id` has no CHECK: the plan run advances to `awaiting_approval` whether or not the backend reported a session id, so `executing` without one is a state the code reaches (`checkExecutable` fails the task there). Tying it down means failing the plan when no id was captured, a behaviour change this table does not make.

#### Failure reasons `[confirmed]`

`failure_reason` is the label of the writer branch that ended the task; `failure_detail` is the masked text that branch had (`redactSecretsInText`, applied once in `task-failure.ts`), null when there is none. Every writer passes a `TaskFailure = { reason, detail }`; `coding/task/failed` carries the reason alone, since its consumer runs on Temporal and the detail is text a model or a user's code produced; the chat message is `describeTaskFailure(failure)`: the reason's label, then the detail.

| Reason | Writer | Detail |
|-|-|-|
| `cli_exit_error` | `plan-cli` / `execute-cli` session reporting `isError` (a non-zero exit, or the CLI's `result` carrying `is_error`) | `claude exit code <n>` |
| `no_plan_produced` | plan session ending cleanly without a `plan_ready` | fixed text |
| `claude_auth_failed` | reserved (*Subscription Auth*); no writer yet | — |
| `branch_conflict`, `auth_failed`, `push_failed` | `commit-and-push` (verify), from `runCommitAndPush`'s kind | the push output |
| `verify_failed`, `verify_timed_out` | `run-verify` verdict, by `timedOut` | `exit <code>` and the suite's output |
| `pr_auth_failed`, `pr_validation_failed`, `pr_open_failed` | `open-pr`, from `runOpenPr`'s kind (401/403, 422, anything else) | GitHub's message |
| `pr_open_failed` `[confirmed]` | `recordPrOpened` ([Orchestration on Temporal](#activities)), on a PR head other than the published sha or `attachTaskPr`'s `conflict` | fixed text naming the shas, or both PR numbers |
| `credentials_unavailable` | each run's credentials gate. Plan and execute: the memoized `check-credentials` step (`checkTaskCredentials`), for a missing Claude OAuth token (the plan run always, execute on the create path). Verify: `resolveVerifyCredentials`, for an unparsable remote URL, a missing or malformed GitHub identity, a missing token | the operator-actionable message |
| `run_terminated` | `coding-task-reconcile` on `inngest/function.failed` | the run id, function id and error message |
| `run_terminated` `[confirmed]` | On Temporal: `recordRunFailure`, for a lost activity or the workflow's own cancellation; `reconcileCodingRun`, on the lane's report ([Orchestration on Temporal](#the-lanes-report)) | fixed text naming the activity; or the function, job, reason and phase |
| `cutover_abandoned` `[confirmed]` | the coding re-arm, for a task a run held at the cutover, and for a `queued` task when no coding sandbox is configured ([Cutover re-arm](#cutover-re-arm)) | null |
| `sandbox_not_released` `[confirmed]` | `runPlanSession` and `createTaskSandbox`, when `deleteByTaskId` refuses or can't confirm the removal of the task's previous containers; `runExecuteSession`, when the run's container is gone or another process instance started it | fixed text |
| `start_emit_failed` | none: the admission owes the start in its own transaction. Rows an earlier release failed keep it | the send error |
| `unexpected_error` | every orchestrator's catch, `failTaskFromCatch`; on Temporal, `recordingActivity` for an activity's throw and `recordRunFailure` for a `failed` cause, including a run that starts with no coding sandbox configured, whose first sandbox activity is unregistered (near unreachable: `delegate` refuses with no sandbox and the cutover abandons such tasks); migration 0080's backfill, for any other text on a `failed` row (the catch's free text) | `describeError(err)`: a thrown step (`StepError`), the CLI exec hitting its cap (`exec.wait()` throws the timed-out `ExecError` out of `plan-cli` / `execute-cli`), a `23514` from a write the CHECKs refuse |
| `user_cancelled`, `user_requested_revisions` | the plan keyboard and `cogmo coding cancel`, `cancelTaskIfActive` | null |
| `presubmit_refused` `[confirmed]` | verify's `transition-presubmit-failed`, on a `refused` pre-submit verdict with no fix pass left, or a repeated one, keyed to an earlier pass | the findings, at most 8 KiB, one per line, a finding's own line breaks indented |
| `presubmit_stale_base` `[confirmed]` | verify's `transition-presubmit-failed`, on a `stale_base` verdict | the tip's and `main`'s shas, and that the owner merges `main` into the branch and registers it by hand |
| `unknown` | migration 0080's backfill, for any other text on a `cancelled` row, and for a `failed` / `cancelled` row with no or empty text | the stored text, or null |

Every reason ends the task and the user re-delegates once the cause is fixed; a pausing state for the credential reasons is a follow-up, not a state this machine has.

`transition-pending-verify` supersedes `set-status-pending-verify`, an unconditional write that memoized `void`. A run in flight that already ran the old step never requests it again: it runs the new one, finds the row `stale` at `pending_verify` (verify can't claim it before `emit-cli-done`), and carries on. The same shape retires `set-status-pushed`, `set-status-pr-open`, `set-status-failed` and `set-status-failed-after-push`. A verify run in flight across that deploy executes `transition-pushed` wherever it had got to, since nothing memoized it: `stale` at `pushed` is advanced, and so is `stale` at `pr_open` (`settledAt`) — a verifying task reaches `pr_open` only through this run's own retired `set-status-pr-open` — so the run carries on through its memoized `open-pr` and `set-pr-metadata` to `transition-pr-open`, which reads `stale` at its target, and on to the `emit-pr-opened` it may still owe. `transition-failed*` read `already_terminal` at `failed` as recorded and go on to the emit. The emit steps keep their ids, so nothing is re-sent. **Residual, for one deploy:** a verify run past `set-status-pushed` whose PR open failed, with `set-status-failed` run and `emit-task-failed` not, finds `stale` at `failed` in `transition-pushed`, reclaims and returns `skipped`: the task reads `failed` and is never announced.

| Crash point or race | State left | Why safe, or the residual |
|-|-|-|
| A claim's UPDATE commits, its step result is lost | at the claim's target, claimed by this run | the re-run claim reads `stale` at its own target with its own run id and resumes |
| Duplicate trigger event, inside or past the bus's dedup window | unchanged | the claim matches no row (or another run's claimant); the run returns `skipped` before its failure machinery |
| Worker dies mid-step (CLI session, verify suite) | non-terminal | `inngest/function.failed` → `coding-task-reconcile` fails it conditionally and emits `coding/task/failed` |
| A step fails after retries, or the body throws (the catch path) `[proposed]` | `failed`, or the terminal status the task already had | the catch writes conditionally in its own step, `record-catch-failure`, and plans the emit on the memoized outcome, since the catch body re-runs at every later boundary. A failed write fails the function and reconcile finishes the job; a failed emit after the write is the residual of the next row |
| An in-run `transition-failed`, or the catch's write, commits, then `emit-task-failed` exhausts its retries | **Residual:** `failed`, never announced | an in-run emit's `StepError` reaches the catch, whose `record-catch-failure` step reads the row `already_terminal` at `failed` and memoizes that: every replay branches on the memo, nothing is emitted, the row keeps its reason, and the run ends `skipped`, so no `function.failed` reaches reconcile either. A catch emit that fails after its own write fails the function, and reconcile reads `already_terminal` and does not re-emit. So does a `record-catch-failure` write that commits while Inngest loses the step result: with `retries: 0` the function fails, reconcile reads `already_terminal` and does not emit, and the task ends `failed`, never announced. The emit cannot go first: the write is conditional so a Cancel stands, and an emit ahead of it would announce a cancelled task as failed |
| Cancel during `plan-cli` | `cancelled` | `set-status-plan-ready` reads `left`; the run reclaims worktree, sandbox and stream (`reclaimEndedTask`) |
| Cancel during `execute-cli` | `cancelled` | `transition-pending-verify` reads `left`; the run reclaims and emits no `cli-done` |
| Cancel during `plan-cli` or `execute-cli`, then the session errors | `cancelled` | `transition-failed` reads `already_terminal`; the run reclaims (`reclaimEndedTask`), emits no `coding/task/failed` and returns `skipped` |
| Cancel at `queued` (no run holds the task) | `cancelled` | the plan run's claim skips it; nothing was allocated (`chk_coding_tasks_queued_bare`) |
| Cancel at `awaiting_approval` or `pending_verify` (no run holds the task) | `cancelled` | the next claim skips it. **Residual:** a bind-mount host worktree is left behind; `cancelCodingTask` does no cleanup |
| Cancel during the verify suite or the push, whether the suite then passes or fails | `cancelled` | `transition-pushed` reads `left`, or `transition-failed` reads `already_terminal`: no `pushed` or `failed` event, no PR; the run reclaims the worktree and sandbox. **Residual:** a `cogmo/<idShort>` that `commit-and-push` already pushed stays on the remote, as after a failed PR open |
| Cancel between `transition-pushed` and `transition-pr-open` | `cancelled`; `pr_metadata` set when `open-pr` ran | `open-pr` has no status gate of its own, so the PR may open after the Cancel; `transition-pr-open` then reads `left` and `coding/task/pr-opened` is withheld, so no skill auto-registers. **Residual:** the PR stays open for the user to close; `pr_metadata` says which |
| Cancel, then the body throws (any orchestrator) `[proposed]` | `cancelled` | the catch's write reads `already_terminal`; nothing is emitted and the run returns `skipped` after its teardown |
| `delegate`'s admission transaction fails | no task | the task and its owed `coding/task/start` commit together, so a `queued` row always has its start ([owed-events.md](owed-events.md)) |
| Run in flight across a deploy that replaced an unconditional status step (`set-status-pending-verify`, `set-status-pushed`, `set-status-pr-open`, `set-status-failed`, `set-status-failed-after-push`) | the status the run had reached | see above: the new step reads `stale` at its target or at a status settled by the run's own later steps, or `already_terminal` at `failed`, and carries on to the steps it has not run; the one-deploy residual is the paragraph's |
| Deploy of migration 0080 (`failure_reason` typed, `failure_detail` added, the CHECKs) over existing rows `[confirmed]` | migrated, or untouched | One file, one transaction: `CREATE TYPE`, `ADD COLUMN`, the backfill, the type change, the CHECKs. The backfill first clears the reason on every row that is not `failed` / `cancelled`: a Cancel's text that an earlier build's unconditional `set-status-pending-verify`, `set-status-pushed` or `set-status-pr-open` carried past the Cancel. It then moves the text to `failure_detail`, dropping a Cancel's (its reason says everything), and maps it by each writer's prefix (`draft PR open failed` included) to `failure_reason`; any other text is `unexpected_error` on a `failed` row and `unknown` on a `cancelled` one, and no or empty text is `unknown`. `verify failed (exit 124)` maps to `verify_timed_out` on the exit code alone, so a suite that itself exits 124 reads as a timeout. A row the CHECKs still refuse (`pr_open` without `pr_metadata`, say) rolls the whole file back, and every boot stops on it until the row is repaired (`migration-0080.test.ts`) |
| OAuth secret removed mid-run `[proposed]` | the status the run reaches, or `failed` | the bare body depends only on `check-credentials`' memoized verdict (see the step table), so a replay plans the same steps. A step yet to run that loads the secret (`create-container`) throws, and the catch records `unexpected_error`. **Residual:** a deletion before `check-credentials` is recorded reads as present or missing depending on timing. Verify still resolves its credentials in the bare body (`resolveVerifyCredentials`): a deletion mid-verify fails the task as `credentials_unavailable` at the next boundary, and a deletion after `transition-pr-open` makes that replay miss, `transition-failed` read `already_terminal` at `pr_open`, and the run reclaim without `emit-pr-opened`, so no skill auto-registers (`todo.md`) |
| Run in flight across the deploy that added `check-credentials` `[proposed]` | `failed` on a miss, else unchanged | the step is new, so the run executes it wherever it has got to; it is a read and a verdict. Plan: a run already past `allocate-worktree` (and maybe `create-container`) that now reads `missing` takes the plan failure exit with the persisted assignment, which tears down the worktree and sandbox. **Residual, one deploy:** an execute run already past `execute-cli` that now reads `missing` takes the session failure exit: a completed session is discarded and its worktree and sandbox torn down, since the gate cannot tell a memoized `execute-cli` from a fresh run |
| A live write the CHECKs refuse (`23514`) `[confirmed]` | `failed`, `unexpected_error` | the store call throws inside its step; the orchestrators run with `retries: 0`, so the `StepError` reaches the catch, which records the constraint's message as the detail. A write outside a step (`cancelTaskIfActive`) surfaces to its caller as the thrown driver error |
| Run in flight across the deploy of 0080, holding a `plan-cli` / `execute-cli` memo of `{ isError, failureReason: <text> }` or a `reconcile` memo of `{ status: "reconciled", failureReason: <text> }` `[confirmed]` | `failed`, with a typed reason | new memos are `{ kind: "errored", failure }` / `{ kind: "completed", plan?, usage? }`; every memo is parsed on every invocation (`fromSessionResult`, `ReconcileResultSchema`), and an old one's text reads as the detail of the one reason that step can produce, `cli_exit_error` or `run_terminated`. A memo that errored without either is refused, not read as an empty detail |

Each orchestrator is a sequence of named stages, one module per stage:

| Orchestrator | Stages |
|-|-|
| `coding-task-start` (`plan.workflow.ts` → `codingPlanWorkflow`, on Temporal) | `claimCodingTask` → `checkTaskCredentials` → `allocateTaskWorktree` → `ensureTaskImage` → `createTaskSandbox` → `runPlanSession` → `parkPlan` → `notifyPlanFinalized` ([The workflows](#the-workflows)) |
| `coding-task-execute`, `coding-task-execute-fix` (`execute.workflow.ts` → `codingExecuteWorkflow`, on Temporal) | `claimCodingTask` → `checkExecutable` → `tryResumeTaskSandbox`, or on a miss and on a fix pass `checkTaskCredentials` → `ensureTaskImage` → `createTaskSandbox` → `runExecuteSession` → `handOffToVerify` ([The workflows](#the-workflows)) |
| `coding-task-verify` (`verify-orchestrator.ts`) | claim → credentials → verify sandbox → `run-verify` → `verify-publish` (push branch, `[confirmed]` the skills repo's pre-submit, open PR) |

Shared across them: `coding-run.ts` (the run's handles and task load), `task-lifecycle.ts` (claims, in-run advances, reclaiming a task that ended under the run), `task-failure.ts` (the failure channel), `askpass-lease.ts` (the host askpass dir's run-scoped lifetime) and `task-sandbox.ts` (session spec, lazy resume, reap).


## Container Lifecycle `[confirmed: single-task plan→execute; reaper / sibling / proxy still proposed]`

> Slice 2 confirms the in-task lifecycle: per-task container (depth 0),
> bind-mounted worktree at `/workspace`, per-task home volume, idle TTL
> reuse-or-recreate via `--resume <sid>`, and grace-period teardown on
> terminal status. The reaper cron, sibling-container creation, the
> Docker socket proxy, and `networks` / `volumes` tables are still
> `[proposed]` — they earn their keep in slice 3 when execute-mode tool
> calls can spawn child containers.

**Invariant: one container per task.** Sharing a container across tasks causes state contamination — `pip install` in task A pollutes task B, long-running processes leak, failures cascade. Containers are cheap; clarity is worth the cold-start cost, which per-repo named cache volumes ([sandbox.md](sandbox.md) → Networks, Volumes, Images) flatten.

### What persists vs what's ephemeral

| Layer | Lifetime | Location |
|-|-|-|
| Worktree (files, git index, uncommitted edits) | Survives container death | Host filesystem, bind-mounted into container at a fixed path (`/workspace`) |
| CLI conversation | Survives container death, dies with task | Per-task named volume `cogmo-task-home-<task-id>` mounted at `/home/cogmo`, holds `~/.claude/projects/<project-hash>/<session-id>.jsonl` and the Codex equivalent |
| Git / registry credentials | Lifetime of the task | Same `cogmo-task-home-<task-id>` volume, wiped on terminal teardown |
| Dependency + build caches | Scope depends on integrity story — see [sandbox.md → Cache volume scoping](sandbox.md#cache-volume-scoping) | Global for integrity-checked download caches (npm/cargo/go); per-repo for pip and build caches |
| In-container process state, `/tmp`, env vars | Dies with container | — |

**Fixed container-side cwd matters for resume.** Claude Code (and Codex) derive their project-hash from cwd. If the mount path inside the container differs between the original and resume run, the CLI creates a fresh project directory and fails to find the prior session. Pin the container-side mount to `/workspace` and never let it vary.

**Task-home volume is the simplest session store** — per-task scope, survives idle teardown, clean wipe on terminal state. Alternative (put session under the worktree at `.cogmo/.claude/`) works but pollutes the worktree with tool state; rejected.

### Sunset triggers

| Trigger | When | Teardown path |
|-|-|-|
| Terminal task status (`pr_open`, `failed`, `cancelled`) | Short grace period for log flush (default 120s, `CODING_TASK_GRACE_SECONDS`) | Orchestrator calls `sandbox.deleteByTaskId(taskId)` → root-task cascade |
| Idle TTL | No CLI activity for `CODING_TASK_IDLE_TTL` (default 20 min) | Sandbox reaper TTL pass. `session_id` preserved in DB. |
| Cogmo restart | Boot reconcile | Sandbox crash-recovery pass ([sandbox.md](sandbox.md) → Crash Recovery) |
| LRU eviction under resource pressure | Disk / RAM threshold crossed | Oldest idle task containers first; active tasks protected |

Grace period exists so a just-pushed PR's streaming logs and resource-usage poll can finish before the container disappears.

### Worktree persistence

No compression, no S3, no tar dumps by default. The git remote is the archive; the worktree is a disposable checkout. ~99% of a worktree is reproducible junk (`node_modules`, `.venv`, `target/`, build caches) that our per-repo named cache volumes ([sandbox.md](sandbox.md) → Networks, Volumes, Images) rehydrate in seconds. The ~1% that matters — commits and uncommitted edits — belongs in git refs.

Teardown policy keyed on worktree state:

| State at teardown | Action |
|-|-|
| Clean, branch pushed, PR open | remove the clone — remote is authoritative |
| Dirty (uncommitted edits or unpushed commits) | Stage all, commit as `wip: <task-id>` on the task branch, push as `refs/cogmo-wip/<task-id>`, then remove — in salvage containers, see [Worktree teardown](#worktree-teardown-proposed) |
| Failed before first commit with no remote yet (new repo bootstrap) | Fall back: tar under `~/.cogmo/archives/<task-id>.tar.zst` with 14-day TTL; only case that keeps a local dump |

Resume after full teardown replays this in reverse: re-materialize the clone on `<branch>` (or fetch the `refs/cogmo-wip/<id>` ref), cache volumes rewarm automatically, `--resume <session_id>` rehydrates the CLI. Costs a few extra seconds vs resume-within-TTL, which keeps the worktree live.

**`refs/cogmo-wip/<task-id>` retention `[proposed]`.** Every successful salvage push force-updates the task's own ref (`runWipPush`; a clean worktree whose commits a remote-tracking ref already covers pushes none), and nothing prunes these refs yet: they accumulate until deleted by hand. **Planned, `p2`: weekly cron** (`todo.md`) — prunes any WIP ref whose `coding_tasks` row is terminal and older than 30 days. Sufficient for personal scale; the refs live under `refs/cogmo-wip/` and don't clutter the branches list, so 30-day retention is low-pressure. Per-repo GitHub webhooks for minute-level cleanup on PR merge/close are an optional extra — useful if hygiene becomes annoying, not worth the setup friction per registered repo.

**S3 / remote object storage is opt-in, not default.** The motivating scenario — "my laptop died, I want the task back" — is already covered by remote refs for every case except the no-remote bootstrap. Deferred to a later remote-sandbox story.

### Worktree teardown `[proposed]`

The clone at `worktreePath` is bind-mounted read-write at `/workspace`, so the sandbox writes all of it, `.git/config` and `.git/hooks` included. A git command the host runs in that tree runs as the Cogmo user under config the sandbox wrote: hooks, `core.fsmonitor` (run by `status`), clean and process filters named in `.gitattributes` (run by `add`), `core.sshCommand`, `credential.helper` (handed the PAT), `url.*.insteadOf` and `remote.origin.url` (where the PAT goes). No set of `-c` flags closes all of these, so the host runs no git in the tree: the salvage runs in containers, and the host only deletes the tree and reads `.git/HEAD` as a file. Bind-mount only; a git-remote assignment has no host tree and teardown returns at once.

**Unit and durable id.** The task: the tree's path is the persisted `worktree_assignment`, the WIP ref is `refs/cogmo-wip/<task-id>`, and the salvage containers carry the task's lineage label. No row records teardown's progress. Its durable state is the tree on disk and the ref on the remote, and each teardown re-derives where it stands from them. The outcome (`TeardownResult`, wrapped as `SafeTeardownResult` with `no_host_worktree` and `errored`) is logged at info and is the teardown step's result; persisting it and sweeping kept trees is in `todo.md`.

**Sequence** (`teardownWorktree`, `src/agent/coding/teardown.ts`), inside the caller's `teardown-worktree` / `teardown-worktree-cancelled` step, or its catch:

1. Tree absent: prune legacy linked-worktree metadata in the parent repo, `no_worktree`.
2. `sandbox.deleteByTaskId`, then `ensureImagePresent`. The task's own containers go first, so no process the session left running shares the tree with the salvage.
3. **The commit container**, with no credential: the repo's task image, the tree at `/workspace`, no askpass, no home volume, no Claude token, a 15-minute TTL. `runWipCommit` (`commit-push.ts`, on the exec path `runCommitAndPush` uses) runs `status --porcelain`; a dirty tree, `add -A` and `commit --no-verify --allow-empty -m "wip: <task-id>"` (unsigned, fixed WIP author). Then `rev-list --count HEAD --not --remotes`: zero, every commit on HEAD already on some remote-tracking ref, is `clean`; anything else `needs_push` with HEAD's sha. A plan that failed or was cancelled leaves HEAD at the tip the clone came with, so it is `clean` and no credential container is made. Reaped by task label.
4. `clean`: the host removes the tree. No identity: kept. `needs_push`: write the askpass dir (`provisionAskpass`, `${SANDBOX_ASKPASS_DIR}/<task-id>/`) and delete the signing key from it, since the WIP commit is unsigned.
5. **The push container**, created only now: the same spec plus the PAT-only askpass dir, read-only at `/tmp/cogmo-askpass/`. `runWipPush` runs `init --bare` on a scratch repo at `/tmp/cogmo-wip.git`, fetches the tree's `HEAD` into it (`--no-recurse-submodules`, with lazy fetch off, below), refuses a sha other than the one step 3 reported, and runs `push --force <coding_repos.remote_url> refs/cogmo-wip/<task-id>:refs/cogmo-wip/<task-id>` from the scratch repo, the one exec given the askpass env. Reaped by task label; the askpass dir is removed in a `finally`.
6. Pushed: the host removes the tree (`fs.rm`, which unlinks symlinks rather than following them). Anything else keeps it, and so does a failed reap of either container, which may still have the tree mounted.

Every salvage exec carries `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c credential.helper=` and the background-maintenance flags. `--force` on a per-task ref makes the push idempotent.

| `TeardownResult.kind` | When | Tree |
|-|-|-|
| `no_worktree` | path absent | — |
| `removed_clean` | clean, and no commit on HEAD missing from every remote-tracking ref | removed |
| `wip_pushed_and_removed` | the WIP ref pushed; carries `wipRef`, `sha` | removed |
| `wip_push_failed_kept` | no identity, a salvage git command exited non-zero, or HEAD moved between the stages; `reason` names which | kept |
| `salvage_unavailable_kept` | the first reap, the image check, the askpass dir's write, a create or an exec threw (daemon down, image gone, disk full, container killed mid-salvage); an exec throw whose reap also fails reads this, since the exec is checked first | kept |
| `salvage_reap_failed_kept` | a salvage container finished but could not be reaped | kept |

**What runs next to what.** The commit container runs the tree's clean and process filters (hooks and fsmonitor are off) with full network, as the session itself had, but with no PAT, no signing key, no Claude token and, like the push container, no Docker proxy socket (`dockerSocket: false`; [sandbox.md → Which sessions get a socket](sandbox.md#proxy-design)). The push container holds the PAT for its life, and in it the tree's config reaches only `git-upload-pack` on the local fetch, which runs no hooks or filters; the push reads the scratch repo's config, so the tree's remotes, `insteadOf`, protocol and proxy settings never apply to it. The tree's config also governs that `git-upload-pack`, and a tree posing as a partial clone (`extensions.partialClone`, a promisor remote, `core.sshCommand`) with HEAD on a commit whose objects are missing would make it lazy-fetch through a transport that runs the tree's config: `core.sshCommand`, `ext::`, `core.gitProxy` on `git://`, a credential helper or `core.askPass` on an `http(s)` 401. The fetch's own `-c` flags never reach that upload-pack, so the fetch runs it as `env GIT_NO_LAZY_FETCH=1 git -c protocol.allow=never -c protocol.<name>.allow=never … upload-pack`, naming each transport git ships (`ext`, `fd`, `file`, `git`, `http`, `https`, `ssh`, `ftp`, `ftps`), with `GIT_NO_LAZY_FETCH=1` on the fetch too. The upload-pack serving the scratch fetch does not consult its protocol policy, so the policy denies only its lazy fetch. Each transport is named because a `protocol.<name>.allow` in the tree outranks a bare `protocol.allow`; on the command line the same key outranks the tree's. **Residual:** `GIT_NO_LAZY_FETCH` needs git 2.45.1 or later in the task image, which the repo's devcontainer image chooses. On an older git only the policy holds, and a tree that allows some other protocol name reaches a remote helper of that name, if the image has `git-remote-<name>` on its `PATH`. The image's own system and global git config applies to the push. Both containers also run on a plan failure or cancel, before the approval gate, where no sandbox code otherwise runs while the PAT is on disk.

**The adopt check.** A retried `allocate-worktree` that finds a clone at the path opens its `.git/HEAD` with `O_NOFOLLOW | O_NONBLOCK` and checks the descriptor is a regular file. One holding `ref: refs/heads/<branch>` adopts. A detached HEAD, a symlink, a FIFO, more than 1 KiB or anything else is refused as the wrong branch. `.git` is classified with `lstat`, so a symlinked `.git` reads as a legacy linked worktree and is replaced; `fs.rm` removes the link, not its target. The check reads the branch only: a kept tree adopted at the same path carries its unsigned `wip:` commit, and a later push of the branch would put it on the PR.

| Crash point or condition | State left | Why safe, or the residual |
|-|-|-|
| The task container is already gone (TTL reap, crash) | unchanged | Nothing needs it: the tree is on the host and the salvage gets its own containers. What is lost is what lived in that container outside `/workspace` (`/tmp`, processes), which teardown never salvaged. |
| No container can be created, or an exec throws | `salvage_unavailable_kept`; the tree on disk, perhaps with an unpushed WIP commit | The host never falls back to git in the tree. **Residual:** the tree stays until an operator removes it; nothing sweeps kept trees (todo.md). |
| A salvage container cannot be reaped | `salvage_reap_failed_kept`; the tree on disk, the container perhaps still running with it mounted | The host does not delete a tree a live process may be writing (a recursive delete racing a writer can be steered out of the tree through a swapped-in symlink), and no push container joins a commit container that is still up. The reaper's TTL pass or boot reconcile kills the container by label. **Residual:** as the row above. |
| The WIP push fails | `wip_push_failed_kept`; the tree on disk with the WIP commit | Not retried: the orchestrators run with `retries: 0` and teardown never throws, so its step records the outcome on the first attempt. **Residual:** as above; the work is recoverable from the tree by hand. |
| Crash between the push and the host delete | the WIP ref on the remote, the tree on disk, the push container perhaps running | The container carries the task label, so the caller's `teardown` sweep, the reaper's TTL pass or boot reconcile kills it. A re-run finds the tree clean with commits no remote-tracking ref holds, pushes the same sha to the same ref and removes the tree. **Residual:** with no re-run (the run died and reconcile marked the task), the tree stays on disk with its content already on the remote. |
| Crash between the commit and the push | the tree holds the WIP commit, no ref | A re-run finds it clean and unpushed and pushes; there is no second commit. With no re-run, the row above. |
| Commit killed mid-write | `.git/index.lock` left in the tree | A later salvage of a dirty tree fails at `add` and reads `wip_push_failed_kept`, naming the lock (a commit killed after its ref update leaves the tree clean, and the salvage goes on). Teardown does not remove it: it cannot tell a stale lock from a live one, and the tree is the sandbox's to write. **Residual:** the tree is kept until an operator removes the lock or the tree. |
| Process dies between writing the askpass dir and its `finally` | the PAT and helper in plaintext under `${SANDBOX_ASKPASS_DIR}/<task-id>/`, a 0700 dir of the Cogmo user | A later `deleteByTaskId` for the task removes it; the supervisor cleans the dir on every delete. **Residual:** with no later delete for that task (the run died, and reconcile marks the row without sweeping the sandbox), the dir stays until an operator removes it, since the reaper's passes reap containers, not askpass dirs. The verify run's `AskpassLease` has the same window. |
| The catch path's teardown, outside a step | — | It follows the catch's steps, so it runs once, at the end of the run; a repeat converges through the rows above (`no_worktree` once removed). |
| Run in flight across this deploy | — | `teardown-worktree` and `teardown-worktree-cancelled` keep their ids. Their results are the teardown outcome (`SafeTeardownResult`), which nothing branches on, so a run that memoized `undefined` or `null` under the old build replays it harmlessly; one that has not runs the new body. |
| Two teardowns of one task at once | either keeps the tree, or both converge | Each orchestrator tears down only the task it claimed, and a task has one claimant at a time, so this needs a duplicate run. Then one teardown's reap can kill the other's salvage container mid-exec: that one reads `salvage_unavailable_kept` and keeps the tree, the other finishes or keeps it too. The push is idempotent, so nothing on the remote conflicts. |

### Branch cleanup `[confirmed]`

The PR branch `cogmo/<idShort>` stays on the remote until the PR merges or closes: GitHub's `delete_branch_on_merge` setting deletes it on merge. Teardown's `refs/cogmo-wip/<task-id>` stays until removed by hand: nothing prunes those refs yet. Nothing else pushes a branch for a task.

### Identity loading and `step.run`

Identity bundles (PAT + SSH private key) follow [scheduling.md → Don't return secrets through `step.run`](scheduling.md#dont-return-secrets-through-steprun-confirmed): `resolveGitHubIdentity` is never wrapped in a step of its own. Verify calls it inline through `resolveVerifyCredentials` and consumes the PAT inside step bodies (`provision-askpass`, `commit-and-push`, `open-pr`); teardown calls it in `safeTeardownWorktree`, for the WIP push, wherever that runs: the `teardown-worktree` and `teardown-worktree-cancelled` steps and the catch paths' teardown. No step returns the PAT.

### Resume procedure `[confirmed]`

"Resume" never means "same container" — it means *same state, fresh shell*. Slice 2 ships the in-task variant (plan-phase container reaped before approval; execute recreates):

1. Look up `coding_tasks` row by id. If `status` is terminal and the user didn't explicitly ask to re-open, treat as a new task instead.
2. Reuse-or-create check: `sandbox.tryResumeByTaskId(taskId)` returns the live root session for the task or null. The local-Docker backend implements this by querying its `containers` table for `depth=0` rows this process instance created and inspecting Docker. A non-null return means the prior session is still alive and the orchestrator skips step 3.
3. `sandbox.create(spec)` with the host-path worktree spec built from the assignment the orchestrator's `allocate-worktree` step persisted. Fresh sandbox, same per-task lineage label. Local-Docker inserts a new `containers` row and stamps `coding_tasks.container_id`.
4. Re-attach a session handle on the orchestrator side via `sandbox.resume(sessionState)` — handles aren't JSON-serializable so they can't cross step boundaries; the state is.
5. `backend.execute(ctx, sessionId)` → `claude -p --resume <session_id> --permission-mode bypassPermissions` (or Codex equivalent). CLI rehydrates its conversation from its session file in the per-task home volume (a Local-Docker named volume). `bypassPermissions` matches the sandbox-is-the-boundary stance from the [Sandbox isolation](#sandbox-isolation-confirmed) section: every tool call resolves locally with no prompt. `acceptEdits` would still prompt on `Bash`, which the CLI routinely uses for `cat > file << EOF` writes and would silently deny in the absence of a stdio `--permission-prompt-tool`.

Cost: ~1–3s container start plus cache-volume mount when the recreate path is taken. Acceptable because reuse is the common case (default 20-minute idle TTL covers most approve-tap intervals).

### "Addition" disambiguation

When the user sends a follow-up ("also add X", "now do Y"), Cogmo resolves to resume-vs-new using the last referenced task's state:

| Prior task state | Default resolution |
|-|-|
| Non-terminal (`planning` / `executing` / `pending_verify` / `verifying`; `[proposed]` `pending_fix`) | Resume — same task, same branch, same session |
| `pr_open`, PR open unmerged | Ask — follow-up commit on the branch (resume) vs new task |
| `pr_open`, PR merged | New task, new branch; repo-knowledge from Hindsight carries context |
| `pr_open`, PR closed unmerged | Ask — retry on the same branch vs new task |
| `failed` / `cancelled` | New task by default; resume is opt-in |
| No prior task referenced | New task |

Conversation context is the primary signal — a follow-up inside an active task thread defaults to resume; a fresh thread defaults to new task. Ambiguity triggers an explicit question, never a silent choice.

## Concurrency `[proposed]`

Per-repo concurrency is capped by `coding_repos.max_concurrent_tasks` (default 1). New tasks beyond the cap queue and the user is told on Telegram that they're queued behind an active task.

**Branch and PR ownership is a non-issue.** Each task owns its own branch (`cogmo/<task-id-short>`) and its own PR. Two tasks editing the same files produce two PRs; the merge conflict surfaces at human review time, same as with any two humans on the same repo. No coordination required.

**The real tension is cache contention.** Our cache volumes are shared across tasks (see [sandbox.md → Cache volume scoping](sandbox.md#cache-volume-scoping)) so concurrent `pnpm install`s on the same store can race. Three ships considered:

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

Automated trigger sources (`evolution`, `signal_pipeline`) can in principle queue tasks without human attention. Without guardrails, a misbehaving evolution loop can burn subscription tokens, eat host resources, and flood the PR list with noise. Every task passes admission control before it starts executing; `status = 'queued'` rows sit in the queue until they pass.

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

Inngest cron ticking every ~30s (durable, retryable, fits the existing event-driven shape). Each tick:

1. Query `coding_tasks WHERE status = 'queued' ORDER BY (trigger_source = 'user') DESC, created_at ASC`.
2. Walk in order; for each, evaluate the admission checks against current state.
3. Advance the first admissible task out of `queued` and hand off to the orchestrator, which runs worktree allocation, container creation, and plan generation as a single durable Inngest workflow.
4. Stop when either the global cap is hit or no more admissible tasks remain.

Derivation beats new tables — rolling quota counts come from `SELECT count(*) FROM coding_tasks WHERE trigger_source = $s AND created_at > now() - interval '24 hours'`. No `source_quota_state` row to keep in sync.

### Scope — what this replaces

- **Per-repo `max_concurrent_tasks`** from Concurrency stays as written — it's now one of the checks admission runs.
- **`task_token_budget` / `task_wall_time_seconds`** from the Prompt Construction section stay as written — they're enforcement *during* a task, not admission before it.
- **Subscription-side rate limits** (Claude Max 5-hour cap, Codex session limits) are external — we catch the error from the CLI, mark the task `failed` with an informative reason, and count it toward the backoff window above.

Lands as part of P2 phase 12 (automated self-modification surface). Without it, `evolution` tasks ship disabled.

## Flow `[confirmed]`

```text
[Telegram: "refactor steering rules to support per-channel scoping"]
        │
        ▼
Cogmo orchestrator
  1. Resolve repo (keyword match or ask)
  2. Insert coding_tasks row, status='queued'
  3. Allocate the working tree:
     git clone --no-hardlinks <repo> <path> && git checkout -B cogmo/<id-short> <baseSha>
     (baseSha is saved with the assignment first, so a retry cuts at the same commit)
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
    signal_pipeline            → plan run clears the gate itself (no keyboard)
        │
        ▼ (coding/task/plan-approved, from the tap or from the plan run)
ClaudeCodeBackend.execute()
  claude -p --resume <sid> --permission-mode bypassPermissions --input-format stream-json
  Sandbox is the boundary; tool calls resolve inside the container with no per-call gate
  Text + tool-use events stream to Telegram progress message (edited in place)
        │
        ▼
Verify step (inside container):
  pnpm typecheck && pnpm lint && pnpm test
        │
        ▼
Push + PR:
  git push origin cogmo/<id-short>
  gh pr create --title "..." --body "<plan summary + test results>"
        │
        ▼
Telegram: "Task done. PR: <url>. Review from GitHub mobile when ready."
```

Failure at any stage: `status = 'failed'`, reason written, sandbox torn down, user notified with a link to the partial worktree for manual inspection.

### Inngest step boundaries

Same pattern as `handle-message` ([crash-recovery.md](crash-recovery.md)): Inngest re-invokes the whole function body at **every** step boundary, on success — not only on retry — so everything expensive, billable, or irreversible sits inside a `step.run`. The claude sessions and the verify suite included: a step body may run for minutes, streaming to Telegram in the claude sessions' case, and only its small return value has to be JSON-serializable. Those live pushes are suppressed on replay, which is exactly what the progress UI wants. See [.agents/rules/inngest.md](../.agents/rules/inngest.md).

Re-entry guards live inside a conditional-UPDATE step, never as a bare-body status read. A guard like `if (task.status !== "pending_verify") return skipped` sitting above the step that writes `verifying` self-destructs on the next boundary — the re-invoked body reads its own write and abandons the run, stranding the task in a non-terminal status with no failure event to reconcile against. Verify, the orchestrator on Inngest, opens with the durable form `set-status-verifying` (`pending_verify → verifying`), where the UPDATE fires only from the expected prior status and the body branches on the memoized result. It sits where a lost race returns before the failure/teardown machinery, so a duplicate event can't flip a task another run owns to `failed`, and it returns `skipped` when it matches no row.

Submission itself is idempotent one layer up. `delegate_coding` runs inside the agent loop's durable `tool-iter<N>-<P>` step, which covers replays but not the at-least-once crash window — the row commits, the process dies before Inngest records the step result, and the retried body would mint a second task and a second sandbox. `CodingService.delegate` therefore accepts an `idempotencyKey` from the tool call's `ToolCallContext` (derived from the turn token plus the call's iteration and position — durable coordinates, never `tool_use_id`, which re-rolls whenever an iteration re-runs) and stores it on `coding_tasks.idempotency_key` under a plain `UNIQUE`. A retry recovers the original row and reports its real status; it re-emits `coding/task/start` only while that row is still `queued`, because the prior attempt may have died before its own send. The re-send is idempotent at both layers above (`task-start-<taskId>` at the bus, `queued → planning` past its window). Unkeyed callers (CLI, evolution triggers) are unaffected, since Postgres treats nulls as not-equal under a unique constraint. Same shape as `skill_runs.idempotency_key` — see [skills.md](skills.md#at-most-once-invocation-confirmed) → At-most-once invocation. The recovery check runs *before* the admission count, because the row a retry is recovering counts against `max_concurrent_tasks` and the default cap of 1 would otherwise make every retry reject itself.

That transition is also the durable half of duplicate-event protection. Every hand-off event carries a `<verb>-<taskId>` idempotency id — `task-start-`, `plan-approved-`, `task-failed-` — which collapses a re-send inside the bus's dedup window; the transition is what holds outside it. Both matter for `coding/task/start` in particular, because the plan orchestrator's next moves are `sandbox.create` and a billable claude session.

| Step | Kind | Notes |
|-|-|-|
| `claim-task-planning` | `step.run` | Conditional `queued → planning`, stamping `claimed_by_run_id`. Deliberately *not* the `set-status-planning` id it replaces: that one memoized a `void` return, and a run in flight across the deploy would replay `null` into the branch that reads `.kind`. The plan run's ownership claim and its re-entry guard: a duplicate `coding/task/start` matches no row and returns `skipped` before a second container or a second plan session exists. Sits ahead of the try block so a lost race can't reach the failure machinery. |
| `check-credentials` | `step.run` (plan) | `[proposed]` The run's credentials gate (`checkTaskCredentials`): the Claude OAuth token, which the run's container needs. Returns `{ kind: "present" }` or `{ kind: "missing", message }`, never a secret, and the bare body branches on nothing else credential-related: each secret loads inside the step body that uses it. A miss records `credentials_unavailable` before any worktree. One more boundary, so the bare body above it (`loadTaskAndRepo`'s two point reads, the stream open, the memoized claim) runs once more per run. A resume has nothing to check and plans no step. |
| `allocate-worktree` | `step.run` | Idempotent host reconcile of a standalone clone — adopt when a clone already sits at the path on the right branch, read from its `.git/HEAD` as a file (see [Worktree teardown](#worktree-teardown-proposed) → The adopt check); otherwise read the parent's `HEAD` as `baseSha` (none for an empty repo), persist it with the assignment, and stage `git clone --no-hardlinks` + `git checkout -B <branch> <baseSha>` + `git remote set-url origin <remote_url>` into `<path>.partial` and atomically rename into place (a legacy linked worktree found at the path is removed and re-materialized). A retry cuts at the saved base. **Residual:** a base the parent no longer holds (its branch rewritten and the old commit pruned since the first attempt) fails the checkout, and the catch records `unexpected_error`. The step throws, as an invariant, on a backend whose `workingTreeTransport` is not `bind-mount` and on a persisted `git-remote` assignment, which only a terminal row from an earlier release holds. |
| `create-container` | `step.run` | Returns just `sessionState` (the discriminated `SandboxSessionState` blob). `sandbox.create()` takes the `host-path` `WorktreeSpec` `buildWorktreeSpec` builds from the assignment, pointing at the host worktree. `[proposed]` The Claude OAuth token loads inside the body (see `check-credentials`), so Inngest never persists it. |
| `plan-cli` | `step.run` | Spawns `claude -p --permission-mode plan` and threads its JSONL events into the plan stream and the DB. Durable because it is billable and has no `--resume` on the plan flags: a bare-body call replans from scratch at every later boundary and re-renders the plan into the user's message each time. The session-id write and the text pushes fire live from inside the body and are suppressed on replay; the return value is just the plan text plus an error flag, which also pins the step graph that branches on it. |
| `persist-container-id` | `step.run` (local-docker only) | Stamps `coding_tasks.container_id` with the local-Docker FK target. Skipped on managed backends (column stays null; lineage carried by sandbox-side task-id labels). Split out of `create-container` so a DB-write failure doesn't lose the container: the catch path's `deleteByTaskId` reaps by the task-id label whether or not the FK row was inserted. |
| `persist-plan` | `step.run` | Writes `coding_tasks.plan` only. |
| `set-status-plan-ready` | `step.run` | Conditional `planning → awaiting_approval`, for every trigger source — `coding-task-execute` is the only writer of `executing`. Conditional rather than an unguarded write because `plan-cli` runs for minutes: a Cancel landing inside it takes `cancelTaskIfActive`'s `FOR UPDATE` path, and an unconditional UPDATE here would resurrect the task and render an approval keyboard for work the user already cancelled. When it doesn't fire, the run tears down its own worktree and sandbox — it is returning from inside the `try`, so the catch that normally owns cleanup never sees it — and leaves the status exactly as the canceller wrote it. |
| `notify-plan-finalized` | `step.run` | Renders the finished plan into the user's message, carrying `autoApproved` so subscribers drop the keyboard when this run clears the gate itself. Durable because two more boundaries follow whenever it does, and a bare-body finalize would re-render on each. Subscriber errors are swallowed inside the body — status is already committed, and a delivery failure must not regress the task to `failed`. |
| `resolve-autoapprove-mode` | `step.run` (`trigger_source = 'user'` only) | Resolves `coding_tasks → conversations → profiles` for `coding_autoapprove_mode`. Skipped entirely for automated triggers: they clear the gate on their own terms, so the read would be a step boundary bought for an answer nobody acts on. |
| `auto-approve-plan` | `step.run` (gate cleared in-run) | `approvePlanIfPending` stamps `plan_approved_at`, atomic against a concurrent Cancel. `approvedAt` is minted inside the body so a replay's cached return carries the original. Runs when the profile says `on` or the trigger has no interactive gate. |
| `emit-plan-approved` | `step.run`, a publisher send (gate cleared in-run) | The handoff to `coding-task-execute` under `plan-approved-<taskId>`. Fires on `approved` *and* on `already_approved` — see *Approval idempotency* — and is skipped only when the task has left `awaiting_approval`. |
| *approval wait* | separate function | Not a `step.waitForEvent`: the plan run ends at `awaiting_approval`, and `coding/task/plan-approved` — from the Telegram Approve callback, or from the plan run itself when no human gate applies — triggers `coding-task-execute` as its own run. Hours-to-days parking is free because nothing is held open. |
| `provision-askpass` | `step.run` (verify) | Writes the per-task askpass dir on the host (PAT + signing key + helper script) before `create-container` so the verify sandbox can mount it for `commit-and-push`. Returns the safe-to-persist paths (no secrets in the step return). Plan and execute push nothing and mount no askpass dir. Teardown writes the same dir, with the PAT and no signing key, for its push container, inside its `teardown-worktree` step body ([Worktree teardown](#worktree-teardown-proposed)). |
| `run-verify` | `step.run` | Single post-hoc execution of `<coding_repos.verify_command>` inside the container (via `bash -lc`). **No retry loop in this step.** Iterating on failure was the CLI's job during the execute phase per *Prompt Construction → Self-verify clause*; this step exists only to confirm the CLI's "done" claim. Pass → proceed to push + PR; fail → mark task failed with the verify output. Budget caps (`task_token_budget`, `task_wall_time_seconds`) enforce termination of the execute phase upstream; this step is bounded by `coding_repos.verify_timeout_seconds`. Durable because it runs the repo's entire test suite — minutes of compute that a bare body would repeat at every later boundary — and because `ok` selects disjoint step sets downstream. `runVerifyStreaming` masks the captured `output` and caps it at 8 KiB, so the step return stays small; how it masks output it cut short is in `verify.ts` (`maskCapture`). |
| `commit-and-push` | `step.run` | `git push origin cogmo/<idShort>` via slice 4.0f's `runCommitAndPush`. Non-fast-forward / rejected → `branch_conflict`; PAT auth fail → `auth_failed`; both surface as task failure with discriminated reason, no force push. `runCommitAndPush` shells out via `execStreaming` inside the sandbox, over the bind-mounted tree. The identity's PAT reaches the runner through the askpass env and the enclosing closure, never as a step argument or return. The returned `output` is masked with `redactSecretsInText` ahead of its 8 KiB tail cap. |
| `read-head-sha` | `step.run` (clean-tree path only) | `git rev-parse HEAD` when `commit-and-push` returned `nothing_to_commit` and there is no commit sha to reuse. Durable so the PR head is pinned to one value instead of being re-read — and possibly re-answered — at each later boundary. Conditional on `commit-and-push`'s memoized `kind`, so the step plan is identical on every replay. |
| `presubmit`, `teardown-before-fix`, `transition-pending-fix`, `transition-presubmit-failed` `[confirmed]` | `step.run` (skills repo only) | Between `commit-and-push` (or `read-head-sha`) and `transition-pushed`: the register dry run on the pushed tip, then on a refusal the hand-back to a fix pass or the failure exit. See [Skills-repo pre-submit](#skills-repo-pre-submit-proposed) → Inngest. |
| `transition-pushed` | `step.run` | Conditional `verifying → pushed`, returning the transition result; `emit-pushed` follows only when it fires. A Cancel during `run-verify` or the push leaves the task `cancelled`: the run reclaims its worktree (`teardown-worktree-cancelled`) and sandbox and returns `skipped`. Supersedes `set-status-pushed`; see Task lifecycle. |
| `open-pr` | `step.run` | `octokit.pulls.create()` (ready for review, no draft flag) via slice 4.0g. Captured into `coding_tasks.pr_metadata` (atomic JSONB blob). Durable because opening a PR is irreversible and not idempotent upstream: 422 "already exists" surfaces as `validation_failed`, which the orchestrator reads as a task failure — so a bare-body call would let the run that had just opened the PR go on to mark its own task `failed`. The PAT is a closure argument, not a step argument, and `OpenPrResult` carries only the PR's public metadata. `buildBody` masks the plan and verify output it publishes. |
| `transition-pr-open` | `step.run` | Conditional `pushed → pr_open` after `set-pr-metadata`, returning the transition result; `emit-pr-opened` follows only when it fires. Supersedes `set-status-pr-open`; see Task lifecycle. |
| `transition-failed` | `step.run` | The in-run failure exits' conditional `→ failed` (`failTaskIfNonTerminal`), returning the result. `already_terminal` at `failed` is this step re-executing after a lost result, or reconcile getting there first, and the failure flow continues; any other terminal status (a Cancel, or `pr_open`) ends the run, which reclaims and returns `skipped` instead. Supersedes `set-status-failed` `[proposed]`. |
| `record-catch-failure` | `step.run` (catch only) | `[proposed]` The catch's conditional `→ failed` (`failTaskIfNonTerminal`), returning the outcome and the masked failure. Its own id, since an in-run exit may already have memoized `transition-failed`; the emit and the stream text branch on its memoized result, because the catch body re-runs at every later boundary. |
| `emit-task-failed` | `step.run` | After `transition-failed` fires or finds the row already `failed`, and after `record-catch-failure` fires `[proposed]`, emits `coding/task/failed` through the publisher so subscribers (the failure notice; future telemetry) hook in without polling the row. `task-failure.ts` masks the failure's detail (`redactSecretsInText`) once and hands the `TaskFailure` back, so the event (`reason`), the row (`failure_reason`, `failure_detail`), the chat message and the run's return value carry the same values. |
| `teardown-worktree` | `step.run` | `safeTeardownWorktree`: reaps the task's containers, commits the tree in a salvage container with no credential, and only when HEAD still has to reach the remote pushes it to `refs/cogmo-wip/<task-id>` from a second container holding the PAT alone; removes the clone when that succeeds and both containers are reaped. The host runs no git in the clone. See [Worktree teardown](#worktree-teardown-proposed) `[proposed]`. A `git-remote` assignment, which only a terminal row from an earlier release holds, has no host worktree, and the helper returns `no_host_worktree`. |
| `teardown` | step, or `catch`/`finally` | `sandbox.deleteByTaskId(taskId)` cascades the sandbox kill. A step on the in-run failure exits and the execute hand-off; `teardown-cancelled` on the plan and execute runs' reclaim of a task that ended under them (the verify run's reclaim plans no reap step and leaves the sweep to its `finally`; on bind-mount its `teardown-worktree-cancelled` has already reaped the sandbox, as the salvage's first step); unconditional in every catch (and in verify's `finally`), since the sweep is idempotent by task label and also reaps a managed sandbox that outlived a thrown create. Verify's host askpass dir is released separately, by its `AskpassLease` in the run's `finally`, and the salvage push's by the salvage itself. A verify run that hands a skills-repo task back to a fix pass reaps and releases its askpass dir in `teardown-before-fix` instead, and once that step has returned, its `finally` does neither ([Skills-repo pre-submit](#skills-repo-pre-submit-proposed) → The fix pass). |

**Slice 4.0h orchestrator function.** The verify → push → PR sequence runs in its own Inngest function (`coding-task-verify`), triggered by `coding/task/cli-done` which the execute orchestrator emits after the durable `pending_verify` transition. The hand-off pattern keeps each function's retry policy independent and lets the execute container be torn down cleanly before verify spins up a fresh one with the askpass mount bound. Fires `coding/task/verify-complete`, `coding/task/pushed`, and `coding/task/pr-opened` events for observability + Telegram delivery.

Session handles can't cross a step boundary, so every step body that needs a container re-attaches via `sandbox.resume`. That is a live provider call, and the bare body runs once per boundary, so each orchestrator resolves it through a lazy per-invocation memo rather than eagerly at the top — the round-trips then scale with the container work actually performed rather than with the replay count. Same shape as `handle-message`'s durable `llm-iter<N>` sections; see [crash-recovery.md](crash-recovery.md).

### Per-callsite exec timeouts `[confirmed]`

Every `execStreaming()` call inside the orchestrator pair (plan + execute) and the verify orchestrator carries an explicit `timeoutMs` (total wall-clock) and `idleTimeoutMs` (no-byte-flow watchdog), so a wedged transport — a hijacked Docker socket stall — settles the exec as `timed_out` (an `ExecError` from `wait()`) instead of blocking indefinitely. Defaults live at the callsite, not on the backend; the backend interface defaults to "no cap" for any caller that omits them. See [sandbox.md → Wall-clock and idle timeouts](sandbox.md#wall-clock-and-idle-timeouts-confirmed) for the cleanup semantics.

| Callsite | `timeoutMs` | `idleTimeoutMs` | Rationale |
|-|-|-|-|
| `runClaudePlan` / `runClaudeExecute` (plan + execute streams, and a fix pass's fresh session) | 30 min | 5 min | Total cap is the absolute upper bound for one CLI invocation against current models. Idle cap catches WS-wedged-mid-stream while still allowing legitimate gaps between tool calls and thinking blocks. |
| `runCommitAndPush` (`git add`, `git commit -S`, `git push`) | 60 s for local-mutating commands; 5 min for `git push` (network upload) | 30 s | Push can take longer on a large delta; idle cap protects against a hung TLS connection mid-upload. |
| `run-verify` (`bash -lc <verify_command>`) | `coding_repos.verify_timeout_seconds` (default 600 s) | — | A timeout once the command runs is a verdict, not an error: `runVerifyStreaming` reads `exited` and maps `timed_out` to `exitCode = TIMEOUT_EXIT_CODE (124)` and `timedOut: true`, recorded as `failure_reason = 'verify_timed_out'` with the output as `failure_detail` `[proposed]`. A start that outlasts the cap leaves nothing to judge: `execStreaming()` throws a timed_out `ExecError`, which fails the `run-verify` step. No idle cap yet (tracked in `todo.md`). |

A timeout fire is mapped to a task-level failure by the caller — `runCommitAndPush` rethrows the timed-out `ExecError` so the orchestrator's outer `catch` sees it (which records `unexpected_error` `[confirmed]` with the cap in `failure_detail` and emits `coding/task/failed`); the claude runners' `exec.wait()` throws the timed-out `ExecError`, which fails `plan-cli` / `execute-cli` and reaches the orchestrator's catch, recorded as `unexpected_error` with the cap in its detail `[confirmed]`.

## Orchestration on Temporal `[confirmed]`

Slice 5 of [orchestration-temporal.md → Migration plan](orchestration-temporal.md#migration-plan-proposed): the three orchestrators, their reconciler and Telegram's coding progress move to Temporal. Once built, this section replaces [Inngest step boundaries](#inngest-step-boundaries) and [Worker-death reconciliation](#worker-death-reconciliation-confirmed). The [Task lifecycle](#task-lifecycle-confirmed), its CHECKs, the stages and the [Skills-repo pre-submit](#skills-repo-pre-submit-proposed) state machine hold except where [Transitions the move changes](#transitions-the-move-changes) says.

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

**The unit is the `coding_tasks` row**, keyed on its id. A run is one lane job, whose workflow id is the job id, derived from the trigger's event id (the builders in `inngest/events.ts`), so from the task and the pass.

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
| verify, published | `verifying → pushed` with `pushed-<taskId>`; then `pushed → pr_open` with `pr-opened-<taskId>` | The verify container (removal attempted) and the askpass dir, after the push |

So a parked status proves its predecessor's cleanup was attempted, bar the plan's container, which execute takes over. A removal that fails is logged and leaves the container to the reaper's TTL pass; no successor uses it.

**Events.** Every coding event a run sends is owed, recorded in the transaction of the write that owes it; the activity wakes the relay after its commit, and no coding workflow calls `emit`. The ids are the builders' in `inngest/events.ts`. `verify-complete-<taskId>[-f<n>]` (`ok`, `exitCode`, `durationMs`) is recorded with `runVerify`'s write on either verdict. `pr-opened` carries `taskId` and `prNumber`; its `prUrl` becomes optional and is not sent, and a consumer reads `pr_metadata` by task id. `coding/task/failed`'s reason enum gains `cutover_abandoned`. The coding events join `OWED_EVENT_TYPES` with these recorders, and each has a consumer guard ([owed-events.md → Consumer guards](owed-events.md#consumer-guards)).

### What lives where

| State | Where | Notes |
|-|-|-|
| The task's lifecycle | `coding_tasks.status` and its per-state columns | The lifecycle of record. Nothing reads a status from history. |
| A run's position | Workflow-local `phase` ([The workflows](#the-workflows)), read through the `codingRunState` query | Orchestration only. Lost with history after retention; the row says what a later reader needs. |
| Ids and verdicts | Workflow history: activity arguments and results | `taskId`, the token, `fixPass`, `SandboxSessionState` (container row id, Docker id), `branchSha`, `prNumber`, exit codes, durations, outcome kinds, failure reasons. |
| Goal, plan, prompts, CLI output, suite output, push output, PR URL, GitHub messages, findings, error text | `coding_tasks` (`goal`, `plan`, `failure_detail`, `presubmit_verdict`, `pr_metadata`, `verify_output`), the CLI's session file on the task's home volume, the worker log | Never an activity argument or result, an event or a failure's type or details. An activity loads what it needs by task id. |
| Credentials | `secrets`, loaded inside the activity that uses them; the askpass dir on the host, by task id | Never in history. |
| The sandbox | The task's containers and their `containers` rows | Held across activities by `SandboxSessionState`; each activity re-attaches with `sandbox.resume(state)`. |
| Progress | `CodingStreamingRegistry`, in process | Each publishing activity takes the task's stateless handle (`planStream(taskId)`, `executeStream(taskId)`). |

### Activities

`createCodingTaskActivities(deps)` (`agent/coding/task-activities.ts`) returns the activities below, each one use case over the orchestrators' deps; the stage files become these use cases without their `stepRun`.

- **One adapter.** A forward activity's use case returns `Result<T, RunExit>`, where `RunExit` is `{ kind: "recorded"; reason }` or `{ kind: "left"; via; status }`, under `resultActivity` with both kinds `outcome`. A failure that carries text (a CLI exit, a suite, a push, a PR, a missing credential) is recorded at source through `failTaskIfOwned` and returned as `recorded`; the text stays on the row.
- **A bug is recorded too.** `recordingActivity` (`agent/coding/recording-activity.ts`) wraps the use case inside `resultActivity` ([temporal.md](../.agents/rules/temporal.md) → Errors): a throw records `unexpected_error` with `describeError`'s masked text through `failTaskIfOwned`, logs the original, and throws a non-retryable `ApplicationFailure` of type `recorded_at_source` with the detail `{ kind: "recorded_at_source", exit }`, which `readActivityFailure` parses. Once the activity's `cancellationSignal` has aborted, it rethrows a `CancelledFailure` or an abort error untouched, so the scrub interceptor reports a cancellation; any other throw takes the bug path. If the write throws as well, it throws a plain `Error` named for the activity, so no use-case failure type or detail reaches history.
- **Per-run state is rebuilt**: the sandbox through `sandbox.resume`, the stream handle from the registry, the identity and Claude token from `secrets`, the askpass materials from `askpassMaterialsFor(baseDir, taskId)`, the repo and assignment from the row.
- **Long activities heartbeat and watch the row.** They run under `heartbeating` (`src/temporal/heartbeat.ts`). Their watch (`agent/coding/task-watch.ts`) reads the task's status and claimant on entry and every 10 s, and aborts its own controller once the run no longer owns the task. Each exec gets `AbortSignal.any([watch, cancellationSignal])` through `ExecOptions.signal` and a `signal` on `BackendCallContext`. After an abort the use case returns `left` when the watch fired, and throws a `CancelledFailure` when Temporal's signal did, never the exec's own error, which the scrub interceptor would report as a failure. The suite, the push, the dry run and the PR request each start only after an ownership check.

The last column gives each activity's `maximumAttempts`. An activity whose repeat could duplicate an effect has 1, porting the Inngest functions' `retries: 0`, and its failure takes the exit at once; a read, or an activity idempotent on the row or on resource ids, has 3. Every forward activity sets `cancellationType: WAIT_CANCELLATION_COMPLETED`, so an operator's cancel settles the call only when a heartbeating activity has acknowledged it and disposed its exec, or a short one has finished ([cancellation](https://docs.temporal.io/develop/typescript/cancellation)).

| Activity | Use case | Arguments → result | Start-to-close / heartbeat | Idempotency | Recorded at source | Attempts |
|-|-|-|-|-|-|-|
| `claimCodingTask` | `claim-coding-task.ts` (`CLAIMS`) | `{ taskId, token, claim: "plan" \| "execute" \| "fix" \| "verify", fixPass? }` → `owned` \| `lost` with the status | 30 s / — | Conditional UPDATE from the claim's status and pass, stamping the token; `stale` at the target under its own token is `owned` | — | 3 |
| `checkExecutable` | `check-executable.ts` | `{ taskId, trigger }` → `{ session: "resume" \| "fix" }` | 30 s / — | Read | An invariant miss fails the stream and throws non-retryable `invariant` with the detail `{ kind: "invariant", missing: "plan_approved_at" \| "session_id" \| "worktree_assignment" }`, outside the failure path | 3 |
| `checkTaskCredentials` | `check-task-credentials.ts` | `{ taskId, token }` → `present` \| `RunExit` | 30 s / — | Read, then the owned write | `credentials_unavailable`: the Claude token (plan, execute's create path), the remote URL and GitHub identity (verify) | 3 |
| `allocateTaskWorktree` | `allocate-task-worktree.ts` | `{ taskId, token }` → `allocated` \| `RunExit` | 15 min / 1 min | The persisted assignment and `baseSha`; the [adopt check](#worktree-teardown-proposed). A cancel kills the clone and checkout | — | 1 |
| `ensureTaskImage` | `ensure-task-image.ts` | `{ taskId }` → — | 30 min / 1 min | Pulls if absent; a cancel aborts the pull | — | 1 |
| `tryResumeTaskSandbox` | `task-sandbox.ts` | `{ taskId }` → `SandboxSessionState \| null` | 1 min / — | Read; only a container this process started | — | 3 |
| `createTaskSandbox` | `create-task-sandbox.ts` | `{ taskId, token, phase }` → `SandboxSessionState` \| `RunExit` | 5 min / — | Once the run reads itself the owner (`confirmOwned`), removes the task's containers (`deleteByTaskId`) and creates one only once they are confirmed gone; a run that lost the task removes nothing. Labelled with the task. Writes `container_id` (plan, execute) and the usage block (execute) under the token in the same activity. Verify's mounts the askpass dir by task id. | `sandbox_not_released` when the removal is refused or unconfirmed | 1 |
| `runPlanSession` | `plan-session.ts` | `{ taskId, token }` → `completed` \| `RunExit` | 35 min / 1 min | Attaches to the task's live container if this process started it (`tryResumeByTaskId`); otherwise removes the task's containers (`deleteByTaskId`) and creates one as `createTaskSandbox` does. Writes `session_id`, then `plan`, under the token | `cli_exit_error`, `no_plan_produced`; `sandbox_not_released` when the removal is refused or unconfirmed | 1 |
| `parkPlan` | `plan-gate-stage.ts` | `{ taskId, token }` → `{ gate: "human_tap" \| "profile_autoapprove" \| "no_interactive_gate" }` \| `RunExit` | 30 s / — | Reads the profile's mode, then the plan hand-off's transaction; `approvedAt` minted in it, or an existing stamp's reused (`planGateEmission`) | — | 1 |
| `notifyPlanFinalized` | `plan-gate-stage.ts` | `{ taskId }` → — | 30 s / — | Reads the plan and its approval stamp from the row: a stamped plan shows no keyboard; after the hand-off, logged | — | 1 |
| `runExecuteSession` | `execute-session.ts` | `{ taskId, token, state, session, fixPass }` → `{ tokens: { input, output } \| null }`, the session's own counts \| `RunExit` | 35 min / 1 min | Runs only in the run's own container, live in this process (`tryResumeByTaskId` naming `state`'s container). Usage set, or added keyed by the pass, under the token | `cli_exit_error`; `sandbox_not_released` when the container is gone or another instance started it | 1 |
| `handOffToVerify` | `execute-outcomes.ts` | `{ taskId, token, fixPass }` → `handed_off` \| `RunExit` | 2 min / — | Reads the run's ownership first (`confirmOwned`), so a run that lost the task removes nothing; then removes the task's containers through their rows (`deleteByTaskId`), then one transaction: the hand-off, `deleted_at` when the removal was confirmed, and `cli-done` owed. An unconfirmed removal is logged and leaves the row for the reaper | — | 1 |
| `readHandOff` | `execute-outcomes.ts` | `{ taskId, token, fixPass }` → `handed_off` \| `ended` \| `moved` | 30 s / — | Read: after a lost hand-off result, from one read of the row, whether the hand-off committed and, if not, where the task went ([The workflows](#the-workflows) → `exit`); a retry reads afresh, each read self-consistent | — | 3 |
| `readVerifyTimeout` | `verify-stage.ts` | `{ taskId }` → seconds | 30 s / — | Read | — | 3 |
| `provisionVerifyAskpass` | `askpass-lease.ts` | `{ taskId }` → — | 1 min / — | Overwrites the dir | — | 1 |
| `runVerify` | `verify-stage.ts` | `{ taskId, token, state, fixPass }` → `passed` \| `RunExit` | the repo's `verify_timeout_seconds` + 5 min / 1 min; the proxy is built from `readVerifyTimeout`'s result | One transaction: `verify_output`, `verify-complete` on either verdict, and on a failing one the failure | `verify_failed`, `verify_timed_out` | 1 |
| `commitAndPush` | `verify-publish.ts` | `{ taskId, token, state }` → `{ branchSha }` \| `RunExit` | 10 min / 1 min | A push of the task's branch at one sha is idempotent upstream; `nothing_to_commit` reads HEAD | `branch_conflict`, `auth_failed`, `push_failed` | 1 |
| `releaseVerifySandbox` | `presubmit-hand-back.ts` | `{ taskId }` → — | 2 min / — | Removes the task's containers through their rows (`deleteByTaskId`), releases the askpass dir | Logged | 3 |
| `runPresubmit` | `presubmit-stage.ts` | `{ taskId, token, fixPass, branchSha }` → `proceed` \| `fail` \| `hand_back` | 6 min / 1 min: `REGISTER_TIMEOUT_MS` bounds the fetch and the dry run together | The verdict keyed by token and pass | — | 1 |
| `handBackForFix` | `presubmit-hand-back.ts` | `{ taskId, token, fixPass }` → `handed_off` \| `RunExit` | 30 s / — | The hand-off's transaction (`transitionTaskPendingFix`) | — | 1 |
| `failPresubmit` | `presubmit-hand-back.ts` | `{ taskId, token }` → `RunExit` | 30 s / — | The failure built from the row's verdict | `presubmit_refused`, `presubmit_stale_base` | 1 |
| `markPushed` | `verify-publish.ts` | `{ taskId, token, branchSha }` → `advanced` \| `RunExit` | 30 s / — | `verifying → pushed` with `pushed-<taskId>` | — | 1 |
| `openPullRequest` | `open-pr.ts` | `{ taskId, token, branchSha }` → `{ prNumber }` \| `RunExit` | 2 min / — | Before creating, and after an ambiguous failure (a timeout, a 5xx), adopts an open PR from the configured repository's task branch into its default branch whose head is `branchSha`. Reads the goal, plan and verify output from the row | `pr_auth_failed`, `pr_validation_failed`, `pr_open_failed` | 1 |
| `recordPrOpened` | `verify-publish.ts` | `{ taskId, token, prNumber, branchSha }` → `advanced` \| `RunExit` | 1 min / — | Fetches the PR by number. A head other than `branchSha` fails the task. Otherwise one transaction: `attachTaskPr`; on `attached` or `already`, `pushed → pr_open` with `pr-opened-<taskId>` under the token; on `conflict`, the failure. A failure is `failTaskIfOwned` with `pr_open_failed`, emitting only `task-failed` | `pr_open_failed`: `PR #<n> head <sha> is not the published <sha>`, or `PR #<held> is attached; #<n> not recorded` | 1 |
| `recordRunFailure` | `record-run-failure.ts` | `{ taskId, token, cause }` → `RunExit` | 30 s / — | `failTaskIfOwned` | [Failure exits](#failure-exits-and-cleanup) | 3 |
| `releaseTaskSandbox` | `task-sandbox.ts` | `{ taskId, token }` → `removed` \| `unconfirmed` | 2 min / — | The release removes every container the task's rows name and reports whether none is left; the supervisor inserts a container's row before it starts it, so every container that can run an exec has a row; a container created without one never started, and the reaper's orphan pass removes it. `sandbox.deleted_at` is written only on `removed`, and only while the token is the row's claimant (`setTaskSandboxDeletedAt`), so a run another has taken the task from stamps nothing | Logged | 3 |
| `teardownTaskWorktree` | `teardown.ts` (`safeTeardownWorktree`) | `{ taskId }` → the teardown kind, never its `reason` text | 30 min / 1 min | Re-derives from the tree and the remote. It takes no cancellation: it runs only in the exit's non-cancellable scope, where the signal fires only at its own timeout or at a worker shutdown, when the process is about to end it anyway, and a salvage cut mid-push saves nothing a retry wouldn't | Never throws | 3 |
| `reconcileTaskPr` | `open-pr.ts` | `{ taskId }` → `{ prNumber: number \| null }` | 1 min / — | Lists open PRs from the task's branch into the default branch; `attachTaskPr` for one | Logged | 3 |
| `notifyCodingStream` | `notify-coding-stream.ts` | `{ taskId, phase, notice: "failed" \| "ended" }`, or `{ taskId, phase: "execute", notice: "handed_off", tokens }` → — | 30 s / — | Builds the message from the row; the handed-off banner shows the session's own tokens from `runExecuteSession`, not the row's, which sums a fix pass's into the task's | Logged | 3 |

### The workflows

Each workflow's state is a discriminated union on `phase`, beside the `SandboxSessionState` it holds; `exiting` also carries the exit's cause.

| Workflow | Phases |
|-|-|
| plan | `claiming`, `checking_credentials`, `allocating`, `pulling_image`, `creating_sandbox`, `planning`, `parking`, `notifying`, `exiting` |
| execute | `claiming`, `checking`, `resuming`, `checking_credentials`, `pulling_image`, `creating_sandbox`, `executing`, `handing_off`, `notifying`, `exiting` |
| verify | `claiming`, `reading_timeout`, `checking_credentials`, `provisioning_askpass`, `pulling_image`, `creating_sandbox`, `verifying`, `pushing`, `releasing`, `presubmit`, `handing_back`, `failing_presubmit`, `marking_pushed`, `opening_pr`, `recording_pr`, `exiting` |

```text
plan:    claim ─lost→ skipped
         credentials → allocate → image → create sandbox → plan session → park
         ── hand-off committed ── notify finalized
execute: claim ─lost→ skipped
         check executable (outside the failure path)
         [resume] try-resume ─hit→ session
         credentials → image → create sandbox → session → hand off to verify
         ── hand-off committed ── notify handed_off
verify:  claim ─lost→ skipped
         read timeout → credentials → askpass → image → create sandbox → run verify
         → commit and push → release verify sandbox → presubmit
             ─fail→ fail presubmit → exit
             ─hand_back→ hand back for fix         ── hand-off committed
             ─proceed→ mark pushed → open PR → record PR opened
every RunExit, and every failure the catch maps → exit
```

`exit` runs, in order:

| Arrives as | Steps |
|-|-|
| `recorded`, `ours`, `left` ended | `releaseTaskSandbox` (the task's containers through their rows, stamped under the run's token); `teardownTaskWorktree`, unless the run has no assignment yet, the release is `unconfirmed`, or [the lost activity was host-side](#failure-exits-and-cleanup); `reconcileTaskPr` from `marking_pushed` on; `notifyCodingStream` (`failed`, or `ended`) |
| `left` moved | Nothing; from `parking` at `awaiting_approval` (the hand-off committed and its result was lost), `notifyPlanFinalized`, so the keyboard is owed as on the forward path; from `handing_off`, `readHandOff` first |
| `left` from `handing_off` | `readHandOff`, whose one read decides both the evidence and the disposition; the `left` the failure write read is not used, since a Cancel may land between the two reads. `handed_off` (the row is at `pending_verify` or downstream of it, at a later pass's `executing`, or terminal under a successor's claim): `notifyCodingStream` with `handed_off`, nothing released or torn down, and the run returns `pending_verify`. `ended` or `moved`: as `left` ended or moved. A task cancelled or failed at `pending_verify` before verify claimed it still names this run's token, so reads `ended` and gets this run's cleanup, which no other run would do |

Each workflow returns `awaiting_approval`, `pending_verify`, `pr_open`, `pending_fix`, `failed`, `ended` or `skipped`, so a run the lane counts `ran` ended through its designed channel.

### Failure exits and cleanup

The forward path sits in one `try`, whose `catch` is the designed failure channel; it maps the failure to a cause and the phase it left from, and the exit runs once, outside it, so an exit activity's failure is never taken for a forward one ([temporal.md](../.agents/rules/temporal.md) → Errors):

| What reached the catch | Exit |
|-|-|
| An `ActivityFailure` typed `recorded_at_source` | Its `exit`, read with `readActivityFailure` |
| An `ActivityFailure` caused by a `TimeoutFailure`, or by the failure a worker shutdown marks on an activity that accepted its cancel (the SDK marks the task failed, not cancelled: [Worker.shutdown](https://typescript.temporal.io/api/classes/worker.Worker#shutdown); the cause class the pinned SDK delivers is to be pinned by `coding-shutdown.integration.test.ts`, which is owed) | `recordRunFailure` with `{ kind: "lost", activity }`: `run_terminated`, the detail a fixed text naming the activity |
| Any other `ActivityFailure` (an untyped throw) | `recordRunFailure` with `{ kind: "failed", activity, type }`: `unexpected_error` |
| The workflow's own cancellation (`CancellationScope.current().consideredCancelled`) | `recordRunFailure` with `{ kind: "cancelled" }`: `run_terminated`; the exit; the rethrow. A cancel that arrives with a mapped failure, or while the exit runs, also ends the run cancelled once the exit returns. One that arrives during the hand-off ends it cancelled once `notifyPlanFinalized`, in its own non-cancellable scope, has sent the plan |

Whether the workflow itself is cancelled is read from its scope, since `isCancellation(error)` is also true of an activity a worker shutdown cancelled ([cancellation scopes](https://docs.temporal.io/develop/typescript/workflows/cancellation-scopes); [CancellationScope](https://typescript.temporal.io/api/classes/workflow.CancellationScope)).

**One non-cancellable scope.** `recordRunFailure` and the exit run in one `CancellationScope.nonCancellable`: a cancelled scope can't schedule activities, and a non-cancellable one is never considered cancelled ([cancellation scopes](https://docs.temporal.io/develop/typescript/workflows/cancellation-scopes)). The exit sends nothing: the announcement is owed with the failure, so an unreachable publisher can't hold cleanup.

**Quiescence before destruction.** A timed-out activity may still run in a stalled process, and an exec handle can settle before its container lets go, so the exit removes the task's containers through their rows, and tears the worktree down only when `releaseTaskSandbox` reports none left: `deleteByTaskId` resolves only once each container is confirmed gone, one another path is still removing included, and a container not confirmed in 20 s keeps its live row, so a retried release finds it again ([sandbox.md → Lifecycle](sandbox.md#lifecycle-confirmed)); that ends every exec in them (CLI, suite, push). `unconfirmed` keeps the tree (a kept tree, [Worktree teardown](#worktree-teardown-proposed)), as does a lost `allocateTaskWorktree`, host-side work the exit can't stop; both log the task. A lost `runPresubmit` leaves only its scratch ref, which is inert. A container created after the sweep goes to the reaper's TTL pass.

**GitHub.** A push of the task's branch at one sha is idempotent upstream: a repeat is a fix pass pushing a descendant, and the teardown's salvage reads the remote. A PR create is not, so `openPullRequest` adopts only an open PR from the configured repository's task branch (`cogmo/<id>`) into the default branch at the published sha, the revision verify passed. `reconcileTaskPr`, on a row that is `failed` or `cancelled`, attaches an open PR from that branch into the default branch, whatever its sha, and advances nothing. `attachTaskPr(tx, id, metadata)` is the one write outside ownership: `SET pr_metadata WHERE status IN ('pushed', 'pr_open', 'failed', 'cancelled') AND (pr_metadata IS NULL OR pr_metadata->>'number' = <number>)`, returning `attached`, `already` (the same PR) or `conflict` (another PR, logged, never overwritten). Its writers are `recordPrOpened`, the exit's `reconcileTaskPr` and the cutover re-arm.

**An exhausted exit activity** fails the workflow, and [the lane's report](#the-lanes-report) finishes the task. Verify releases its sandbox as a forward activity after the push.

### Sandbox, restarts and deploys

The container lives on the Docker daemon, independent of the process; `SandboxSessionState` in history names it. The plan's container stays up for execute (`tryResumeTaskSandbox`).

| Event | What happens |
|-|-|
| The process dies mid-activity | A heartbeating activity times out a minute after the last heartbeat the server received, a short one at its start-to-close ([activity timeouts](https://docs.temporal.io/develop/typescript/activities/timeouts)); the server can time out an activity a stalled process is still running. One attempt, so the catch records `run_terminated` and the exit removes the containers first. |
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

Each orchestrator has its own lane scope keyed on `taskId`, limit 1: `lane:coding-task-start:<taskId>`, `lane:coding-task-execute:<taskId>` (both execute functions), `lane:coding-task-verify:<taskId>`. No scope spans orchestrators, so each moves in its own PR. A lane holds its slot for a whole run ([orchestration-temporal.md → Semantic differences](orchestration-temporal.md#semantic-differences-from-inngest)); runs of different functions for one task are sequenced by [ownership](#ownership): a successor starts from its predecessor's hand-off, and the predecessor owns nothing after it.

### The lane's report

A coding run's workflow fails only when its designed channel couldn't run: an exit activity exhausted its attempts, a claim or `checkExecutable` failed before the `try`, the workflow was cancelled (after its cleanup) or terminated, or the lane threw. The lane reports each as `flow/function.failed` ([Lane](orchestration-temporal.md#lane)) with `childRunId` (the child's first execution's run id, absent when it never started) and the event id `failed:<jobId>@<childRunId>`, or `failed:<jobId>` without one: the report names the execution whose token the row holds, and a later execution of the same job id reports under its own id.

**What the consumer receives is closed.** `coding-task-run-failed` starts only for the four orchestrator functions, through `where` ([Surface](orchestration-temporal.md#surface)). Their triggers carry ids only, and each coding workflow turns any `TemporalFailure` that reaches its top, other than its own cancellation, into a non-retryable `ApplicationFailure` of type `coding_run_failed` with the one detail `{ kind: "coding_run_failed", phase }`; any other throw is a workflow-task failure, which stalls the run. So the report's `failure` is that, or null (a cancel, a terminate, a timeout). The workflow parses it with `CodingRunReportSchema`; a failure the schema refuses is a producer's breach, logged at error, and the report is reconciled with `failure` as null. It reads `functionId`, `jobId`, `childRunId`, `reason`, the phase and the trigger's `taskId`, `fixPass` and `approvedAt`, and calls `reconcileCodingRun` (`agent/coding/reconcile-coding-run.ts`; 30 s, 4 attempts, porting `retries: 3`), which tries the rows below in order in one transaction, `task-failed-<taskId>` owed in it. A claim activity still running after its run ended commits against the trigger's row; under one snapshot that conflicts with the trigger arm's UPDATE (`40001`), and the transactor's retry reads the claimed row, which the token arm matches:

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

Each orchestrator's PR adds the re-arm rows of the statuses it moves ([temporal.md](../.agents/rules/temporal.md) → On the train), in `agent/cutover/rearm-coding-tasks.ts` over `CodingStore.listTasksForCutover` (rows created before the cutover row), after the gate re-arm. The re-arm runs before the adapters start, so it acts on a channel only through a workflow the worker runs later. A parked task first gets the cleanup its Inngest predecessor ran after its hand-off. Every item uses its normal path's id, so a re-run lands once; the claims, conditional on status and pass, make each trigger safe. A failure write records `task-failed-<taskId>` owed, which the relay sends once the cutover is `done`.

| Status at the cutover | Re-arm | PR |
|-|-|-|
| `queued` | `coding/task/start`, `task-start-<taskId>`; with no coding sandbox configured, `failTaskIfNonTerminal` with `cutover_abandoned`, since no run could plan it | 2 |
| `planning` | `failTaskIfNonTerminal` with `cutover_abandoned` | 2 |
| `awaiting_approval`, unstamped, source `user` | `dispatcher.startRun` of `coding-progress` as `coding-progress:task-start-<taskId>` with the task's `coding/task/start` envelope: the worker runs it after the channels start, and the renderer posts the plan keyboard from the row | 2 |
| `awaiting_approval`, stamped; or unstamped with source `evolution` / `signal_pipeline` | `approvePlanIfPending` for the second, then `plan-approved-<taskId>`; with no coding sandbox configured, `cutover_abandoned` | 3 |
| `executing` | `cutover_abandoned` | 3 |
| `pending_fix` | Remove the task's containers through their rows (`deleteByTaskId`) and release its askpass dir, then `presubmit-refused` at the row's `presubmit_fix_passes`; a failed removal is logged, and the fix run's `createTaskSandbox` removes first. With no coding sandbox configured, `cutover_abandoned` | 3 |
| `pending_verify` | Remove the task's containers through their rows (`deleteByTaskId`), stamping `deleted_at` once none is left, then `cli-done` at the row's `presubmit_fix_passes` | 4 |
| `verifying` | `cutover_abandoned` | 4 |
| `pushed` | `reconcileTaskPr`'s lookup and `attachTaskPr` on the `pushed` row, then `cutover_abandoned`; a re-run after a crash between the two attaches again (`already`) | 4 |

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
| `planning`, `executing`, `verifying`, `pushed` → `failed`, `cutover_abandoned`; with no coding sandbox, also `queued`, an approved `awaiting_approval` and `pending_fix` | the coding re-arm | `failTaskIfNonTerminal` | Detail null; `task-failed` owed |

`cutover_abandoned` and `sandbox_not_released` join `coding_task_failure_reason` in one migration, in PR 2, and the `coding/task/failed` schema's reason enum, the failure labels and the announcer's table with them; no CHECK names it ([architecture-rules.md](../.agents/rules/architecture-rules.md)). `verify_output` and `chk_coding_tasks_verify_output_with_verify` land in one migration in PR 4, with a row in [Per-state data](#per-state-data-confirmed). The `claimed_by_run_id` comment names the token.

### Failure modes

| Crash point or race | State left | Why safe, or the residual |
|-|-|-|
| An activity commits, then its result is lost | Its write committed | The workflow sees a timeout; `recordRunFailure` fails the task, or reads `ours` when the lost write was the failure. A hand-off already committed reads `left`, moved or ended: the exit's `readHandOff` finds it committed from the row (the status, the claimant, the pass), sends the handed-off notice and releases nothing; the successor's trigger is owed. A claim lost this way fails before the `try`, and the report's token arm fails the task. **Residual:** a task failed for a forward write that landed; the user re-delegates. |
| A session, suite or push when the process dies | Owned, the container maybe running | Heartbeat timeout; `run_terminated`; the exit removes the containers, which stops their execs, then tears the tree down. |
| `allocateTaskWorktree` lost | Owned | `run_terminated`; containers removed; the tree is kept, since host-side work may still run. **Residual:** a kept tree. |
| Between two writes inside one activity (session id written, plan not) | Partial, owned | The exit fails the task. |
| A PR create whose response is lost | Owned | `openPullRequest` adopts the PR on its ambiguous failure; past that, the exit's `reconcileTaskPr` attaches it to the failed row. **Residual:** a create GitHub applies after both reads leaves an open PR from the task's branch, untracked; the operator closes it. |
| `attachTaskPr` finds another PR on the row, or the PR's head isn't the published sha | `failed: pr_open_failed` | `recordPrOpened` advances nothing and sends no `pr-opened`. On a conflict the row keeps the PR it held; on a head mismatch the exit's `reconcileTaskPr` attaches the PR to the failed row. |
| GitHub is unreachable during the cutover's `pushed` attach | `failed: cutover_abandoned` | The lookup's failure is logged and the task fails. **Residual:** a PR it opened stays untracked; the operator closes it. |
| A push the remote applies after the exit's salvage | `failed` | **Residual:** the task's branch stays on the remote, untracked; a re-delegation uses a new branch. |
| An activity throws | `failed: unexpected_error` | Recorded at source with its announcement, then the exit. |
| The failure write itself fails (database down) | Owned | `recordRunFailure`'s 3 attempts, then the workflow fails, the report, and `reconcileCodingRun`'s 4. **Residual:** past those, `codingRunFailedWorkflow` logs `coding run failure unrecorded`; the task stays owned, holding its admission slot, until `cogmo coding cancel`. |
| A claim or `checkExecutable` fails before the `try` | `failed: run_terminated`, by the report | No exit runs. **Residual:** the containers go to the reaper's TTL pass and the tree stays. |
| A terminated run's claim activity commits while the report reconciles | `failed: run_terminated`, by the report | One transaction: the claim conflicts with the trigger arm's write, and the retry's token arm fails the claimed row ([The lane's report](#the-lanes-report)). |
| A restart between `createTaskSandbox` and `runExecuteSession`, or while a task waits for approval | `failed: sandbox_not_released`, or the create path | `runExecuteSession` runs only in the container its run created or resumed, live in this process; one the previous instance started fails the task `sandbox_not_released`, and the exit's release removes it. A run that hasn't created one yet misses `tryResumeTaskSandbox` and creates one, removing the task's containers first. |
| A restart between `createTaskSandbox` and `runPlanSession` | Owned | The container's row names the previous instance, so `runPlanSession` doesn't attach to it, even while boot's crash reconcile is still running or after it failed to remove it. It removes the task's containers and creates one only once they are confirmed gone; a removal the reconcile has in progress leaves the row live and is waited for, one 20-second deadline in all, not taken as done. A removal refused or unconfirmed fails the task `sandbox_not_released`, and the exit's release tries again. The home volume is unlabelled, so neither the reconcile nor the removal touches it. |
| A restart while an Inngest verify run holds a container (until PR 4) | `failed: unexpected_error` | `resume(state)` refuses a container another instance started, so the run's next exec throws into its catch, which records the failure and removes the task's containers; no exec runs in a container boot's crash reconcile is killing. |
| No coding sandbox is configured | Nothing new admitted: `delegate` refuses | The database-only activities (`claimCodingTask`, `checkExecutable`, `readHandOff`, `recordRunFailure`, `notifyCodingStream`, `reconcileCodingRun`), a `releaseTaskSandbox` that returns `removed`, and a `teardownTaskWorktree` that keeps the tree and returns `errored` are registered either way, so a run that starts fails its task at its first sandbox activity, its exit still sends the notice, and the report still reconciles; the cutover abandons a `queued`, approved or `pending_fix` task ([Cutover re-arm](#cutover-re-arm)). |
| The exit's sandbox release is `unconfirmed` | `failed` or `cancelled`, tree kept | **Residual:** a kept tree; the container goes to the reaper's TTL pass. |
| An exit activity exhausts its attempts after the row is `failed` | `failed`, announced, tree maybe kept | The exit runs once; its failure fails the workflow. The announcement was owed with the failure; the report reads the row and writes nothing. A teardown that fails keeps the tree ([Worktree teardown](#worktree-teardown-proposed)). |
| `parkPlan`'s result lost after it committed | `awaiting_approval` | The exit reads `left` moved from `parking` and sends `notifyPlanFinalized`, the keyboard as the row's stamp says; nothing is released. |
| The relay or Temporal is down after a hand-off or failure commits | Parked or `failed`, the event `pending` | The relay sends it once Temporal is back ([owed-events.md → Failure modes](owed-events.md#failure-modes)). |
| The dispatcher refuses a hand-off's owed trigger | Parked, the event `refused` | **Residual:** the task holds its admission slot until an operator runs `cogmo events owed retry` after a fix, or `cogmo coding cancel`; the `events:owed` check warns meanwhile. |
| A deploy mid-session | `failed: run_terminated` | [Sandbox, restarts and deploys](#sandbox-restarts-and-deploys). |
| A deploy with a run between activities | Unchanged | Replay; `patched()` for a command-order change. |
| Workflow-task failure (a bug, non-determinism) | The run stalled, its lane slot held | The server retries the task until a deploy fixes it ([Lane](orchestration-temporal.md#lane)). |
| A duplicate trigger, within retention | One run | The lane drops it while queued or running, the server refuses it after. |
| A duplicate trigger past retention, a relay's republish, or a re-arm of a hand-off already taken | `skipped` | The claim, before the `try`; the new execution's token differs from any old claimant's. |
| Two runs of one function for one task | One | The lane's limit 1, then the claim. |
| A predecessor fails after its hand-off | Parked or a successor's | Its failure write reads `left` moved; the report's token arm matches only the predecessor's own execution, and its trigger arm only the predecessor's own unclaimed trigger state. |
| A late report after its job id recurs past retention | The new execution's | The report carries the old run id, so neither arm matches the new token. |
| Cancel at a parked status, or with the job queued in its lane | `cancelled` | The claim skips. **Residual:** the tree stays until the task's resources are swept. |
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
| A failure no live subscriber renders (`run_terminated` from the report, `cutover_abandoned`, any reason after a restart) | `failed`, announced on the bus | The announcer posts only a skills-repo task's failures: its pre-submit's, and any after a fix pass ([Announcing](#skills-repo-pre-submit-proposed)). **Residual:** the user learns of it by asking ([Not in this slice](#not-in-this-slice)). |
| The process restarts while a task runs | Progress lost for that task | Subscribers are in process. |
| The cutover lands mid-run | Re-armed, or `cutover_abandoned` | [Cutover re-arm](#cutover-re-arm). **Residual:** an abandoned task's tree stays on the host. |

### Tests

| Tier | File | What it pins |
|-|-|-|
| Unit | `recording-activity.test.ts` | A throw records `unexpected_error` and throws `recorded_at_source` with an `exit` that `readActivityFailure` parses; on a row the run doesn't own, `left`; an aborted `cancellationSignal` rethrows the cancellation untouched; a failing write throws a plain `Error`. Red first: a use case that throws under bare `resultActivity`. |
| Unit (PGlite) | `store.test.ts` | `failTaskIfOwned`'s arms (`failed`, `ours`, `left` ended and moved, `not_found`); `failTaskAtTrigger` only at the exact pending state (a different stamp or pass writes nothing); `attachTaskPr`'s `attached`, `already` and `conflict`; an advance under another token is `stale`; `task-failed` owed in the failure's transaction and rolled back with it; `transitionTaskPendingFix` clears the verify output; `listTasksForCutover`. Red first: `failTaskIfNonTerminal` fails a successor's `verifying` row. |
| Unit | each use case over fake deps (`claim-coding-task`, `check-task-credentials`, `plan-session`, `park-plan`, `check-executable`, `create-task-sandbox`, `execute-session`, `execute-outcomes`, `verify-stage`, `verify-publish`, `open-pr`, `record-run-failure`, `reconcile-coding-run`) | Each outcome arm; text stays on the row; a hand-off and its owed trigger commit together; the container is removed before the hand-off; `verify-complete` is owed on a failing suite; `openPullRequest` adopts an existing PR before and after an ambiguous create; a claim under an old execution's token is `lost`. |
| Unit | `task-watch.test.ts` | Losing ownership aborts the exec within one poll; a failed read changes nothing; Temporal's abort throws a `CancelledFailure`, the watch's returns `left`. |
| Unit | `rearm-coding-tasks.test.ts` | The action per status, cleanup before a parked trigger; a second run lands on the same ids and fails nothing twice. |
| Unit | `bundle.test.ts`, `define.test.ts`, `task-functions.test.ts` | The workflow files bundle with no forbidden import; the execute functions share one scope and limit (`task-functions.test.ts`); `where` keeps a non-coding report from starting `coding-task-run-failed`; `CodingRunReportSchema` refuses a failure other than `coding_run_failed`; the lane's report carries the child's run id and its id. |
| Unit, replay | `temporal/flow/replay.test.ts` | Histories `coding-task-start`, `coding-task-start-cancelled`, `coding-task-execute`, `coding-task-execute-fix`, `coding-task-verify`, `coding-task-verify-hand-back`, `coding-task-run-failed`, `coding-progress`, recorded with `RECORD=1` by the integration files below. |
| Integration | `plan.integration.test.ts`, `execute.integration.test.ts`, `verify.integration.test.ts` | With stubbed activities on the file's task queue: a lost claim; each `RunExit`; `left` moved touches nothing; an exhausted exit activity fails the run with one exit; a cancel during the exit or answered by a mapped failure ends it cancelled; the workflow's own cancel waits for the activity, runs `recordRunFailure` and the exit in `nonCancellable` and rethrows. |
| Integration | `verify-orchestrator.integration.test.ts`, `coding-flow` | The real activities against Local-Docker: a task from start to `pr_open`; a Cancel mid-suite stops it within the poll. Run with their peers ([testing.md](../.agents/rules/testing.md)). |
| Integration | `plan-no-sandbox.integration.test.ts` | On a worker registered as boot registers it with no coding sandbox, a plan run fails its task at its first sandbox activity and its exit still sends the notice. |
| Integration | `run-failed.integration.test.ts` | A terminated run fails its task `run_terminated` once; a job that failed before its claim fails its parked task; a predecessor's report leaves the successor's task alone. |
| Integration, owed | `coding-shutdown.integration.test.ts`, not yet built | A worker shut down mid-session: the activity's failure reaches the catch's lost row, and the task ends `run_terminated`. Its recorded history pins the cause the pinned SDK delivers. |
| Integration | `transport/coding-progress.integration.test.ts` | `follow_coding_task` reaches the Telegram subscriber once per task and chat; a follow after the plan finalized renders the keyboard; a channel without it answers `unsupported`. |

### Build order

Each PR moves what it names wholesale, deletes the Inngest version and adds the re-arm rows of what it moves ([temporal.md](../.agents/rules/temporal.md) → On the train). Until PR 4, `coding-task-reconcile` keeps watching the orchestrators still on Inngest, the shared stage files carry both their step form and their use case, and Inngest runs keep the unguarded writes. Train builds are never deployed, so no run crosses an engine move except at the cutover, which the re-arm covers.

| # | PR | Contains | Gates |
|-|-|-|-|
| 1 | `refactor(coding): pass an abort signal to the coding execs` | `signal` on `BackendCallContext`, the claude runners, `runVerifyStreaming`, `runCommitAndPush` and the dry run; no caller passes one yet | Unit files touched |
| 2 | `feat(coding): run the plan orchestrator on temporal` | `codingPlanWorkflow` and its activities; the run token, `failTaskIfOwned` and the `claimant` predicate; `recordingActivity` with the temporal.md rule; the watch; `coding/task/start`, `plan-approved` and `failed` in `OWED_EVENT_TYPES` (`start` with `admitCodingTask`, [owed-events.md → Rollout](owed-events.md#rollout) slice 4); `coding-task-run-failed`, `where` and the lane report's `childRunId`; `coding-progress`, `follow_coding_task` in `transport/types.ts` and [adapters.md](transport/adapters.md#channel-actions), Telegram's `act` and snapshot loader; `cutover_abandoned` in the enum, the event schema and the announcer's table; `failTaskAtTrigger`; the plan's re-arm rows; its histories | Unit; plan, progress and run-failed integration files with their peers |
| 3 | `feat(coding): run the execute orchestrator on temporal` | `codingExecuteWorkflow` with both functions, `handOffToVerify`, its activities and histories; the Approve tap records `plan-approved`; `cli-done` and `presubmit-refused` owed; execute's re-arm rows | As above |
| 4 | `feat(coding): run the verify orchestrator on temporal` | `codingVerifyWorkflow`, its activities and histories; `verify_output` with its migration and CHECK; `verify-complete`, `pushed` and `pr-opened` owed, `prUrl` optional; `attachTaskPr`; verify's re-arm rows; `coding-task-reconcile`, the step forms and the Inngest replay tests deleted | As above; the Local-Docker flow |

Docs move with each PR, and PR 4 deletes [Inngest step boundaries](#inngest-step-boundaries) and [Worker-death reconciliation](#worker-death-reconciliation-confirmed).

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
- Announcing a failure no live subscriber renders: the announcer posting `run_terminated` and `cutover_abandoned` for any task with a conversation changes its `ANNOUNCED` table and repo filter, renders a notice for a task that failed before allocation, and needs every channel's failure-notice handler to render a non-skills task.
- One workflow per task waiting on an approval Update ([message passing](https://docs.temporal.io/develop/typescript/workflows/message-passing): an Update returns a verdict to the tapper and a validator can refuse it). It would replace `plan-approved` and the execute trigger, and hold a lane slot for days.
- More than one attempt for forward writes, which the token makes safe to retry.
- Tearing down an abandoned task's tree at the cutover, and sweeping kept trees.
- Re-following progress after a restart.
- An integration test of a `TimeoutFailure` read as `run_terminated`, with the containers removed before the teardown: the activities' timeouts are the workflow's constants, so the harness can't shorten one, and the shortest is 30 s.

## Skills-repo pre-submit `[proposed]`

A coding task on the skills repo ends in a PR that the auto-register deploys ([skills.md → Where the classifier runs](skills.md#where-the-classifier-runs)). A register refusal reaches the owner as a message after the task has ended, and never reaches the author. Register makes checks that the CLI's `.cogmo/verify` does not:

- on the server, with its TypeScript and grammar: the gates (size, syntax, entrypoint, dynamic code, effects), the classifier, the path rules (a skill's four files, in one skill directory), the Pyodide check, and ajv over the schemas;
- in skills-image sessions or the server's Pyodide child: Imports, CPython's compile, the schema import, and a container-tier skill's tests with no network interface and a 60 s cap ([skills.md → Register-time tests](skills.md#register-time-tests-confirmed-except-where-marked)), which `.cogmo/verify` runs on the sandbox's network, uncapped;
- the checks `.cogmo/verify` shares (ruff, the format check, pyrefly, the suppression rule), with the release's toolchain, which a branch cut before the latest toolchain commit does not carry.

The lockfile compile is not among them. The toolchain pins `python-version`, `generate-hashes` and `no-header`, so the author's plain `uv pip compile` writes register's bytes; only the package index moving between the two compiles makes them differ ([Residual](#residual)).

The pre-submit runs register's own checks as a dry run on the task's pushed tip, before the PR opens, and hands a refusal to a fresh execute session for a fix pass, at most twice per task. The checks are register's code, run on the commit register will read, so they match register by construction. Nothing is delivered into the sandbox: the CLI receives the findings as prompt text.

It applies to the repo named `skills`, which runs on the built-in sandbox. Once `coding_repos.connector_id` lands ([connectors.md](connectors.md)), `chk_coding_repos_skills_on_sandbox` (`name <> 'skills' OR connector_id IS NULL`) keeps that row off a connector, and its tasks copy the null. No other repo's verify run changes.

**Alternatives.** A copy of register's checks shipped into the sandbox drifts from register: every check register adds must ship again, and the server-side checks need the server's code; a trial copy kept missing checks register makes (its path rules, a deleted skill, a stale lockfile). An endpoint the CLI calls from inside its loop needs a route from the sandbox to Cogmo, which a Daytona sandbox does not have. Resuming the same CLI session needs its session file to outlive the verify run, which on Daytona means keeping the execute sandbox alive through verify. A fresh execute session, seeded with the goal, the approved plan and the findings, needs none of that and works the same on both backends: the branch carries the work, and the size gate keeps a skill small enough for a fresh session to read.

### Placement

The `presubmit` stage runs in the verify orchestrator, between `commit-and-push` and `transition-pushed`:

```text
verify:  claim → credentials → sandbox → run-verify → commit-and-push → presubmit ──passed──▶ transition-pushed → open-pr
                                                                            │
                                                refused, not repeated, a pass left
                                                                            ▼
                                         pending_fix ──▶ execute: fix pass ──▶ pending_verify ──▶ verify
```

- **After the push.** Register reads commits: `locateSkill` diffs `main...tip` and reads the author's commits, and every later check reads blobs at the tip. That commit exists once `commit-and-push` makes it. Nothing earlier can be read the way register reads it. The host runs no git in a sandbox-written tree ([Worktree teardown](#worktree-teardown-proposed)), and `SandboxSession` has no file read, so reading the tree through the sandbox would mean re-implementing register's git reads over a file list.
- **Register's read.** The step fetches the pushed branch from `remote_url` into the bare repo, as `autoRegisterSkill` does, under `refs/cogmo-presubmit/<task-id>`. That ref sits outside `refs/heads/`, so no `cogmo skills register --branch` can name it, and the step deletes it when the dry run returns. The fetch reaches the PAT through `withGitAskpass` inside the step body. The dry run judges the fetched tip, the one the auto-register will fetch. A fetched sha other than `commit-and-push`'s, when something else pushed the branch, is `unavailable` (`branch_moved`): the PR names `commit-and-push`'s sha, and register will judge the other.
- **After `run-verify`**, so the dry run's sessions are spent only on a tip that passed `.cogmo/verify`, and a finding never competes with a red suite.
- **Before `transition-pushed`**, so a refused tip opens no PR and reaches no register, and `coding/task/pushed` fires once, for the tip that passed.

### The dry run

`SkillRunner.checkRegister` runs `checkRegisterDryRun` ([skills.md → Where the classifier runs](skills.md#where-the-classifier-runs) → Dry run) with the runner's own deps: the sandbox client, lockfile compiler, capabilities and bare repo that register uses. It is register's steps 3 to 5 on a sha:

| Register step | In the dry run |
|-|-|
| 1. Lock | no: it is inside the deploy transaction |
| 2. Base, and S10's spec comparison, for a draft's register | with S10, both read-only: spec drift is a finding, and a moved base is a `base_moved` verdict |
| 3. Fast-forward | yes, read-only; `main` not an ancestor of the tip is `stale_base`, and the dry run stops there, as register does |
| 4. Read and classify | yes: host-side, no session. A `blocked` tier is a verdict, not a finding: the dry run goes on through step 5, and a refusal there wins over it, as register's would |
| 5. Lockfile, Pyodide, CPython checks, schemas, ajv | yes: sandbox sessions, and nothing of the deploy written |
| 6. No-op, 7. Pending | no: they are in the transaction, and a pending deploy is the owner's to resolve |
| 8. Writes | no |

It writes nothing that register's transaction or its post-commit steps write: no `skills` or `skill_deploys` row, no `update-ref`, no mirror push, no branch delete, no notification. Its writes are those of any register's checks: the venv its install session populates under the lockfile hash (which the real register then finds `.ready`), the wasm wheel cache, its sessions' own rows, and once S7 lands its `skill_register_sessions` row ([With S10](#with-s10)).

```typescript
type RegisterDryRun =
  | { kind: "passed"; sha: string; riskTier: SkillRiskTier }   // auto, notify, approve
  | { kind: "blocked"; sha: string; reasons: readonly SkillRiskReason[] }   // joins with the blocked tier
  | { kind: "refused"; sha: string; findings: readonly string[] }  // register's terminal rejections, as RegisterResult.errors writes them
  | { kind: "stale_base"; sha: string; mainSha: string }
  | { kind: "unavailable"; sha: string | null; cause: DryRunUnavailable; detail: string };
type DryRunUnavailable =
  | "registrar_unavailable" | "schema_import_unavailable" | "lockfile_transport"  // register's pausing rejections
  | "fetch_failed" | "branch_moved" | "deadline";
// with S10, a draft's dry run adds | { kind: "base_moved"; sha: string; liveGitSha: string | null }
```

`blocked` arrives with the blocked tier ([skills.md → Risk tiers without a human](skills.md#risk-tiers-without-a-human)); until then the dry run never returns it. Each verdict maps to one transition, with its reason, in the [State machine](#state-machine) table.

**What register's code gains** (slice 1) `[confirmed]`. `prepareRegister` takes the tip's sha, and `registerSkill` resolves the branch first. `readManifestLockfile` returns the compile's error kind rather than a string. The rejection splits into terminal and pausing at the checks that know which: the gates' and the CPython runner's `registrar_unavailable`, the compile's `transport_failed`, and the schema import's `unavailable` variants. `registerSkill` flattens the rejection into `RegisterResult.errors`; the typed `RegisterRejection` union is S10's. The step's signal is the auto-register's 300 s deadline. The step body maps the deadline's abort, a failed fetch and a moved branch to `unavailable`; any other throw is a bug, and fails the task `unexpected_error` through the catch, as in every step.

**Cost.** One dry run costs what one register's checks cost. The host gates take milliseconds. With a sandbox backend there is the check session. With dependencies there are also the lockfile compile and an install session, both reaching the package index, and on the wasm tier the Pyodide lookups. The container tier adds its schema-import session. `[proposed]` A container-tier tip with a `test_skill.py` adds a test session, on a backend that creates sessions with no network and, with dependencies, mounts the shared venv volume. That is one to five sessions. With no backend configured, register skips the compile and the checks, and so does the dry run.

### The fix pass

A `refused` verdict with a fix pass left moves the task to `pending_fix`, owing `coding/task/presubmit-refused` in the same transaction. That event starts `coding-task-execute-fix`, the execute workflow's second function. It claims `pending_fix → executing`, creates a fresh sandbox, and starts a fresh execute session (`claude -p --permission-mode bypassPermissions`, no `--resume`) with the `fix` prompt ([Skeleton](#skeleton)), through `CodingBackend.fix`. The branch holds the work. Then the execute tail runs: `handOffToVerify`, owing `cli-done` at the pass. The next verify run runs `run-verify`, pushes and dry-runs again. No plan gate applies, since the pass works inside the approved plan.

**The bound.** Two fix passes per task (`PRESUBMIT_FIX_PASSES`), so a task runs at most three execute sessions, three verify suites and three dry runs, then the real register. A refusal with no pass left fails the task `presubmit_refused`. So does a repeated refusal: a `refused` verdict that an earlier pass stored for the same tip sha under the same `releaseVersion`, since the same tip under the same release gets the same verdict, unless `[proposed]` a flaky or slowed test suite gave it ([skills.md → Register-time tests](skills.md#register-time-tests-confirmed-except-where-marked) → Determinism). `presubmit` reports it without a dry run ([Inngest](#inngest)), and an unchanged tip under a new release gets a fresh dry run. Failing beats opening the PR: register would reach the same verdict, such a suite aside, after paying for its sessions again, and the PR would only be closed.

**The sandbox.** The verify run that hands back reaps its sandbox and releases its askpass dir in `teardown-before-fix`, ahead of `transition-pending-fix`, so the fix pass's trigger is owed only once the reap has run, and the reap never removes the fix pass's container, which carries the same task label. Once `teardown-before-fix` has returned, the run's `finally` skips its sweep and its askpass release; a run that never reached it sweeps and releases as on any other exit. The fix pass never calls `tryResumeTaskSandbox`. It creates its sandbox through execute's create path: `checkTaskCredentials` (the Claude token), then `createTaskSandbox`, which removes the task's containers first. The container mounts the host tree, which holds the work and any commit verify made, and no askpass dir, as execute's does.

**Budgets.** `task_token_budget` and `task_wall_time_seconds` are the task's. The fix prompt names the token budget left after the recorded usage. A fix pass adds its usage to the row's: `runExecuteSession` writes through `addTaskResourceUsage`, which sums tokens and cost in one UPDATE, while every other execute run writes through `setTaskResourceUsage`. The same UPDATE records the pass as `resource_usage.counted_fix_pass` and runs only while the recorded pass is below this one, so a repeat after a lost result adds nothing. Both writes carry the run's token. Both budgets are prompt guidance until the enforcement the [Self-verify clause](#self-verify-clause) specifies is built (todo.md).

**Announcing.** After the first execute session, nothing renders a failure: verify publishes nothing, and the registry released the execute stream at the first `execute_complete`. So a subscriber on `coding/task/failed` posts a skills-repo task's failure into its conversation when the reason is `presubmit_refused` or `presubmit_stale_base`, or when the task had a fix pass (`presubmit_fix_passes ≥ 1`), which covers a fix session's `cli_exit_error` and a `verify_failed` after a fix. It emits `coding/task/failure-notice` (`{ conversationId, taskId, reason, detail, branch }`, `detail` read from the row's `failure_detail`), which the channel renders as a coding-task failure with `describeTaskFailure`, so a `skills/deploy/outcome` stays a register result alone. For `presubmit_stale_base`, the notice names the pushed `cogmo/<idShort>` branch, so the owner can merge `main` into it and register it by hand. A task with a null `conversation_id` gets no notice. The subscriber, `coding-announce-task-failure` on Temporal, runs once per task, as every `coding/task/failed` consumer does ([Worker-death reconciliation](#worker-death-reconciliation-confirmed)), and emits from its `announceTaskFailure` activity under id `failure-notice-<taskId>`, so a retry of that activity after a lost result posts nothing twice.

**Sizes.** The verdict on the row keeps the CPython runner's bound: the first 100 findings, each cut at 400 code points, then a count of the rest per check, where a skills-image tail past the 100 adds its own count and keeps its file. The fix prompt carries that list. `failure_detail`, and with it `coding/task/failed`, carries at most 8 KiB, as verify output does, cut at a finding boundary with a count of the rest. The chat post fits Telegram's 4096 characters the same way; any other failure a fix pass announces keeps its detail's end, where the output failed. `coding/task/presubmit-refused` carries no findings: the fix session reads them from the row.

### State machine

**Unit.** The `coding_tasks` row. A pass is its `presubmit_fix_passes`, the count of fix passes granted, from 0 to 2. Every claim, guard and id of a pass reads it.

**States.** `pending_fix` joins `coding_task_status`. It means the pre-submit refused and a fix pass is owed, with no run holding the task: an automatic transient, by the naming convention.

```text
verifying ──passed, blocked, unavailable──▶ pushed → pr_open
verifying ──refused, not repeated, a pass left──▶ pending_fix ──claim-fix-pass──▶ executing → pending_verify → verifying
verifying ──refused otherwise──▶ failed: presubmit_refused
verifying ──stale_base──▶ failed: presubmit_stale_base
```

Every non-terminal status, `pending_fix` included, keeps its `→ failed` and `→ cancelled` edges. This table is the home of the pre-submit's transitions, and maps each verdict to one; the [Task lifecycle](#task-lifecycle-confirmed) table points here.

| Transition | Writer (step) | Guard | Writes | Why |
|-|-|-|-|-|
| `verifying`, no status change | verify, `presubmit` | conditional on `verifying`; skipped when the row already holds this run's verdict for this pass, or a repeated refusal | `presubmit_verdict`, keyed by this run and pass | a re-run tells its own earlier write from an earlier pass's refusal by the key, and so does the bare body: a returned verdict keyed to another run or pass is a repeated refusal |
| `pending_verify → verifying` | verify, `set-status-verifying` | the verify claim, also matching `presubmit_fix_passes` to the trigger's `fixPass` | `claimed_by_run_id` | a trigger from an earlier pass loses here |
| `verifying → pushed` | verify, `transition-pushed` ([Task lifecycle](#task-lifecycle-confirmed)) | a `passed`, `blocked` or `unavailable` verdict, and with S10 `base_moved` | — | `base_moved` ends nothing here: the draft's register ends the draft ([skills.md → Coding failures](skills.md#coding-failures)). `blocked` is the owner's call: the author cannot fix a deployment that lacks enforcement, so register writes the `blocked` deploy row, and under S10 the draft parks at `risk_blocked` for the owner's Override. `unavailable` is skipped, neither paused nor failed: `coding_tasks` has no pausing state, failing would end the task (and spend an S10 round) on an outage, and register runs the same checks again with its own pausing outcome |
| `verifying → pending_fix` | verify, `transition-pending-fix` | conditional on `verifying`, on the row's verdict being `refused` and keyed to this run at pass `$n`, and on `presubmit_fix_passes = $n`, where `$n` is the trigger's `fixPass` and `$n < 2`; taken only when the step's verdict carries this run's key, so is not a repeated refusal | `presubmit_fix_passes = $n + 1`; `coding/task/presubmit-refused` follows only when it fires | [The fix pass](#the-fix-pass) |
| `pending_fix → executing` | execute, `claim-fix-pass` | conditional on `pending_fix` and `presubmit_fix_passes` equal to the trigger's `fixPass` | `claimed_by_run_id` | — |
| `verifying → failed` | verify, `transition-presubmit-failed` | conditional on `verifying`; a `refused` verdict that is repeated (keyed to an earlier pass, whose refusal of the same tip and release the step returned) or has no pass left, or `stale_base` | `presubmit_refused` with the findings, or `presubmit_stale_base` with both shas | `refused`: [The bound](#the-fix-pass). `stale_base`: register refuses the tip whatever the author changes, since `main` only moves forward. The fix is a merge of `main`, which Cogmo makes at an attempt's start (S9), and the sandbox's `origin/main` can lag the bare repo's. Failing here spares register's sessions and a PR, and S10 reads it as a new attempt |

Both claims match the pass, so a trigger from an earlier pass, redelivered past the bus's window or replayed, loses at its claim before any failure machinery. With the claim pinning the count, a count that differs at `transition-pending-fix` is an invariant violation, and the step throws. The refusal exits are conditional on `verifying`. `stale` at `pushed` or `pr_open`, statuses only the run's own memoized steps reach, reads as passed, and the run carries on to them. `stale` at `failed` with the verdict's reason is the run's own commit, and the run goes on to `emit-task-failed`.

**Per-state data.**

| Column | Shape | Written |
|-|-|-|
| `presubmit_fix_passes` | `SMALLINT NOT NULL DEFAULT 0` | The default is the start of every task's count, the one value an insert can mean, and it backfills the existing rows. Moved only by `transition-pending-fix`. `chk_coding_tasks_fix_passes_bound` holds it between 0 and 2, the bound `PRESUBMIT_FIX_PASSES` also holds, and the two change together |
| `presubmit_verdict` | `JSONB`, `PresubmitVerdictSchema`, checked by Zod on read and write (`jsonbZod`): the key, which is `runId` (the verify run that claimed the task, its `claimed_by_run_id`) and `fixPass`; `checkedAt`; the server's `releaseVersion`; and the `RegisterDryRun` variant's fields. Flat, so `->>'kind'` reads the variant | the latest dry run's verdict, written by the `presubmit` step of the run and pass its key names; null until the task's first, and on every other repo's task |

- `chk_coding_tasks_fix_owed`: `status <> 'pending_fix' OR (COALESCE(presubmit_verdict->>'kind' = 'refused', false) AND presubmit_fix_passes >= 1)`. Without the `COALESCE`, a null verdict makes the comparison null, which a CHECK accepts.
- `chk_coding_tasks_queued_bare` adds both columns at their start values. `chk_coding_tasks_plan_at_gate` and `chk_coding_tasks_approval_after_gate` add `pending_fix` to the statuses that hold `plan` and `plan_approved_at`. `chk_coding_tasks_pr_metadata_after_push` keeps `pr_metadata` null at `pending_fix` as written.
- `ADD VALUE 'pending_fix'` commits in its own migration file, ahead of the CHECKs that name it ([architecture-rules](../.agents/rules/architecture-rules.md) → splitting one migration). No CHECK names the failure reasons, so they need no split. Which slice migrates what is under [Slices](#slices).

**Failure reasons.** `presubmit_refused` and `presubmit_stale_base` join `coding_task_failure_reason` ([Failure reasons](#failure-reasons-confirmed)).

**A stuck `pending_fix`** holds the skills repo's one admission slot until a run claims it. Only an older build's worker taking the fix-pass trigger during a rolling deploy strands it ([Failure modes](#failure-modes)). The owner's way out is `cogmo coding cancel <task-id>`, which cancels any non-terminal task through `cancelTaskIfActive` (`user_cancelled`) and so frees the slot; under S10 the draft's Abandon cancels its task.

**Modules.** The stage is `presubmit-stage.ts`. Its transitions go through `task-lifecycle.ts` (`CLAIMS.fix`, `advanceTask`), the hand-back's through `presubmit-hand-back.ts`, and all through the store's conditional UPDATEs, as every coding transition does. The cancel is `src/cli/coding.ts`.

### Inngest

| Step | Run | Notes |
|-|-|-|
| `presubmit` | verify, skills repo | The fetch, the dry run and the verdict write run in one body, which returns `{ verdict }`, the keyed verdict, in every slice; the sessions never run in the bare body. The body reads the row's verdict first, with three outcomes. (1) A verdict keyed to this run and pass is the step's own earlier commit, whose result Inngest lost: it is returned with no second dry run, as a claim takes `stale` at its own target with its own run id for its own (`claimTask`). (2) A `refused` verdict an earlier pass stored for the same tip sha and `releaseVersion` is returned under that pass's key, and nothing is written. (3) Anything else runs the fetch and the dry run, deletes the scratch ref, then writes the verdict under this run's key and returns it. The bare body reads a returned verdict keyed to another run or pass as a repeated refusal; the result carries no flag. Durable because it runs sessions against the network, and its result selects disjoint step sets |
| `teardown-before-fix` | verify, a hand-back | `deleteByTaskId`, then the askpass lease's release, ahead of the transition. Inside the step, so no replay repeats the release after the fix pass has provisioned the same path. Its returned result, and only that, makes the run's `finally` skip the sweep and the release |
| `transition-pending-fix` | verify, a refusal handed back | Conditional. When it fires, its transaction records `presubmit-refused` owed, `{ taskId, fixPass: $n + 1 }` under id `presubmit-refused-<taskId>-f<n+1>`, and the relay is woken after the commit. `stale` at `pending_fix` with the count at `$n + 1` is this step's own commit |
| `transition-presubmit-failed` | verify, a refusal not handed back, or `stale_base` | Conditional `verifying → failed`; `emit-task-failed` and `teardown-worktree` follow, as on verify's other failure exits |

- **Replays.** A verify run plans one more step on a pass (`presubmit`), and up to three more on a hand-back or a failure exit. Its bare body (two point reads, the identity and Claude-token decrypts, the memoized claim) runs once more per step, none of it billable. A fix-pass run is an execute workflow on the create path, its claim `CLAIMS.fix` at the trigger's pass, and its prompt built inside `runExecuteSession` from the row's verdict and plan.
- **Ids per pass.** `coding/task/cli-done` gains an optional `fixPass`, and an absent one reads as 0. Its id is `cli-done-<taskId>` at pass 0 and `cli-done-<taskId>-f<n>` after; `verify-complete-<taskId>` takes the same suffix. `pushed-`, `pr-opened-` and `task-failed-` fire once per task and keep their ids. A run reads the pass from its trigger, never from the row, which its own transitions change.
- **The counter is durable**: a column moved by one conditional UPDATE guarded on its previous value, never counted from runs or step results.
- **Idempotency.** A dry run writes no deploy state. Its verdict write is conditional on `verifying` and keyed by the run and the pass, so a re-run of the step recovers its own verdict instead of judging it a repeat. The fetch force-updates the scratch ref. Each transition is exactly-once through its guard, and each emit through its id.

### Failure modes

Every run reaps its own sandbox: execute at its hand-off, verify in `teardown-before-fix` before a hand-back and in its `finally` otherwise, and a fix pass at its own hand-off; execute's create path removes the task's containers before it creates one. Each reap is `deleteByTaskId`, which takes every sandbox with the task's label, so a reap that fails leaves its sandbox until the next run's. When no run follows (a task's last run, whose `finally` swallows a failed sweep), that sandbox waits for the reaper's TTL pass, as do the sandboxes of a run that dies.

| Crash point or condition | State left | Why safe, or the residual |
|-|-|-|
| The worker dies inside `presubmit` (the fetch, a dry-run session), or after its verdict write, and the run fails | `verifying`, perhaps with the verdict written, a scratch ref in the bare repo and a session running | `inngest/function.failed` → reconcile fails the task `run_terminated`; the reaper deletes the session past its `expiresAt`. The scratch ref is inert: outside `refs/heads/`, and the mirror pushes only `main`. **Residual:** the ref stays in the bare repo until removed by hand |
| `presubmit` writes its verdict, then Inngest loses the step result and runs the step again | `verifying`, the verdict keyed to this run and pass | the re-run finds its own key, returns the stored verdict under it and runs no second dry run, so a refusal still gets its fix pass. The scratch ref went before the write, and this path fetches nothing |
| A throw inside `presubmit` other than the mapped failures | `failed: unexpected_error` | a bug, recorded by the catch as in every step |
| The dry run outlives the deadline: a sandbox create or delete, which takes no signal, stalls | `verifying`, the verdict `unavailable` (`deadline`) | `presubmit` races the dry run against the deadline and writes the deadline's verdict, so the PR waits no longer than the deadline. The abandoned checks run on: the abort stops what takes the signal, each session is deleted by the check that opened it once its create returns, and the reaper deletes one whose create never returns past its `expiresAt`. They read the tip by sha, so the scratch ref's delete does not cut them short. Whatever they settle to is dropped, a failure logged: only the step writes the verdict, once, under its key |
| `transition-pending-fix` commits, then its result is lost | `pending_fix`, or `failed: run_terminated` | the trigger is owed with the commit, and the relay sends it; a re-run of the step reads `stale` at `pending_fix` with the count at `$n + 1` and takes it as its own commit. A worker that dies instead fails the run, and reconcile fails the row; S10 starts a new attempt |
| `transition-presubmit-failed` commits, then its result is lost | `failed` with its reason | a re-run reads `stale` at `failed` with the verdict's reason as its own commit and goes on to `emit-task-failed`. A worker that dies instead fails the run, and reconcile reads `already_terminal` and emits nothing. **Residual:** as for every in-run failure exit, that task ends unannounced |
| `transition-pending-fix` fails after `teardown-before-fix` | `failed: unexpected_error`, announced | the `StepError` reaches the catch, whose `record-catch-failure` fails the `verifying` row; nothing was owed, so no fix pass starts |
| The verify run dies after `transition-pending-fix` commits, before it returns | `executing` under the fix pass, then `failed: run_terminated` | reconcile reads no claimant, so it fails a task the fix pass now holds (todo.md). **Residual:** once per hand-back, while verify runs on Inngest |
| The owner removes or rotates a credential between `transition-pending-fix` and the verify run's last invocation | `failed: credentials_unavailable`, while the fix pass holds the task | the bare body re-reads the identity and Claude token on every invocation, and its credentials exit fails any non-terminal task (`failTaskIfNonTerminal`), so it can fail the task the fix pass now holds and, on bind-mount, reap its sandbox; the fix pass's next transition reads `left`. **Residual:** an operator action inside one invocation's window (todo.md) |
| A trigger from an earlier pass, redelivered past the bus's window or replayed | unchanged | its claim matches the pass and loses, before any failure machinery |
| `teardown-before-fix` fails to reap (its errors are swallowed) | the verify sandbox up, `pending_fix` | the fix pass's `createTaskSandbox` removes the task's containers first and creates one only once they are confirmed gone; a removal refused or unconfirmed fails the task `sandbox_not_released`, and the exit's release tries again |
| A fix pass breaks the suite | `failed: verify_failed`, announced | `run-verify` keeps the no-retry rule |
| A fix pass leaves more or other findings, edits outside the skill (`owned_paths`), or deletes it (`nothing_to_register`) | `pending_fix` again, or `failed: presubmit_refused` with the last findings | each is a finding of the next dry run, and the cap ends the loop |
| A fix pass changes nothing | `failed: presubmit_refused` | the refused verdict an earlier pass stored has the same tip sha and release, so `presubmit` returns it under that pass's key, writes nothing, and no pass repeats it. Under a new release the tip gets a fresh dry run |
| A fix pass amends or rebases commits already pushed | `failed: branch_conflict`, announced | no push forces; the `fix` prompt says to commit on top |
| A fix session ends in error, or a fix-pass step throws | `failed: cli_exit_error` or `unexpected_error`, announced | as for execute |
| Cancel during the dry run or during a fix pass | `cancelled` | as a Cancel during the suite or during `execute-cli`: the next transition reads `left` and the run reclaims |
| Cancel at `pending_fix`, when no run holds the task | `cancelled` | the next claim skips it. No sandbox is left, since the hand-back reaped it before the emit. **Residual:** as at `pending_verify`, a bind-mount worktree stays |
| An older build's worker takes a fix-pass run during a rolling deploy | `pending_fix`, holding the admission slot | its execute body knows only the approval claim, which loses, and nothing emits the trigger again. The owner cancels the task ([A stuck `pending_fix`](#state-machine)) |
| Two dry runs at once | — | a task has one verify run (concurrency 1, and the claim keyed on the pass), and the skills repo admits one task. The previous task's auto-register, or this task's own once a dry run past its deadline is left running, can register beside the dry run; they share only the venv populate, which `.ready` serializes, and the dry run takes no lock |
| A verify run in flight across slice 1's deploy, past `commit-and-push` | the status it had reached | `presubmit` is a new step, so it runs wherever the run is, and slice 1 always proceeds. **Residual, one deploy:** a run already past `transition-pushed` spends the dry run's sessions for nothing |
| A verify run that memoized a `refused` or `stale_base` verdict under slice 1, across slice 2's deploy | `pushed` or `pr_open` as it was, or `failed` | `transition-presubmit-failed` is conditional on `verifying`: past `transition-pushed` it reads `stale` at `pushed` or `pr_open` and the run carries on; still at `verifying`, it fails the task. **Residual, one deploy:** a run that memoized an earlier failure exit's `transition-failed` (a failed PR open) but not its `emit-task-failed` reads `stale` at `failed` with that other reason, takes the task as left and reclaims, so that failure is never announced; its subscribers keep the branch either way |
| A verify run in flight across slice 3's deploy, its trigger from before it | the status it had reached | its claim is memoized, its trigger's absent `fixPass` reads as 0, and its `presubmit` memo, slice 1's `{ verdict }` keyed to this run at pass 0, reads as a fresh verdict, as slice 3's own would. A refusal whose exit is still ahead takes slice 3's, a hand-back at pass 0. One that memoized slice 2's `transition-presubmit-failed` reads its refusal as a hand-back too, so `transition-pending-fix` runs first: it reads `stale` at `failed` with `presubmit_refused` as the run's own failure, then `transition-presubmit-failed` replays its memo and the run goes on to `emit-task-failed`. A slice-1 memo already past `transition-pushed` meets `transition-pending-fix`, which settles at `pushed` or `pr_open`, and the run carries on to its PR. Neither reaches `teardown-before-fix`, so its `finally` sweeps and releases as on any other exit |
| The migrations | migrated | the enum value commits in its own file before the CHECKs that name it. No row is at `pending_fix`, and every row backfills a count of 0 and a null verdict, which the CHECKs accept |

### With S10

S10's rounds are the outer loop. An exhausted pre-submit, and a refusal the pre-submit could not foresee, spend a round as a register rejection does; `presubmit_stale_base` starts a new attempt in the same round, whose start merges `main` (S9). Which of S10's checks the pre-submit covers is in [skills.md → Coding failures](skills.md#coding-failures).

**Credentials.** The dry run is a draftless register for credentials, on a draft's task too. Once S7 lands it takes its own `skill_register_sessions` row ([skills.md → Egress proxy](skills.md#egress-proxy-proposed) → Draftless register phases), so its lockfile compile, install and schema-import sessions hold the egress credentials a draftless register's hold. It never moves the attempt's `verify_phase`, which the draft's verify and register stages own.

Under S10 the draft reports its own attempts, so the announcer skips a `skill_draft` task.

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
| 1 `[confirmed]` | The dry run and an advisory stage: `checkRegisterDryRun` (`prepareRegister` on a sha, the terminal and pausing split, `readManifestLockfile`'s error kind, the verdict union and its bounds) and `SkillRunner.checkRegister`; the keyed `presubmit_verdict` column; `presubmit-stage.ts` (the scratch-ref fetch, the deadline, the keyed verdict write and its recovery) between the push and `transition-pushed`. It always proceeds, so refusal rates can be measured before anything acts on them | 400–450 |
| 2 `[confirmed]` | A refusal or a stale base fails the task: `transition-presubmit-failed` with its `stale` rules, `presubmit_refused` and `presubmit_stale_base`, the 8 KiB detail; the announcing subscriber, its `coding/task/failure-notice` event and the channel's rendering of it, fitted to 4096 characters | 270–330 |
| 3 `[confirmed]` | The fresh-session fix pass: `pending_fix` and the counter, in two migration files with the CHECKs; the pass-keyed claims; `transition-pending-fix`, `teardown-before-fix`, the `finally` change, the event, per-pass ids and the repeated-refusal check; the execute trigger, `claim-fix-pass`, the create path without `try-resume`, and the git-remote checkout at the verdict's sha; `CodingBackend.fix` and the `fix` prompt; additive usage; the announcer's fix-pass case | 440–540 |

**What each slice stores.**

- **Slice 1** `[confirmed]` stores only `coding_tasks.presubmit_verdict`: nullable JSONB, under `PresubmitVerdictSchema` with its full key from the start (`runId`, and `fixPass`, always 0 there), so later slices never change its shape. Its one generated migration adds the column, with no default and no backfill, and extends `chk_coding_tasks_queued_bare` with `presubmit_verdict IS NULL`, which every existing row meets. It changes no enum and writes no status. The `blocked` verdict joins the union with the `blocked` risk tier, which does not exist yet; adding it is additive, and stored verdicts still parse.
- **Slice 2** adds `presubmit_refused` and `presubmit_stale_base` to `coding_task_failure_reason`, in one migration file, since no CHECK names them.
- **Slice 3** adds two files. The first is `ADD VALUE 'pending_fix'`. The second holds the `presubmit_fix_passes` column, `chk_coding_tasks_fix_passes_bound`, `chk_coding_tasks_fix_owed`, the count in `chk_coding_tasks_queued_bare`, and `pending_fix` in the two gate CHECKs.

That is 1.11k to 1.32k production lines. Tests run two to three times that: replay tests on both orchestrators, PGlite tests of the guards and CHECKs, a migration test, and a test that a tip the dry run passes registers. The skill-authoring e2e dry-runs the commit its task container pushes ([testing.md](testing.md#skill-authoring-integration-confirmed) → What runs and what replays). Slice 3 holds together, since a `pending_fix` with no claimant strands the task; `cogmo coding cancel` is the owner's way out, as for a task stuck at `pending_verify`. Nothing here is new infrastructure.

## Autonomy Gates `[proposed]`

Two gates remain: plan approval (human reviews + approves the plan before execute) and merge (human reviews + merges the PR). The execute phase runs unattended inside the sandbox container — there is no per-tool-call runtime permission gate.

### Plan gate `[confirmed]`

Before any writes. Invoke the backend in plan mode (`claude -p --permission-mode plan` or Codex equivalent). Plan text is captured in `coding_tasks.plan` regardless of trigger source.

Gating depends on `trigger_source`:

- **`user`** — Plan posted to Telegram with inline keyboard: **Approve**, **Revise** (cancels the task and asks the user to describe what should change; the agent's next turn issues a fresh `delegate_coding`), **Cancel**. No edits happen until approved. Approval writes `plan_approved_at` and records `coding/task/plan-approved` owed in the same transaction, which triggers the execute orchestrator. Identity check: `callback.from.id` resolves via `transportStore.resolveUser` to a Cogmo `userId` and must match the conversation owner — another allowlisted user in the same chat gets `identity_rejected`, and a stranger's tap never reaches the handler ([transport/identity.md](transport/identity.md) → Allowlist enforcement).
- **`evolution` / `signal_pipeline`** — No interactive gate exists: there is no conversation to render a keyboard into and nobody to tap it. The plan run therefore clears the gate itself on the same code path as per-profile auto-approve — `parkPlan`'s transaction stamps `plan_approved_at` (`approvePlanIfPending`) and records `coding/task/plan-approved` owed — and the task parks at `awaiting_approval` for the microseconds until `coding-task-execute` claims it. The PR merge gate remains the single human checkpoint. `plan_approved_at` records when the gate cleared, not that a human cleared it; `trigger_source` is what distinguishes the two.

- **`skill_draft`** `[proposed]` — the user already approved the skill's spec card ([skills.md → Spec phase](skills.md#spec-phase)), so the plan run clears the gate as for `evolution`.

This keeps automated self-improvement flows non-blocking while preserving a human veto where it matters — at PR review. An automated task that produces a bad plan wastes its own tokens and parks a PR; it cannot modify the system without the human reviewer.

**Approval does not expire.** Once a plan is approved (`plan_approved_at` set), that approval stands until the task reaches a terminal state. The plan text lives durably in `coding_tasks.plan`; the task's branch is isolated from base-branch drift until merge; container resources are freed by the idle-TTL path independently of approval freshness. If execution is resumed hours or days after approval, the preserved `session_id` rehydrates the same plan into a fresh container. State-based invalidation (code SHA drift) is the industry norm here, not time-based; our task-branch isolation makes even that a non-issue. P3 polish: post a "still want to proceed?" confirmation if execution would start >24h after approval — reminder, not expiry.

**Approval idempotency.** `approvePlanIfPending` is atomic, so a second tap makes no second state change and Telegram still surfaces the "already approved" toast. The event is recorded owed again anyway: an owed row is deleted once sent, so a tap can't tell a genuine double-tap from a first tap whose trigger was refused, and `coding/task/plan-approved` is the only trigger of the execute orchestrator. The duplicate collapses in the lane and at the server on `plan-approved-<taskId>`, and past retention the execute claim is conditional on `awaiting_approval`. `planGateEmission` (`src/agent/coding/plan-gate.ts`) holds that rule for both callers — this one and the plan orchestrator's in-run path — so the recovery contract cannot be changed on one and missed on the other.

**Per-profile auto-approve.** `profiles.coding_autoapprove_mode` (enum `off`/`on`, default `off`) lets a user opt a profile out of the Telegram approve/revise/cancel round trip. Resolved once per plan run via `coding_tasks → conversations → profiles`, and only for `trigger_source = 'user'` — automated triggers clear the gate on their own terms and never consult a profile. Null (task without a conversation) is treated as `off`. When `on` and `trigger_source = 'user'`, the plan run's `parkPlan` clears the gate itself in the plan hand-off's transaction — the same two effects, under the same emission rule, as the Telegram callback above, with `plan-approved` recorded owed. The plan still streams to Telegram for visibility; only the gating round trip is skipped. Toggle via `/profile autoapprove <name> [on|off]`. Race-safe because the hand-off and the stamp share one transaction, conditional on `planning` and the run's token — a Cancel that lands first leaves the hand-off `stale`, and the cancellation stands. An existing stamp is reused and `plan-approved` recorded again, under the rule *Approval idempotency* states above.

### Sandbox isolation `[confirmed]`

During execute phase. **The sandbox container is the security boundary.** There is no runtime per-tool-call permission gate; the CLI runs to completion against its prompt without bidirectional control-channel back-pressure. Two reasons this is the right call:

1. **The CLI doesn't expose the gate we'd need without explicit opt-in.** Anthropic's stream-json control protocol routes per-tool decisions through stdin/stdout only when `--permission-prompt-tool stdio` is passed (verified by reading the `@anthropic-ai/claude-agent-sdk` source: the SDK adds that flag only when a `canUseTool` callback is supplied, and OAuth-token auth is ToS-blocked from using the Agent SDK at all). Cogmo's CLI invocation doesn't pass it, so the CLI resolves every tool decision locally; a wrapper that reads `control_request` frames and writes `control_response` is reading frames that never arrive.
2. **The blast radius is bounded by sandbox + credential hygiene.** On Local-Docker the namespaces of the supported rootless daemon isolate the filesystem, and on Daytona its sandbox does; the Docker API proxy rebuilds every container and exec create from an allowlist, so no child is privileged, joins a host namespace or mounts a host path, forwards container and exec requests only for the task's own containers, and lets image creates only pull; the network and volume routes and pulls' registry hosts keep the gaps listed under [sandbox.md → Proxy Design → Enforced today](sandbox.md#enforced-today-confirmed) until slice 5. On Local-Docker the task container runs with no capabilities and under `no-new-privileges` ([sandbox.md → Hardening](sandbox.md#hardening-proposed)). The session holds the Claude OAuth token, and on Daytona also the configured `github_identity:<name>` PAT, whose GitHub permissions cap what `git push` / `gh` can do, and the SSH signing key. It has network access, so a hijacked session can use what it holds until the task ends. The verify container, which runs the repo's suite, holds all three on both backends. On a rootless Local-Docker daemon an escape from the container reaches the daemon's user ([sandbox.md → Runtime](sandbox.md#runtime-confirmed)). The remaining surface has two parts:
   - those gaps: a task can inspect any network or volume (a network inspect lists the names and addresses of the containers attached), delete another task's network once nothing is attached, create networks and volumes under no policy or cap, and pull or look up `/distribution` metadata from any registry host;
   - "Claude burns cycles on a long-running command", bounded by the per-task wall-clock and idle timeouts on `claude -p`.

**CLI invocation contract:**

| Flag | Plan | Execute | Why |
|-|-|-|-|
| `-p` | ✅ | ✅ | Headless mode. |
| `--output-format stream-json` | ✅ | ✅ | Required for stream-json output. |
| `--input-format stream-json` | ✅ | ✅ | Lets us frame the prompt as a `{type:"user"}` JSON line. |
| `--include-partial-messages` | ✅ | ✅ | Streams `text_delta`s so the user sees progress. |
| `--verbose` | ✅ | ✅ | Required by `--output-format stream-json`. |
| `--permission-mode plan` | ✅ | ❌ | Plan mode is read-only by CLI contract. |
| `--permission-mode bypassPermissions` | ❌ | ✅ | Default mode prompts on every tool call; with no stdio `--permission-prompt-tool` the CLI denies its own prompts and gives up after a few turns. Sandbox isolation is the boundary, not a per-tool gate. |
| `--resume <sessionId>` | ❌ | ✅ | Execute resumes the plan-phase session. |
| `--permission-prompt-tool stdio` | ❌ | ❌ | Would open the bidirectional control channel. We don't want it — sandbox is the boundary. |
| `--bare` | ❌ | ❌ | Skips CLAUDE.md / hooks / MCP / skills / plugins auto-discovery. Skipped because we *do* want the repo's CLAUDE.md to influence Claude (if the repo ships one). Reconsider per-repo if the auto-discovery cost matters. |
| `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` (exec env) | ✅ | ✅ | A `-p` run otherwise stays open, silent on stdout, while a background command is still running ([headless docs](https://code.claude.com/docs/en/headless#background-tasks-at-exit)), so a leftover dev server trips the 5-min idle cap and fails a finished task. Off, every command finishes or stops within the turn. |
| `CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1` (exec env) | ✅ | ✅ | Undocumented; found in the CLI binary. The CLI otherwise fetches remote feature flags at start and caches them in the home volume, and they decide part of its tool list: with them it offers `PushNotification`, without them it doesn't. A session would then see tools that depend on whether this or an earlier session in the task reached the internet, and a cassette recorded with one list misses on the other. Off, the list is the CLI version's defaults, the same in every session. It also turns off any other remotely gated CLI behaviour; the probe that chose it measured only the tool list. |

**Shutdown contract.** Stream-json input mode uses **stdin EOF as the CLI's graceful-shutdown signal**. Both runners write one user frame and close stdin immediately; the CLI emits `result` and exits, because no background work is left to wait for (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` above). The contract is pinned by `src/agent/coding/claude-cli.integration.test.ts` against `cogmo-devbase:test` over `LocalDockerSandboxClient` (dockerode-hijacked stream): the test writes one user frame, closes stdin, and asserts both plan + execute flows emit `complete` within 4 min — well under the CLI's 5-min idle backstop. On `LocalDockerSandboxClient`, `stdin.end()` flows through dockerode's hijacked stream as a real pipe close. On `DaytonaSandboxClient`, `attachStdin: true` execs route to the PTY backend (`exec-pty.ts`); the prompt is uploaded to a tmpfile and the PTY shell runs `exec bash --norc --noprofile -c 'cat /tmp/... | exec <argv> 2> /tmp/stderr'`. The outer bash swap (`--norc --noprofile`) replaces Daytona's default interactive shell with a non-interactive one so neither readline echo nor `PROMPT_COMMAND` OSC sequences leak onto stdout. The inner `cat | exec` pipes the prompt so the CLI sees a pipe FD on stdin (claude 2.1.138 silently exits 0 when stream-json input arrives via a regular file FD — discovered while building the chat -> skill integration test). (Daytona's session-command HTTP path has no remote-EOF channel — `runAsync: true` commands pin the FIFO open with a long-running sleep by design — so any caller that needs stdin EOF must take the PTY path. See `design/sandbox.md` → Streaming exec.) The behaviour was originally cross-checked against `@anthropic-ai/claude-agent-sdk` (the official Node SDK published by Anthropic): the `query()` API's single-turn path closes stdin after writing the input message, then awaits the CLI's `result` event before exit. Re-verify against the SDK at any CLI version bump.

**External reach.** What can actually escape the sandbox today:
- **`git push` / `gh` writes** — bounded by the PAT's GitHub scope. Mitigation: provision the bot account with write access only to repos in `coding_repos`.
- **Outbound HTTP** — the container has network egress. Cost surface (API spend), not safety surface.
- **`docker run` via the proxy** — child containers inherit the proxy policy (no privileged, no host-net, no host-path; `no-new-privileges`, and capabilities from a fixed allowlist); same cap as the parent.

No deny list, no auto-approve, no decision log, no Telegram inline keyboard, no `coding_tool_decisions` table. The user sees `tool_call` / `tool_result` events render in the task's progress stream — observability without runtime pause-points.

### Merge gate `[confirmed]`

The final artifact is a **ready-for-review PR**. Cogmo never pushes to `main` and never merges — the merge is the human-approval gate. The skills repo is the exception: its PR is a record, and register advances `main` once the draft's reviewers pass ([skills.md → Authoring pipeline](skills.md#authoring-pipeline-proposed)). The PR opens ready rather than as a draft: creation is already gated on the verify step passing, the sole reviewer is the user, and the draft state would only add a manual "ready for review" click (and suppress review-request notifications and some CI configurations) without guarding anything the merge gate doesn't. The user reviews the diff in GitHub Mobile (or desktop) using their normal review flow — branch protection, required checks, and reviewers apply.

## Git Identity `[confirmed]`

**P1 (slice 4):** Fine-grained PAT + Ed25519 SSH signing keypair on a dedicated `cogmo-bot` GitHub account. The PAT and signing key for one bot account are inseparable — they're stored as a single JSON-encoded bundle (`{ pat, sshPrivateKey, sshPublicKey }`, validated by `GitHubIdentitySchema`) in Cogmo's `secrets` table under the name `github_identity:<name>`. The setup wizard provisions `github_identity:default`; multiple identities can coexist and each repo selects one via `coding_repos.identity_name`.

**Setup wizard (slice 4.0b):** prompts for the PAT, validates against `GET https://api.github.com/user`, generates an Ed25519 keypair via `micro-key-producer/ssh.js` (returns OpenSSH-armored `privateKey` + `publicKey` strings + SHA-256 fingerprint), and prints the public key with a `https://github.com/settings/ssh/new` link instructing the operator to install it as a **signing key**. The private key never leaves the encrypted DB. Non-interactive setup accepts `COGMO_GITHUB_PAT` (with `_FILE` variant); pre-supplied private keys are not yet importable (slice 4 always generates a fresh keypair and prints the public key for installation).

**Per-task delivery (slice 4.0d):** the PAT is materialised into a per-task `GIT_ASKPASS` helper file under `${SANDBOX_ASKPASS_DIR}/<task-id>/` (default `/var/lib/cogmo/askpass/`); the SSH private key is dropped alongside and referenced per-invocation via `git -c gpg.format=ssh -c user.signingkey=<path> commit -S` (no global config — the per-`-c` form keeps the signing scope to the single commit and avoids polluting the in-container repo's `.git/config`). Both files are wiped on teardown.

**SSH commit signing:** OpenSSH key + the per-invocation `-c gpg.format=ssh -c user.signingkey=<path>` flags above. Commits show "Verified" on GitHub once the public key is registered as a *signing key* on the bot account. No GPG faff.

**P2+:** Migrate to GitHub App with installation tokens. Short-lived tokens per task, cleaner audit trail, standard practice (Dependabot, Renovate, Copilot cloud agent all use this). Deferred because App setup is fiddly for a one-user tool and P1's PAT model is functionally equivalent for audit trail + signing.

### Credential delivery: disk vs vault socket

Two viable patterns, each with real costs:

**A. Disk-based credential helper (P1 proposal)** — generate a per-task PAT-backed `~/.git-credentials` and `~/.netrc` inside the container at start, wipe at teardown. `GIT_ASKPASS=<script>` for the git path, same file covers `gh`, `npm`, `pip`, `curl`.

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

**Slice 4.0d wiring (concrete shape).** The verify orchestrator provisions a per-task askpass directory before its `sandbox.create`; teardown's push container gets one with the PAT alone:

```
${SANDBOX_ASKPASS_DIR}/<rootTaskId>/       (parent dir is 0700)
  helper           0755  — `#!/bin/sh; exec /bin/cat /tmp/cogmo-askpass/pat`
  pat              0644  — bot account's fine-grained PAT
  signing-key      0600  — OpenSSH-armored Ed25519 private key (ssh-keygen -Y sign refuses anything broader)
  signing-key.pub  0644  — corresponding `ssh-ed25519 ...` line
```

Helper script + PAT + public key are world-readable so the container's non-root CLI user can read them through the bind mount under runtimes that map container-uid to a host subordinate-uid (plain runc with userns, idmapped mounts without shift). Confidentiality stays with the parent dir's `0700`. The signing key is `0600` by necessity — `ssh-keygen -Y sign` refuses to load a key with broader permissions and aborts.

The directory is bind-mounted **read-only** at `/tmp/cogmo-askpass/` inside the container. `provisionAskpass` returns env vars to thread into `exec` — `GIT_ASKPASS=/tmp/cogmo-askpass/helper` and `GIT_TERMINAL_PROMPT=0`; commit signing happens via `git -c gpg.format=ssh -c user.signingkey=/tmp/cogmo-askpass/signing-key` (env vars don't drive the signing path). The sandbox client's `deleteByTaskId` calls `cleanupAskpass` in its `try/finally`, idempotent under retries and a no-op when the directory was never provisioned. See `src/sandbox/askpass.ts`.

## Repo Registry `[confirmed]`

Repos are first-class. A repo must be registered (via CLI or control command) before Cogmo will work on it:

```bash
cogmo repo add <name> --path /path/to/clone --remote git@github.com:user/repo.git
cogmo repo list
cogmo repo remove <name>
```

**Telegram surface (slice 4.0c):** `/repo add` with no positional args opens a guided three-step dialog (name → remoteUrl → confirm). On confirm Cogmo clones the remote into `${COGMO_REPOS_DIR}/${name}` itself, threading the default GitHub identity's PAT through a one-shot `GIT_ASKPASS` helper (host-side, wiped on completion — see `src/secrets/git-askpass.ts`). The positional `/repo add <name> <path> <url>` form stays for scripting and for already-cloned repos (no PAT, no clone, just register).

Each repo can override:

- **Devcontainer**: `.devcontainer/devcontainer.json` in the repo takes precedence; if absent, falls back to `cogmo/devbase` (opinionated image with node, python, common CLIs, claude, codex).
- **Allowed backends**: some repos might restrict to Claude only, or opt out of Codex.
- **Test command**: verify step needs to know how to run tests for this repo.

## Memory Layers `[proposed]`

Four layers, clean separation:

| Layer | Scope | Storage |
|-|-|-|
| **In-session** | A single CLI invocation's rolling context | Claude/Codex's own session file, resumed via `session_id` |
| **Task** | The lifetime of one `coding_tasks` row — plan, approvals, tool decisions, resource usage | Cogmo DB |
| **Task-runner (user-global)** | Cogmo's task-runner guidance, coding-profile steering rules | `~/.claude/CLAUDE.md` in the per-task home volume, rendered from template at task start |
| **Repo-knowledge** | Cross-task facts about a repo — "tests always require PG running", "this module is getting rewritten" | The target repo's own `/workspace/CLAUDE.md`, authored by humans or proposed by Cogmo as a `CLAUDE.md`-edit coding task |

**Why repo-knowledge lives in the repo, not in Hindsight.** The natural sink for a fact like "this repo needs PG running for tests" is the place humans and Claude Code both already look — the repo's `CLAUDE.md`. Putting it in a Cogmo-private vector store creates a shadow copy of information the repo should own, splits the canonical source from the one humans read, and adds a Hindsight dependency for coding that its vector-recall shape doesn't particularly fit. Hindsight stays scoped to conversational memory.

**Observer for coding tasks** ([memory.md](memory.md)) runs post-task but its sink is a proposed `CLAUDE.md` edit, filed as a small follow-up coding task (`trigger_source = 'evolution'`, goal like "update `CLAUDE.md` with lesson from task `<id>`: `<fact>`"). The usual PR gate applies. The skills repo is excluded: its `CLAUDE.md` is Cogmo-owned and generated ([skills.md → Verify stage](skills.md#verify-stage)), and every coding task on it belongs to a draft. Humans review and merge, and the knowledge then loads natively on every future task via Claude Code's project-tier memory. No separate store, no dual-writes, no recall-filtering.

This reuses the whole coding-delegation pipeline (sandbox, plan gate for user triggers, PR) for its own metacognition, which keeps one pattern rather than two.

## Base Image `[proposed]`

**`cogmo/devbase`** — the default task container image when a repo has no `.devcontainer/`. Contents:

- Node 26 LTS + pnpm
- Python 3.12 + uv
- Go, Rust toolchains (via version managers, not pre-installed)
- Common CLIs: git, gh, ripgrep, fd, jq, yq, curl, docker client
- Claude Code CLI and Codex CLI preinstalled
- `/etc/claude-code/CLAUDE.md` — managed-policy memory file containing Cogmo's non-negotiable invariants (see [Prompt Construction → Injected context](#injected-context)). Baked into the image so the repo cannot override or remove it.
- Non-root user `vscode`, uid 1000 (the rootless daemon's user namespace maps it)

On Local-Docker a task on the default `cogmo-devbase` image, which runs as a non-root user, can't install system packages: its container runs under `no-new-privileges`, which blocks `sudo`'s privilege elevation ([sandbox.md → Hardening](sandbox.md#hardening-proposed)). Until devcontainer parsing lands (progress.md), nothing sets a repo's image and every task runs `COGMO_DEVBASE_IMAGE`, so a deployment whose repos need more packages sets it to an image that has them.

Images are pinned versions in Cogmo's deployment; updates happen via image rebuilds, not in-container installs. Managed-policy memory updates = image rebuild, same cadence as toolchain updates. The toolchain pins (`claude`, npm, pnpm, uv) live in `docker-bake.hcl` alone: the Dockerfile declares its ARGs without defaults, and `docker-bake.integration.test.ts` holds the two to each other as `docker buildx bake --print` resolves them.

**Session-file layout is an upstream contract we depend on.** Claude Code writes sessions to `~/.claude/projects/<project-hash>/sessions/<session-id>.jsonl` (project-hash derived from the git repo root, not cwd). Resume correctness hinges on this layout. Mitigation:

- `cogmo/devbase` pins both `claude` and `codex` to exact versions; upgrades are explicit image rebuilds, never floating `:latest`.
- A smoke test in the integration tier runs a plan-only task and asserts that the expected session file exists at the expected path before declaring the image green. A silent upstream layout change fails the test rather than the first production resume.

Cache volumes mounted into the container according to the scoping rules in [sandbox.md → Cache volume scoping](sandbox.md#cache-volume-scoping): global shared volumes for integrity-checked download caches (`~/.npm`, `~/.cargo/registry`, `~/go/pkg/mod`); per-repo volumes for caches without ecosystem integrity (`~/.cache/pip`, `~/.cache/go-build`, Rust `target/`). Installed trees (`node_modules`, `.venv`) live in the worktree and are never cached cross-task.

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

The orchestrators publish progress into `CodingStreamingRegistry` (`src/agent/coding/streaming-registry.ts`), an in-process fan-out: text deltas arrive at chat cadence, too often for the event bus, and the orchestrators and the Telegram adapter share one process. The plan orchestrator writes through `planStream(taskId)` and the execute orchestrator through `executeStream(taskId)` (`progress-stream.ts`), each taking its handle right after its claim, so every failure the run handles itself reaches the message. On `coding/task/start`, the Telegram adapter subscribes one renderer per task whose conversation has a session on it (`progress-subscriber.ts`). The message ends at execute: verify publishes nothing, and its outcome isn't rendered.

The registry holds a task only while something is subscribed to it, and the task's status in the database is the backstop that releases it:

| What arrives | What the registry does |
|-|-|
| A publish to a task with no subscriber | Drops it. Publishing holds nothing, so a replayed or retried step body changes nothing. |
| `failed` | Releases the task, then delivers the event to the subscribers it had. |
| `execute_complete`, success | Releases the task, then delivers the event to the subscribers it had. |
| `execute_complete`, failure | Delivers it. The `failed` the orchestrator publishes right after carries the reason and ends the stream. |
| No event: Revise or Cancel at the plan gate, reconcile | The sweep releases a task the database reports terminal or gone (`findEndedCodingTasks`, which reads only id and status) at two consecutive sweeps. A sweep that finds it live starts the count again. The second sweep is the grace the orchestrator's final event gets after its status write. |

`CodingStreamingRegistry.create` starts the sweep on an unref'd ten-minute interval, and `close()` stops it at shutdown. It runs in the process that holds the streams, which an Inngest cron can't guarantee once two processes overlap in a rolling deploy. One sweep runs at a time, a sweep holding nothing skips the database, and a failed lookup is logged and retried by the next sweep. A status written terminal by anyone but the publisher while the stream is live (a future `/cancel` during planning, say) drops the events published after the sweep's grace.

A task awaiting approval keeps its stream, so the execute phase edits the message the plan went to. Admission caps non-terminal tasks per repo, which bounds what the registry holds. Events aren't replayed: a subscriber sees what is published after it subscribes. A listener that throws or rejects is logged, and its siblings still get the event. The registry never awaits a listener, so one that hangs holds neither the orchestrator nor the task. A process restart loses every subscriber: the task runs on, and its message stops updating.

## Failure Modes `[proposed]`

| Failure | Handling |
|-|-|
| Plan LLM output unparseable | Retry once with clarification; if still failing, post raw output to Telegram and fail task |
| Subscription rate-limited | Detect from CLI error; mark task `failed` with informative reason; the failure counts toward the source's backoff window (see *Admission & Rate Limiting → Failure backoff*). User can retry manually once the subscription window resets. |
| Tool approval denied | Feed the denial back into the session so the CLI can try a different approach; if it keeps trying denied tools, fail task |
| Tests fail in post-hoc verify | Mark task `failed` with the verify output. No Cogmo-side retry — the CLI's own agent loop had its iteration budget during execute (see *Prompt Construction → Self-verify clause*). User sees the failing output and decides whether to resume, file a fix as a new task, or merge as-is. |
| Register would refuse a skills-repo tip `[confirmed]` | The pre-submit's dry run finds it before the PR opens and hands the findings to a fresh execute session, at most twice; then the task fails `presubmit_refused` ([Skills-repo pre-submit](#skills-repo-pre-submit-proposed)) |
| Git push rejected (non-ff, protected) | Report error, do not force — user decides how to reconcile |
| Task container crash | Mark task `failed`; sandbox reaper cleans up orphans; `session_id` preserved so the user can explicitly resume |
| Cogmo restart mid-task | Sandbox crash recovery reconciles containers on boot. Non-terminal tasks are *not* auto-resumed — they stay in their last status with `session_id` intact, and the next user turn on that task triggers the resume path from [Container Lifecycle](#container-lifecycle-confirmed-single-task-planexecute-reaper--sibling--proxy-still-proposed). Avoids silent side-effects after a potentially long outage. |
| Inngest worker stops responding mid-step | The `coding-task-reconcile` subscriber (see [Worker-death reconciliation](#worker-death-reconciliation-confirmed) below) listens on the system event `inngest/function.failed`, flips any non-terminal `coding_tasks` row whose `function_id` matches a coding orchestrator to `failed`, and emits `coding/task/failed` so the existing subscribers (the failure notice) fire. |

### Worker-death reconciliation `[confirmed]`

On Temporal, the lane's report replaces this ([The lane's report](#the-lanes-report)).

The in-worker `try/catch` inside `runCodingTask` / `runCodingExecute` writes `status='failed'` and emits `coding/task/failed` on every failure path it observes — but Inngest's `connect_worker_stopped_responding` terminal outcome (worker crash, OOM, SIGKILL, or an exec stream that stalls, [sandbox.md → Wall-clock and idle timeouts](sandbox.md#wall-clock-and-idle-timeouts-confirmed)) abandons the run *before* the catch can execute. The cogmo row is left in `planning` / `executing` indefinitely. This was the observed wedge that motivated the timeout pair above; the worker-death class is broader than the WS hang alone.

A per-function `onFailure` handler is **not** the right hook for this. Inngest's documented contract says `onFailure` fires "after maximum retries" ([handling-failures](https://www.inngest.com/docs/reference/functions/handling-failures)), and the open issue [inngest/inngest#3549](https://github.com/inngest/inngest/issues/3549) reports the symptom — runs stuck after a connect-mode worker disconnect, no clean terminal transition. The reliable hook is the system event [`inngest/function.failed`](https://www.inngest.com/docs/reference/system-events/inngest-function-failed), which fires environment-wide on every terminal-failed run regardless of how the worker exited.

A dedicated Inngest function `coding-task-reconcile` subscribes to that event with a filter pinning it to the coding orchestrator still on Inngest (`coding-task-verify`); `coding-task-start` and the execute functions run on Temporal, where the lane's report covers them. The function body uses **two separate durable steps**, not one:

1. `step.run("reconcile", …)` — pull `function_id` + `event.data.event.data.taskId`, conditional UPDATE: flip non-terminal → `failed` with `failure_reason = 'run_terminated'` `[confirmed]` and `failure_detail = "inngest run terminated abnormally (run_id <id>, function_id <fn>): <error.message>"`, masked with `redactSecretsInText`. Returns a discriminated result; the `reconciled` variant carries the `failure` so the next step has the payload.
2. `step.run("emit-failed", …)` — a publisher send of `{ …codingTaskFailed.create({…}), id: \`reconcile-${run_id}\` }`, so it reaches the Temporal consumers as well as Inngest, with an explicit idempotency `id` so a retry of this step after a transient send blip is deduplicated.

The split is load-bearing. Putting the emit inside the cached `step.run` is a durability bug: a transient `inngest.send` failure inside the body throws the step, Inngest retries, but the DB UPDATE committed on the first attempt — so the retry's conditional UPDATE returns `already_terminal` and the function returns `skipped`. The event never gets emitted, so no subscriber hears of the failure. Discovered in PR #267 review; pinned by the wrapper-level tests in `reconcile-on-failure.test.ts`.

Branch logic:
- `reconciled` (we wrote the row to `failed`) → run step 2.
- `already_terminal` (in-worker catch already wrote `failed` and emitted) → no step 2; a double-emit would reach every subscriber twice.
- `not_found` / `missing_task_id` / `not_coding_orchestrator` → no step 2.

`retries: 3` on the reconcile function — DB blips during reconcile shouldn't lose a recovery — and the two-step split keeps retries safe: step 1's conditional UPDATE is idempotent on the DB side; step 2's `id` is idempotent on the bus side. Concurrency keyed on `event.data.run_id` prevents a duplicate event from doing duplicate work.

A task waiting on a human tap is not at risk once its plan run completes: no run is held open there, and the Approve tap's `coding/task/plan-approved` starts `coding-task-execute` as a new run. A plan run that dies before its hand-off is reconciled by [the lane's report](#the-lanes-report). The gate has no timeout: the human wait lasts until Approve, Revise or Cancel. Approve stamps `plan_approved_at` and records the hand-off owed in the same transaction, which the relay sends; the execute run's claim moves the task out of `awaiting_approval`, so a refused trigger leaves it there until a later tap re-records it (`planGateEmission`), an operator retries it, or the task is cancelled. Execute waits on no prompt either: under `bypassPermissions` the CLI resolves every tool call in the sandbox ([Sandbox isolation](#sandbox-isolation-confirmed)).

**Multi-consumer idempotency contract for `coding/task/failed`.** Both paths above can emit the same logical "task failed" signal under different idempotency `id`s — the in-worker catch emits `task-failed-${taskId}`, the reconcile emits `reconcile-${run_id}`. The bus does NOT dedup across different ids, so a DB-blip path lands two events on the bus for the same task. Its consumer, `coding-announce-task-failure` on Temporal ([`src/agent/coding/leaf-functions.ts`](../apps/server/src/agent/coding/leaf-functions.ts)), runs once per task (run id `coding-announce-task-failure:<taskId>`), so the double-emit is harmless. **Any future consumer of `coding/task/failed` must key its run on `taskId` the same way** — single-event-id dedup is not safe to assume. Every emit goes through the publisher inside a step, so it reaches the dispatcher as well as Inngest.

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
