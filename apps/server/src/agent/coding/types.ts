import { z } from "zod";
import { REGISTER_PAUSES } from "../../skills/deploy/register-result.js";
import { ClassifierLogSchema } from "../../skills/types.js";

/**
 * Subset of `devcontainer.json` Cogmo actually parses. Slice 1 stores `null`
 * (use the `cogmo/devbase` default); P2 implements full parsing via the
 * devcontainer CLI. Schema accepts unknown fields (`passthrough`) so a
 * complete `devcontainer.json` round-trips without loss while we narrow
 * the fields we care about.
 */
export const DevcontainerSpecSchema = z
  .object({
    image: z.string().optional(),
    features: z.record(z.string(), z.unknown()).optional(),
    postCreateCommand: z.union([z.string(), z.array(z.string())]).optional(),
    forwardPorts: z.array(z.union([z.number(), z.string()])).optional(),
  })
  .passthrough();
export type DevcontainerSpec = z.infer<typeof DevcontainerSpecSchema>;

/** A commit as git names it: 40 lowercase hex characters, or 64 in a SHA-256 repo. */
const BaseShaSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, "expected 40- or 64-char lowercase hex SHA");

/**
 * Branch + worktree material derived from the task id
 * by the `allocateTaskWorktree` activity. Stored as one JSONB blob
 * (rather than separate columns) so the variant is atomic by construction:
 * either the worktree is allocated (validated by Zod on read and write) or
 * it isn't (column is null). No "half-allocated" intermediate state is
 * representable.
 *
 * Discriminated by `type` — `host-path` carries a host filesystem path
 * the sandbox bind-mounts at `/workspace`. `git-remote` is never written; it
 * stays so a terminal row an earlier release wrote still parses, and every
 * reader that needs the host tree refuses it or skips it.
 *
 * `baseSha` is the commit the branch was cut from: the parent repo's HEAD.
 * It is saved with the assignment before the branch is cut, so a retry cuts
 * at the same commit, and every session of the task receives it as
 * `COGMO_VERIFY_BASE`. Absent on assignments saved before it was recorded,
 * and on a `host-path` one whose parent repo had no commit.
 */
export const HostPathWorktreeAssignmentSchema = z
  .object({
    type: z.literal("host-path"),
    branch: z.string().min(1),
    worktreePath: z.string().min(1),
    baseSha: BaseShaSchema.optional(),
  })
  .strict();
export type HostPathWorktreeAssignment = z.infer<typeof HostPathWorktreeAssignmentSchema>;

export const GitRemoteWorktreeAssignmentSchema = z
  .object({
    type: z.literal("git-remote"),
    branch: z.string().min(1),
    baseSha: BaseShaSchema.optional(),
  })
  .strict();

export const WorktreeAssignmentSchema = z.discriminatedUnion("type", [
  HostPathWorktreeAssignmentSchema,
  GitRemoteWorktreeAssignmentSchema,
]);
export type WorktreeAssignment = z.infer<typeof WorktreeAssignmentSchema>;

/**
 * PR metadata captured by slice 4.0g's PR step. Stored as one JSONB
 * blob (`coding_tasks.pr_metadata`) rather than four nullable columns so the
 * fields are atomic by construction: either the PR is open (all four
 * present, validated by Zod on read and write) or it isn't (column is
 * null). No "PR opened but URL not yet recorded" intermediate state is
 * representable.
 */
export const PrMetadataSchema = z
  .object({
    /** GitHub PR URL — `https://github.com/<owner>/<repo>/pull/<number>`. */
    url: z.string().url(),
    /** PR number — used by GitHub Mobile + future status updates. */
    number: z.number().int().positive(),
    /** Commit SHA the PR points at — captured from the `git push` step (4.0f). */
    branchSha: z.string().regex(/^[0-9a-f]{40}$/, "expected 40-char lowercase hex SHA"),
    /** ISO timestamp from the orchestrator at PR-open. */
    openedAt: z.string().datetime(),
  })
  .strict();
export type PrMetadata = z.infer<typeof PrMetadataSchema>;

/** Why the clean-up of ended tasks keeps a clone (`coding_leftovers.kept_reason`): what it holds that is not on the remote. */
export const LEFTOVER_KEPT_REASONS = [
  /** Git data the proof doesn't read, such as an LFS store or a submodule, or a git command that failed. */
  "git_state",
  "stash",
  /** The index differs from HEAD. */
  "staged",
  /** A changed or untracked file. */
  "files",
  /** An ignored file outside a build-output directory. */
  "ignored_files",
  "tag",
  "commits",
] as const;
export type LeftoverKeptReason = (typeof LEFTOVER_KEPT_REASONS)[number];

/** Why a check of an ended task's clone came to no verdict (`coding_leftovers.failing_reason`). */
export const LEFTOVER_FAILURES = [
  /** The check started and didn't finish. */
  "interrupted",
  "no_identity",
  "pull_request_unreadable",
  /** The clone's path isn't one the clean-up may delete, or can't be read. */
  "path",
  /** The container or the fetch failed, or a containers' removal wasn't confirmed. */
  "check_failed",
  "delete_failed",
] as const;
export type LeftoverFailure = (typeof LEFTOVER_FAILURES)[number];

