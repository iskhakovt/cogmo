import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  integer,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { jsonbZod, pk, ts } from "../../../db/helpers.js";
import { containers } from "../../../sandbox/store/schema.js";
import { conversations } from "../../store/schema.js";
import {
  CODING_TASK_FAILURE_REASONS,
  DevcontainerSpecSchema,
  LEFTOVER_FAILURES,
  LEFTOVER_KEPT_REASONS,
  PresubmitVerdictSchema,
  PrMetadataSchema,
  PublishedCommitSchema,
  ResourceUsageSchema,
  TaskSeedSchema,
  VerifyFindingsSchema,
  WorktreeAssignmentSchema,
} from "../types.js";

// --- Enums ---

export const codingBackend = pgEnum("coding_backend", ["claude", "codex"]);

export const codingTriggerSource = pgEnum("coding_trigger_source", [
  "user",
  "evolution",
  "signal_pipeline",
  "skill_draft",
]);

export const codingTaskStatus = pgEnum("coding_task_status", [
  "queued",
  "planning",
  "awaiting_approval",
  "executing",
  "pending_verify",
  "verifying",
  "pending_fix",
  "pushed",
  "pr_open",
  "failed",
  "cancelled",
]);

/** See `CODING_TASK_FAILURE_REASONS` in `../types.ts`. */
export const codingTaskFailureReason = pgEnum(
  "coding_task_failure_reason",
  CODING_TASK_FAILURE_REASONS,
);

export const codingLeftoverStatus = pgEnum("coding_leftover_status", [
  "waiting",
  "removed",
  "gone",
  "kept",
]);

/** See `LEFTOVER_FAILURES` in `../types.ts`. */
export const codingLeftoverFailure = pgEnum("coding_leftover_failure", LEFTOVER_FAILURES);

/** See `LEFTOVER_KEPT_REASONS` in `../types.ts`. */
export const codingLeftoverKeptReason = pgEnum(
  "coding_leftover_kept_reason",
  LEFTOVER_KEPT_REASONS,
);

// --- Tables ---

/**
 * Admin-registered repositories Cogmo can act on. `verify_command` is
 * `bash -lc`-evaluated inside the task container (login shell PATH covers
 * version-manager shims). `task_token_budget` is a target the prompts name,
 * and nothing reads `task_wall_time_seconds`: what bounds a task is the cap
 * on each session (design/coding-delegation.md → Self-verify clause).
 * `max_concurrent_tasks` is the per-repo cap (default 1, raised in P3 once
 * the install-lock ships).
 */
export const codingRepos = pgTable("coding_repos", {
  id: pk(),
  name: text("name").notNull().unique(),
  localPath: text("local_path").notNull(),
  defaultBranch: text("default_branch").notNull(),
  remoteUrl: text("remote_url").notNull(),
  devcontainer: jsonbZod("devcontainer", DevcontainerSpecSchema), // null = use cogmo/devbase
  allowedBackends: codingBackend("allowed_backends").array().notNull(),
  verifyCommand: text("verify_command").notNull(),
  // False: its author sessions get no tool that runs a command
  // (design/coding-delegation.md → A repo whose author runs no code).
  authorRunsCode: boolean("author_runs_code").notNull(),
  // Runs on the worktree ahead of the suite, which then has no network and no
  // Docker socket. Null: the suite keeps both and installs for itself.
  verifyInstallCommand: text("verify_install_command"),
  taskTokenBudget: integer("task_token_budget").notNull(),
  taskWallTimeSeconds: integer("task_wall_time_seconds").notNull(),
  maxConcurrentTasks: integer("max_concurrent_tasks").notNull(),
  // Selects which GitHub identity (PAT + SSH signing key bundle, stored under
  // `github_identity:<name>` in the secrets table) the orchestrator uses for
  // this repo's verify → push → PR pipeline. Default `'default'` covers
  // single-account setups (one bot account for all repos); per-repo overrides
  // are useful when one project's PRs should be authored under a different
  // bot account (e.g. an org with separate per-team review trails).
  identityName: text("identity_name").notNull().default("default"),
  // Wall-clock cap for the post-hoc verify step, apart from the CLI session's
  // own cap, so a runaway test suite is killed without shortening a session.
  // 600s default covers `pnpm test` for most repos; monorepos override.
  verifyTimeoutSeconds: integer("verify_timeout_seconds").notNull().default(600),
  createdAt: ts(),
});