/**
 * The commit the task's last verify pushed to its branch, and that commit's
 * tree (`coding_tasks.published_commit`). The next publish descends from it.
 * The worktree's HEAD never names it, so teardown compares trees to tell a
 * published worktree from one with work the remote lacks.
 */
export const PublishedCommitSchema = z
  .object({ commitSha: BaseShaSchema, treeSha: BaseShaSchema })
  .strict();
export type PublishedCommit = z.infer<typeof PublishedCommitSchema>;

/**
 * Why a verify run handed the task back before it published anything
 * (`coding_tasks.verify_findings`), keyed by the run and pass whose install
 * command or suite failed. `output` is the failure's text: the exit code, then
 * the command's masked output's last 8 KiB.
 */
export const VerifyFindingsSchema = z
  .object({
    runId: z.string().min(1),
    fixPass: z.number().int().nonnegative(),
    reason: z.enum(["install_failed", "verify_failed", "verify_timed_out"]),
    output: z.string(),
  })
  .strict();
export type VerifyFindings = z.infer<typeof VerifyFindingsSchema>;

/**
 * What a skill draft's task starts from (`coding_tasks.seed`), written at its
 * insert and never after. `from` names the skill's directory to lay over the
 * base commit, as `commitSha` has it; null lays nothing over. `findings` is a
 * `fitFindings` text: what the attempt answers, empty when nothing.
 */
export const TaskSeedSchema = z
  .object({
    from: z
      .object({
        commitSha: BaseShaSchema,
        path: z.string().regex(/^skills\/[a-z][a-z0-9_-]*$/, "expected skills/<name>"),
      })
      .strict()
      .nullable(),
    findings: z.string(),
  })
  .strict();
export type TaskSeed = z.infer<typeof TaskSeedSchema>;

/** The key every pre-submit verdict carries: the run and fix pass that wrote it, when, under which release. */
const PresubmitKeyShape = {
  /** The verify run that claimed the task, its `claimed_by_run_id`. */
  runId: z.string().min(1),
  fixPass: z.number().int().nonnegative(),
  checkedAt: z.string().datetime(),
  releaseVersion: z.string().min(1),
};

/**
 * Why a pre-submit judged nothing: a check register could not run, or the
 * step's own fetch of the branch, a branch some other push moved, or the
 * deadline.
 */
const PRESUBMIT_UNAVAILABLE_CAUSES = [
  ...REGISTER_PAUSES,
  "fetch_failed",
  "branch_moved",
  "deadline",
] as const;
export type PresubmitUnavailableCause = (typeof PRESUBMIT_UNAVAILABLE_CAUSES)[number];

/**
 * The skills repo's pre-submit verdict on a task's pushed tip
 * (`coding_tasks.presubmit_verdict`): register's dry run (`RegisterDryRun`)
 * under its key, flat so `->>'kind'` reads the variant
 * (design/coding-delegation.md → Skills-repo pre-submit). `unavailable` has
 * no sha when the fetch failed. `base_moved` is a skill draft's alone: the
 * skill went live at another sha than the one the draft started from. Nothing
 * writes it yet.
 */
export const PresubmitVerdictSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...PresubmitKeyShape,
      kind: z.literal("passed"),
      sha: BaseShaSchema,
      riskTier: ClassifierLogSchema.shape.risk_tier,
    })
    .strict(),
  z
    .object({
      ...PresubmitKeyShape,
      kind: z.literal("refused"),
      sha: BaseShaSchema,
      findings: z.array(z.string()).readonly(),
    })
    .strict(),
  z
    .object({
      ...PresubmitKeyShape,
      kind: z.literal("stale_base"),
      sha: BaseShaSchema,
      mainSha: BaseShaSchema,
    })
    .strict(),
  z
    .object({
      ...PresubmitKeyShape,
      kind: z.literal("base_moved"),
      sha: BaseShaSchema,
      /** The skill's live sha; null when it has none. */
      liveGitSha: BaseShaSchema.nullable(),
    })
    .strict(),
  z
    .object({
      ...PresubmitKeyShape,
      kind: z.literal("unavailable"),
      sha: BaseShaSchema.nullable(),
      cause: z.enum(PRESUBMIT_UNAVAILABLE_CAUSES),
      detail: z.string(),
    })
    .strict(),
]);
export type PresubmitVerdict = z.infer<typeof PresubmitVerdictSchema>;

/** Fix passes a task is granted, after failed suites and pre-submit refusals together; `chk_coding_tasks_fix_passes_bound` holds the same bound. */
export const PRESUBMIT_FIX_PASSES = 2;

/**
 * Aggregated stats per coding task. All fields optional — populated
 * incrementally as the task runs (memory_bytes at task start from CLAUDE.md
 * `stat`, token counts from `turn.completed` events, container stats from
 * the supervisor's polling). Slice 1 only writes `memory_bytes`.
 *
 * The `sandbox` block is honest raw telemetry: start/end timestamps and
 * provisioned (reserved) resources. Downstream tooling computes derived
 * quantities — wall_clock = deleted_at - created_at, billable estimate
 * ≈ wall_clock × provisioned × $rate. No `cpu_seconds` field here: the
 * block records what was provisioned, and a field named for consumption
 * would imply precision the data lacks.
 */
export const ResourceUsageSchema = z
  .object({
    memory_bytes: z
      .object({
        managed: z.number().int().nonnegative(),
        user: z.number().int().nonnegative(),
        project: z.number().int().nonnegative(),
      })
      .optional(),
    cpu_seconds: z.number().nonnegative().optional(),
    memory_seconds: z.number().nonnegative().optional(),
    disk_bytes_written: z.number().int().nonnegative().optional(),
    network_bytes: z.number().int().nonnegative().optional(),
    tokens_input: z.number().int().nonnegative().optional(),
    tokens_output: z.number().int().nonnegative().optional(),
    /**
     * USD spend reported by the CLI's `result` event, when available. It is
     * the session's running total, and the execute run resumes the plan
     * session, so it covers both phases; `tokens_input`/`tokens_output` are
     * the execute run's alone. Each fix pass adds its fresh
     * session's to all three.
     */
    cost_usd: z.number().nonnegative().optional(),
    /**
     * The latest fix pass whose session the three counters above
     * include, so `addTaskResourceUsage` counts each pass once.
     */
    counted_fix_pass: z.number().int().positive().optional(),
    /**
     * Execute-phase sandbox lifecycle, stamped by Cogmo. `backend` is
     * `local-docker`; it is a free-form string so rows that name the
     * removed `daytona` backend still parse.
     */
    sandbox: z
      .object({
        backend: z.string().min(1),
        created_at: z.string().datetime(),
        deleted_at: z.string().datetime().optional(),
        provisioned: z
          .object({
            cpu: z.number().nonnegative(),
            memory_bytes: z.number().int().nonnegative(),
          })
          .strict(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ResourceUsage = z.infer<typeof ResourceUsageSchema>;

/** The counters a CLI session reports, which a fix pass adds to the task's. */
export const SessionUsageSchema = ResourceUsageSchema.pick({
  tokens_input: true,
  tokens_output: true,
  cost_usd: true,
});

/** `T`, which compiles only while every key is a number: `addTaskResourceUsage` sums them as `numeric`. */
type NumericCounters<T extends Partial<Record<keyof T, number | undefined>>> = T;
export type SessionUsage = NumericCounters<z.infer<typeof SessionUsageSchema>>;

/**
 * Why a task ended at `failed` or `cancelled`, as `coding_tasks.failure_reason`
 * stores it. One value per writer branch, so the row says which branch ended
 * the task without parsing text; `failure_detail` carries the masked text
 * that branch had (a CLI exit code, a suite's output, a thrown error's
 * message). `claude_auth_failed` is reserved by design/coding-delegation.md →
 * Subscription Auth: no writer produces it yet, since the CLI runner does not
 * tell an expired token from any other non-zero exit. `unknown` is what the
 * backfill gives a stored reason it cannot classify.
 */
export const CODING_TASK_FAILURE_REASONS = [
  "cli_exit_error",
  "usage_limited",
  "no_plan_produced",
  "claude_auth_failed",
  "push_failed",
  "branch_conflict",
  "auth_failed",
  "stage_failed",
  "install_failed",
  "install_unavailable",
  "verify_failed",
  "verify_timed_out",
  "presubmit_refused",
  "presubmit_stale_base",
  "pr_auth_failed",
  "pr_validation_failed",
  "pr_open_failed",
  "credentials_unavailable",
  "run_terminated",
  "cutover_abandoned",
  "sandbox_not_released",
  "start_emit_failed",
  "unexpected_error",
  "user_cancelled",
  "user_requested_revisions",
  "unknown",
] as const;
export const CodingTaskFailureReasonSchema = z.enum(CODING_TASK_FAILURE_REASONS);
export type CodingTaskFailureReason = z.infer<typeof CodingTaskFailureReasonSchema>;

/** The reasons a Cancel writes; `cancelTaskIfActive` accepts no other. */
export type CodingTaskCancelReason = Extract<
  CodingTaskFailureReason,
  "user_cancelled" | "user_requested_revisions"
>;

/**
 * A failure as its writer records it: the reason, and the masked text the
 * writer had. The task's row holds it all; results and events carry the reason alone.
 * `usageResetsAt` is when a `usage_limited` session's limit renews, given only
 * with that reason (`chk_coding_tasks_usage_reset`) and only when credible.
 */
export const TaskFailureSchema = z
  .object({
    reason: CodingTaskFailureReasonSchema,
    detail: z.string(),
    usageResetsAt: z.date().optional(),
  })
  .strict();
export type TaskFailure = z.infer<typeof TaskFailureSchema>;