/**
 * One coding task = one git worktree + one branch + one CLI session +
 * (eventually) one PR. Slice 1 fields drive plan-only flows; later
 * slices fill in `pr_url`, `pending_verify`/`verifying`/`pushed`/`pr_open`
 * statuses, etc.
 */
export const codingTasks = pgTable(
  "coding_tasks",
  {
    id: pk(),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => codingRepos.id),
    // Conversation that triggered this task — null for non-conversation triggers
    // (evolution, signal_pipeline, skill_draft). Drives `/repo list` scoping and Telegram
    // delivery. Nullable FK: `conversations` lives in the same agent-store
    // module, and a non-null value always points at a real conversation in
    // production, so the constraint holds without coupling lifecycles. ON DELETE
    // is the default no-action by design — `messages.conversation_id` is
    // likewise no-action and conversations are not pruned; a future prune would
    // pick an onDelete policy across all referencing tables together, not here.
    conversationId: uuid("conversation_id").references(() => conversations.id),
    goal: text("goal").notNull(),
    triggerSource: codingTriggerSource("trigger_source").notNull(),
    triggerRef: text("trigger_ref"), // pointer into the originating subsystem (evolution proposal id, skill draft id)
    backend: codingBackend("backend").notNull(),
    // Worktree assignment — branch + host path derived from the task id by the
    // `allocateTaskWorktree` activity. Stored as one JSONB blob with a Zod-validated
    // shape so the two fields are atomic by construction (no "half-allocated"
    // state). Null until it runs — same lifecycle pattern as
    // session_id, container_id, plan, etc. on this table.
    worktreeAssignment: jsonbZod("worktree_assignment", WorktreeAssignmentSchema),
    sessionId: text("session_id"), // CLI session id captured on first event
    containerId: uuid("container_id").references(() => containers.id), // set after sandbox.createTaskContainer
    plan: text("plan"),
    // When the plan gate cleared — a human tapping Approve, the profile's
    // `coding_autoapprove_mode='on'`, or an automated trigger that has no
    // interactive gate. It records the clearing, not who did it;
    // `trigger_source` is what distinguishes those. Null until then.
    planApprovedAt: timestamp("plan_approved_at", { withTimezone: true }),
    // Slice 4.0g: PrMetadataSchema = { url, number, branchSha, openedAt };
    // null until the PR step populates it. Replaces the prior
    // `pr_url TEXT` column (no in-flight data — slice 4 is the first to
    // populate PR state).
    prMetadata: jsonbZod("pr_metadata", PrMetadataSchema),
    status: codingTaskStatus("status").notNull(),
    // Why the task ended; set with `failed` and `cancelled`, null otherwise
    // (`chk_coding_tasks_reason_with_end`).
    failureReason: codingTaskFailureReason("failure_reason"),
    // The masked text the writer of `failure_reason` had: a CLI exit code,
    // the suite's output, a thrown error's message. Null when the reason
    // says everything (a Cancel), and whenever the reason is null.
    failureDetail: text("failure_detail"),
    // When the usage limit behind `usage_limited` resets. Null when the CLI
    // gave no credible time, and for every other reason
    // (`chk_coding_tasks_usage_reset`).
    usageResetsAt: timestamp("usage_resets_at", { withTimezone: true }),
    resourceUsage: jsonbZod("resource_usage", ResourceUsageSchema), // null = no stats poll yet
    // Caller-supplied deterministic-per-submission token, so an activity
    // that crashes after this row commits but before its result is recorded
    // recovers the original task instead of minting a second.
    // Null for callers with no retry semantics (CLI, tests) — Postgres's
    // NULL-not-equal unique semantics let those coexist. Same shape as
    // `skill_runs.idempotency_key`.
    idempotencyKey: text("idempotency_key"),
    // The run that most recently claimed this task through a status
    // transition: a Temporal run's token `<workflowId>@<runId>`, or, on a row claimed
    // before the major, an Inngest run id. Every write a Temporal run makes to the row carries it,
    // so a write from a run that no longer owns the task matches nothing, and
    // a claim whose result was lost reads its own committed write as owned
    // (design/coding-delegation.md → Ownership).
    claimedByRunId: text("claimed_by_run_id"),
    // The latest skills-repo pre-submit verdict, keyed by the verify run and
    // fix pass that wrote it; null until the task's first, and on every other
    // repo's task (design/coding-delegation.md → Skills-repo pre-submit).
    presubmitVerdict: jsonbZod("presubmit_verdict", PresubmitVerdictSchema),
    // Fix passes granted after failed suites and refusals, moved only by
    // `transitionTaskPendingFix`. The default starts every task's count and
    // backfills the rows before it.
    presubmitFixPasses: smallint("presubmit_fix_passes").notNull().default(0),
    // The suite's masked output, at most 8 KiB, written by `runVerify` under
    // the run's claim for the PR body; the hand-back to a fix pass clears it. Null
    // past verify when the repo has no check command.
    verifyOutput: text("verify_output"),
    // The commit the task's last verify pushed, written by `publishTree` under
    // the run's claim; null until the first push.
    publishedCommit: jsonbZod("published_commit", PublishedCommitSchema),
    // Why the latest failed suite handed the task back, keyed by its run and
    // pass; null until the first. The fix session reads it, and the next
    // failed suite overwrites it.
    verifyFindings: jsonbZod("verify_findings", VerifyFindingsSchema),
    // What a skill draft's attempt continues and answers; null when nothing.
    seed: jsonbZod("seed", TaskSeedSchema),
    // When the verify run repeats an install command that could not reach what
    // it downloads, written by `stageTree` under the run's claim. It means a
    // wait only at `verifying` and while the time is ahead, so nothing clears it.
    installRetryAt: timestamp("install_retry_at", { withTimezone: true }),
    createdAt: ts(),
  },
  (t) => [
    unique("uniq_coding_tasks_idempotency_key").on(t.idempotencyKey),
    // Per-state data, tied to the status that writes it. The table is in
    // design/coding-delegation.md → Task lifecycle → Per-state data.
    check(
      "chk_coding_tasks_reason_with_end",
      sql`(${t.failureReason} IS NOT NULL) = (${t.status} IN ('failed', 'cancelled'))`,
    ),
    check(
      "chk_coding_tasks_detail_with_reason",
      sql`${t.failureDetail} IS NULL OR ${t.failureReason} IS NOT NULL`,
    ),
    // A skill draft's task names its draft and its key, posts to no
    // conversation, and takes no branch but `draft/<id>`, so a release that
    // would name it otherwise fails the write. It lists the other sources
    // rather than naming `skill_draft`, whose ADD VALUE shares its migration.
    check(
      "chk_coding_tasks_draft_shape",
      sql`${t.triggerSource} IN ('user', 'evolution', 'signal_pipeline') OR (${t.triggerRef} IS NOT NULL AND ${t.idempotencyKey} IS NOT NULL AND ${t.conversationId} IS NULL AND (${t.worktreeAssignment} IS NULL OR ${t.worktreeAssignment}->>'branch' IS NOT DISTINCT FROM 'draft/' || ${t.id}::text))`,
    ),
    check(
      "chk_coding_tasks_seed_from_draft",
      sql`${t.seed} IS NULL OR ${t.triggerSource} = 'skill_draft'`,
    ),
    // `IS NOT DISTINCT FROM`, since a bare `=` is NULL on a null reason, which a CHECK accepts.
    check(
      "chk_coding_tasks_usage_reset",
      sql`${t.usageResetsAt} IS NULL OR ${t.failureReason} IS NOT DISTINCT FROM 'usage_limited'`,
    ),
    // Nothing is allocated, captured or claimed before the plan run's claim.
    check(
      "chk_coding_tasks_queued_bare",
      sql`${t.status} <> 'queued' OR (${t.worktreeAssignment} IS NULL AND ${t.sessionId} IS NULL AND ${t.containerId} IS NULL AND ${t.plan} IS NULL AND ${t.planApprovedAt} IS NULL AND ${t.prMetadata} IS NULL AND ${t.resourceUsage} IS NULL AND ${t.claimedByRunId} IS NULL AND ${t.presubmitVerdict} IS NULL AND ${t.presubmitFixPasses} = 0 AND ${t.publishedCommit} IS NULL AND ${t.verifyFindings} IS NULL AND ${t.installRetryAt} IS NULL)`,
    ),
    // `persist-plan` precedes `set-status-plan-ready`.
    check(
      "chk_coding_tasks_plan_at_gate",
      sql`${t.status} NOT IN ('awaiting_approval', 'executing', 'pending_verify', 'verifying', 'pending_fix', 'pushed', 'pr_open') OR ${t.plan} IS NOT NULL`,
    ),
    // `approvePlanIfPending` stamps it at `awaiting_approval`, and only
    // `coding/task/plan-approved` triggers the execute claim.
    check(
      "chk_coding_tasks_approval_after_gate",
      sql`(${t.planApprovedAt} IS NULL OR ${t.status} <> 'planning') AND (${t.status} NOT IN ('executing', 'pending_verify', 'verifying', 'pending_fix', 'pushed', 'pr_open') OR ${t.planApprovedAt} IS NOT NULL)`,
    ),
    // `attachTaskPr` writes it at `pushed`, with `pushed → pr_open` in the same
    // transaction; the exit's `reconcileTaskPr` and the cutover attach it to a
    // task that ended or stopped at `pushed`.
    check(
      "chk_coding_tasks_pr_metadata_after_push",
      sql`(${t.prMetadata} IS NULL OR ${t.status} IN ('pushed', 'pr_open', 'failed', 'cancelled')) AND (${t.status} <> 'pr_open' OR ${t.prMetadata} IS NOT NULL)`,
    ),
    // Only a verify run writes them, past the gate; every later status keeps them.
    check(
      "chk_coding_tasks_published_after_gate",
      sql`(${t.publishedCommit} IS NULL AND ${t.verifyFindings} IS NULL) OR ${t.status} NOT IN ('planning', 'awaiting_approval')`,
    ),
    // `PRESUBMIT_FIX_PASSES` holds the same bound; the two change together.
    check("chk_coding_tasks_fix_passes_bound", sql`${t.presubmitFixPasses} BETWEEN 0 AND 2`),
    // A fix pass is owed only after the pass before it was refused or failed
    // its suite. COALESCE, since a null column's `->>` is NULL, which a CHECK
    // accepts.
    check(
      "chk_coding_tasks_fix_owed",
      sql`${t.status} <> 'pending_fix' OR (${t.presubmitFixPasses} >= 1 AND (COALESCE(${t.presubmitVerdict}->>'kind' = 'refused' AND (${t.presubmitVerdict}->>'fixPass')::int = ${t.presubmitFixPasses} - 1, false) OR COALESCE((${t.verifyFindings}->>'fixPass')::int = ${t.presubmitFixPasses} - 1, false)))`,
    ),
    // `runVerify` writes it at `verifying`; the hand-back to `pending_fix`
    // clears it, so a fix pass's `executing` holds none.
    check(
      "chk_coding_tasks_verify_output_with_verify",
      sql`${t.verifyOutput} IS NULL OR ${t.status} IN ('verifying', 'pushed', 'pr_open', 'failed', 'cancelled')`,
    ),
  ],
);

/**
 * What became of an ended task's clone: one row per task, from the first
 * daily clean-up that saw it ended (design/coding-delegation.md → Clean-up of
 * ended tasks).
 */
export const codingLeftovers = pgTable(
  "coding_leftovers",
  {
    id: pk(),
    taskId: uuid("task_id")
      .notNull()
      .unique()
      .references(() => codingTasks.id),
    status: codingLeftoverStatus("status").notNull(),
    // Set exactly when `kept` (`chk_coding_leftovers_reason_with_kept`).
    keptReason: codingLeftoverKeptReason("kept_reason"),
    // No task records when it ended, so the clean-up's own first look stands for it.
    endedSeenAt: timestamp("ended_seen_at", { withTimezone: true }).notNull(),
    // When a check last started; null until the first.
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    // The first of the checks in a row that came to no verdict. Set as a check
    // starts, so one that dies counts; null once a check says anything.
    failingSince: timestamp("failing_since", { withTimezone: true }),
    // Why the last of them did; set with `failing_since`.
    failingReason: codingLeftoverFailure("failing_reason"),
    // When the owner was told what the row says; null while they are owed it,
    // or there is nothing to say.
    toldAt: timestamp("told_at", { withTimezone: true }),
    createdAt: ts(),
  },
  (t) => [
    check(
      "chk_coding_leftovers_reason_with_kept",
      sql`(${t.keptReason} IS NOT NULL) = (${t.status} = 'kept')`,
    ),
    check(
      "chk_coding_leftovers_failing",
      sql`(${t.failingSince} IS NULL) = (${t.failingReason} IS NULL) AND (${t.failingSince} IS NULL OR ${t.status} = 'waiting')`,
    ),
  ],
);
