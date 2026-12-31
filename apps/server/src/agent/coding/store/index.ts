import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { single } from "../../../db/helpers.js";
import type { Transaction } from "../../../db/index.js";
import { inSavepoint, uniqueViolationAs } from "../../store/errors.js";
import { conversations, profiles } from "../../store/schema.js";
import {
  type CodingTaskCancelReason,
  type CodingTaskFailureReason,
  type DevcontainerSpec,
  type HostPathWorktreeAssignment,
  type PresubmitVerdict,
  type PrMetadata,
  type PublishedCommit,
  type ResourceUsage,
  ResourceUsageSchema,
  type SessionUsage,
  SessionUsageSchema,
  type TaskFailure,
  type TaskSeed,
  type VerifyFindings,
  type WorktreeAssignment,
} from "../types.js";
import { codingRepos, codingTasks } from "./schema.js";

export type CodingBackend = "claude" | "codex";

/** Another repo already has the name. */
export interface RepoNameTaken {
  kind: "repo_name_taken";
  name: string;
}
/** Outcome of {@link CodingStore.approvePlanIfPending}. */
export type ApprovePlanResult =
  | { kind: "approved"; conversationId: string | null }
  | { kind: "already_approved"; approvedAt: Date }
  | { kind: "not_pending"; status: CodingTaskStatus }
  | { kind: "not_found" };

export type CodingTriggerSource = "user" | "evolution" | "signal_pipeline" | "skill_draft";
export type CodingTaskStatus =
  | "queued"
  | "planning"
  | "awaiting_approval"
  | "executing"
  | "pending_verify"
  | "verifying"
  | "pending_fix"
  | "pushed"
  | "pr_open"
  | "failed"
  | "cancelled";

/**
 * A status a forward transition can write. `failed` and `cancelled` carry a
 * reason (`chk_coding_tasks_reason_with_end`), so only the writers that
 * take one — `failTaskIfNonTerminal`, `failTaskIfOwned`, `failTaskAtTrigger`,
 * `cancelTaskIfActive` — reach them.
 */
export type CodingTaskForwardStatus = Exclude<CodingTaskStatus, "failed" | "cancelled">;

/** The failure columns as one write; a failure with no text has a null detail. */
function failureColumns(failure: TaskFailure): {
  failureReason: CodingTaskFailureReason;
  failureDetail: string | null;
  usageResetsAt: Date | null;
} {
  return {
    failureReason: failure.reason,
    failureDetail: failure.detail === "" ? null : failure.detail,
    usageResetsAt: failure.usageResetsAt ?? null,
  };
}

/** What {@link isTerminalCodingTaskStatus} reads. */
export const TERMINAL_STATUSES: ReadonlyArray<CodingTaskStatus> = [
  "pr_open",
  "failed",
  "cancelled",
] as const;

/** True when a task is in a state from which it will not transition further. */
export function isTerminalCodingTaskStatus(status: CodingTaskStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

export interface CodingRepoRow {
  id: string;
  name: string;
  localPath: string;
  defaultBranch: string;
  remoteUrl: string;
  devcontainer: DevcontainerSpec | null;
  allowedBackends: ReadonlyArray<CodingBackend>;
  verifyCommand: string;
  /** False: every author session gets file tools alone, and runs nothing. */
  authorRunsCode: boolean;
  /** Runs ahead of the suite, which then has no network and no Docker socket; null: neither. */
  verifyInstallCommand: string | null;
  taskTokenBudget: number;
  taskWallTimeSeconds: number;
  maxConcurrentTasks: number;
  /**
   * Selects the GitHub identity bundle (`github_identity:<name>` in the
   * secrets table) used by the verify → push → PR pipeline for this repo.
   * Default `'default'` covers single-account setups; per-repo overrides
   * are useful when an org maintains multiple bot accounts.
   */
  identityName: string;
  /** Wall-clock cap for the post-hoc verify step (slice 4.0e). */
  verifyTimeoutSeconds: number;
  createdAt: Date;
}

/** `identityName` and `verifyTimeoutSeconds` fall back to the DB defaults when omitted. */
export interface InsertRepoParams {
  name: string;
  localPath: string;
  defaultBranch: string;
  remoteUrl: string;
  devcontainer: DevcontainerSpec | null;
  allowedBackends: ReadonlyArray<CodingBackend>;
  verifyCommand: string;
  authorRunsCode: boolean;
  verifyInstallCommand: string | null;
  taskTokenBudget: number;
  taskWallTimeSeconds: number;
  maxConcurrentTasks: number;
  identityName?: string;
  verifyTimeoutSeconds?: number;
}

/** How a repo's work is authored and verified; Cogmo owns the skills repo's. */
export type RepoVerifySettings = Pick<
  CodingRepoRow,
  "verifyCommand" | "verifyInstallCommand" | "authorRunsCode"
>;

export interface InsertTaskParams {
  repoId: string;
  conversationId?: string | null;
  goal: string;
  triggerSource: CodingTriggerSource;
  triggerRef?: string | null;
  backend: CodingBackend;
  seed?: TaskSeed | null;
}

/**
 * Outcome of an idempotent submission. `new` = this call minted the row;
 * `recovered` = a prior call with the same key already did, so this one is
 * a retry of the same submission.
 */
export type InsertTaskResult =
  { kind: "new"; row: CodingTaskRow } | { kind: "recovered"; row: CodingTaskRow };

export interface CodingTaskRow {
  id: string;
  repoId: string;
  conversationId: string | null;
  goal: string;
  triggerSource: CodingTriggerSource;
  triggerRef: string | null;
  backend: CodingBackend;
  /**
   * Branch + worktree path, atomically — null until the orchestrator's
   * `allocateTaskWorktree` activity runs, both fields populated together once it
   * does. JSONB-with-Zod under the hood; consumers do one null check and
   * get both fields typed as string.
   */
  worktreeAssignment: WorktreeAssignment | null;
  sessionId: string | null;
  containerId: string | null;
  plan: string | null;
  planApprovedAt: Date | null;
  /** PR state, atomic — null until 4.0g's PR step populates it. */
  prMetadata: PrMetadata | null;
  /** The commit the task's last verify pushed, with its tree; null until the first. */
  publishedCommit: PublishedCommit | null;
  status: CodingTaskStatus;
  /** Why the task ended; set exactly when `status` is `failed` or `cancelled`. */
  failureReason: CodingTaskFailureReason | null;
  /** The masked text behind `failureReason`; null without a reason, and for a Cancel. */
  failureDetail: string | null;
  /** When the usage limit behind `usage_limited` resets; null when no credible reset is known, and for any other reason. */
  usageResetsAt: Date | null;
  resourceUsage: ResourceUsage | null;
  /**
   * Caller-supplied deterministic-per-submission token, or null when the
   * caller has no retry semantics. Backed by a plain UNIQUE constraint;
   * Postgres's NULL-not-equal semantics let null-key rows coexist.
   */
  idempotencyKey: string | null;
  /** The run that most recently claimed this task: a Temporal run's token, or an Inngest run id. */
  claimedByRunId: string | null;
  /** The skills repo's latest pre-submit verdict; null until the first, and on every other repo. */
  presubmitVerdict: PresubmitVerdict | null;
  /** Why the latest failed suite handed the task back; null until the first. */
  verifyFindings: VerifyFindings | null;
  /** What a skill draft's attempt continues and answers; null when nothing. */
  seed: TaskSeed | null;
  /** When the verify run repeats its install command; a wait only at `verifying` and while ahead. */
  installRetryAt: Date | null;
  /** Fix passes granted after failed suites and pre-submit refusals, 0 to `PRESUBMIT_FIX_PASSES`. */
  presubmitFixPasses: number;
  /** The suite's masked output, for the PR body, null when the repo has no check command; set at `verifying`, cleared by a hand-back to a fix pass. */
  verifyOutput: string | null;
  createdAt: Date;
}

/** A task as `cogmo coding list` shows it. */
export interface CodingTaskListing {
  id: string;
  status: CodingTaskStatus;
  repoName: string;
  goal: string;
  installRetryAt: Date | null;
  createdAt: Date;
}

/** What a {@link CodingStore.transitionTaskStatus} call matches and stamps beyond `from`. */
export interface TransitionOptions {
  /**
   * The run making an ownership claim: stamped on success and echoed back on
   * `stale`, so a caller tells its own claim whose result was lost (owned)
   * from a duplicate delivery (lost). It also adopts a row already at `to`
   * with no claimant, which binds a row predating migration 0054 to one run.
   */
  claim?: string;
  /** Also matches `presubmit_fix_passes`: a claim keyed by the trigger's pass. */
  fixPasses?: number;
  /** An advance by an owning run: matches only a row its token claimed. */
  claimant?: string;
}

/**
 * The statuses a run owns from its claim to its hand-off: plan `planning`,
 * execute `executing`, verify `verifying` and `pushed`. A token is stamped by
 * one run's claim alone, so a token and any of these statuses name that run's
 * ownership (design/coding-delegation.md → Ownership).
 */
const RUN_LIVE_STATUSES: ReadonlyArray<CodingTaskStatus> = [
  "planning",
  "executing",
  "verifying",
  "pushed",
];

/** Where a task stands against a run token, when an owned write matched nothing. */
export type TaskLeftRow =
  /** `ended`: terminal under another writer. `moved`: a successor or a parked status holds it. */
  { kind: "left"; via: "ended" | "moved"; status: CodingTaskStatus } | { kind: "not_found" };

/** The statuses `chk_coding_tasks_pr_metadata_after_push` lets hold a PR. */
const PR_HOLDING_STATUSES: ReadonlyArray<CodingTaskStatus> = [
  "pushed",
  "pr_open",
  "failed",
  "cancelled",
];

/** Outcome of {@link CodingStore.attachTaskPr}. */
export type AttachPrResult =
  | { kind: "attached" }
  | { kind: "already" }
  | { kind: "conflict"; heldNumber: number }
  | { kind: "not_attachable"; status: CodingTaskStatus | null };

/** `setTaskPresubmitVerdict`'s outcome: written, an earlier write for the key kept, or the run's task left. */
export type SetPresubmitVerdictResult =
  | { kind: "recorded" }
  | { kind: "kept"; verdict: PresubmitVerdict }
  | { kind: "left"; status: CodingTaskStatus };

/** Outcome of {@link CodingStore.failTaskIfOwned}. */
export type FailOwnedResult =
  | { kind: "failed" }
  /** The row is `failed` under this token: an earlier attempt's write landed. */
  | { kind: "ours"; reason: CodingTaskFailureReason }
  | TaskLeftRow;

/** The fields an owning run writes as it goes, each set only when given. */
export interface OwnedTaskFields {
  worktreeAssignment?: HostPathWorktreeAssignment;
  sessionId?: string;
  containerId?: string;
  plan?: string;
  verifyOutput?: string | null;
  publishedCommit?: PublishedCommit;
  verifyFindings?: VerifyFindings;
  installRetryAt?: Date;
}

/** Where a task at `status` went from a run that no longer owns it. */
export function leftRow(status: CodingTaskStatus): TaskLeftRow {
  return { kind: "left", via: isTerminalCodingTaskStatus(status) ? "ended" : "moved", status };
}

/** True when `token` owns a task at `status` claimed by `claimedByRunId`. */
export function ownsTask(
  row: { status: CodingTaskStatus; claimedByRunId: string | null },
  token: string,
): boolean {
  return row.claimedByRunId === token && RUN_LIVE_STATUSES.includes(row.status);
}

/** A trigger's exact pending state, which the job it starts never claimed. */
export type TriggerState =
  | { status: "queued" }
  | { status: "awaiting_approval"; approvedAt: Date }
  | { status: "pending_fix"; fixPass: number }
  | { status: "pending_verify"; fixPass: number };

/** A task as the cutover's re-arm reads it. */
export interface CutoverTask {
  id: string;
  status: CodingTaskStatus;
  triggerSource: CodingTriggerSource;
  planApprovedAt: Date | null;
  presubmitFixPasses: number;
  /** The token of the run that last claimed the task. */
  claimedByRunId: string | null;
}

export interface CodingStore {
  // --- Repos ---

  /**
   * Insert a new repo. A taken `name` is `Err`, written in a savepoint so the
   * caller's transaction stays usable.
   */
  insertRepo(
    tx: Transaction,
    params: InsertRepoParams,
  ): Promise<Result<CodingRepoRow, RepoNameTaken>>;

  /**
   * {@link CodingStore.insertRepo} keyed on `name`: a second call with a
   * taken name returns `kind: "recovered"` and the stored row, unchanged,
   * instead of `Err`. For auto-managed rows that concurrent bootstraps may
   * both try to create.
   */
  insertOrRecoverRepo(
    tx: Transaction,
    params: InsertRepoParams,
  ): Promise<{ kind: "new" | "recovered"; row: CodingRepoRow }>;

  /** Look up a repo by its admin-set name. */
  getRepoByName(tx: Transaction, name: string): Promise<CodingRepoRow | undefined>;

  /** Look up a repo by id. */
  getRepoById(tx: Transaction, id: string): Promise<CodingRepoRow | undefined>;

  /** List all repos in name order. */
  listRepos(tx: Transaction): Promise<readonly CodingRepoRow[]>;

  // The only updates `coding_repos` accepts; it is otherwise insert-once.
  // Both keep the skills row in sync (`ensureSkillsCodingRepo`): its
  // `remote_url` with the bare repo's `origin`, and its verify settings, which
  // Cogmo owns. Narrow methods rather than a generic `updateRepo`, so every
  // other column stays immutable.

  /** Update `remote_url` for an existing repo. */
  updateRepoRemoteUrl(tx: Transaction, id: string, remoteUrl: string): Promise<void>;

  /** Update an existing repo's verify settings. */
  updateRepoVerifySettings(
    tx: Transaction,
    id: string,
    settings: RepoVerifySettings,
  ): Promise<void>;

  /** Delete a repo. Caller is responsible for cleaning up associated tasks first. */
  removeRepo(tx: Transaction, id: string): Promise<void>;

  /**
   * Atomic "delete if no active tasks" — counts active tasks and deletes the
   * repo in one transaction so a concurrent `insertTask` between the two
   * checks can't slip past. Discriminated union so the caller can't confuse
   * "didn't exist" with "deleted successfully" — both used to be `null`,
   * which made a future caller refactor a real footgun.
   */
  removeRepoIfIdle(
    tx: Transaction,
    id: string,
  ): Promise<{ kind: "deleted" } | { kind: "not_found" } | { kind: "in_use"; activeTasks: number }>;

  // --- Tasks ---

  /**
   * Insert a new task in `queued` status. Branch + worktreePath are NOT
   * accepted here — the `allocateTaskWorktree` activity derives them
   * from the (DB-generated) task id and persists via `setTaskWorktreeAssignment`.
   */
  insertTask(tx: Transaction, params: InsertTaskParams): Promise<CodingTaskRow>;

  /**
   * Idempotent submission against `uniq_coding_tasks_idempotency_key`: a
   * second call with the same key returns `kind: "recovered"` and the
   * original row. Separate from {@link CodingStore.insertTask} because this
   * one can decline to insert.
   */
  insertOrRecoverTask(
    tx: Transaction,
    params: InsertTaskParams & { idempotencyKey: string },
  ): Promise<InsertTaskResult>;

  /**
   * Look up a submission by its idempotency key. Read-only counterpart to
   * `insertOrRecoverTask`'s conflict path — lets a caller recognise a retry
   * before spending an admission check on it.
   */
  getTaskByIdempotencyKey(tx: Transaction, key: string): Promise<CodingTaskRow | undefined>;

  /** List tasks for a conversation, ordered by createdAt DESC (newest first). */
  listTasksForConversation(
    tx: Transaction,
    conversationId: string,
  ): Promise<readonly CodingTaskRow[]>;

  /** Every task with its repo's name, newest first, for `cogmo coding list`. */
  listTasks(tx: Transaction): Promise<readonly CodingTaskListing[]>;

  getTask(tx: Transaction, id: string): Promise<CodingTaskRow | undefined>;

  /** Every task of a skill draft, oldest first. */
  listDraftTaskIds(tx: Transaction, draftId: string): Promise<ReadonlyArray<string>>;

  /** The latest of a skill draft's tasks that published a commit. */
  getLastPublishedDraftTaskId(tx: Transaction, draftId: string): Promise<string | undefined>;

  /**
   * The status of each existing task among `ids`; unknown ids are dropped.
   * Reads no JSONB column, so a row whose JSONB no longer parses still
   * reports its status. Empty input returns an empty array (no SQL).
   */
  getTaskStatuses(
    tx: Transaction,
    ids: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<{ id: string; status: CodingTaskStatus }>>;

  /**
   * Persist the worktree assignment derived by the orchestrator's
   * `allocateTaskWorktree` activity. JSONB-validated by `WorktreeAssignmentSchema`
   * on the way in. Called once per task; idempotent (a retry sees the
   * values already set and skips the recompute). Only a host-path
   * assignment is written; the schema keeps `git-remote` so terminal rows
   * still parse.
   */
  setTaskWorktreeAssignment(
    tx: Transaction,
    id: string,
    assignment: HostPathWorktreeAssignment,
  ): Promise<void>;

  /** Persist the CLI session id captured on the first stream event. */
  setTaskSessionId(tx: Transaction, id: string, sessionId: string): Promise<void>;

  /** Persist the sandbox container row id once the task container is up. */
  setTaskContainerId(tx: Transaction, id: string, containerId: string): Promise<void>;

  /** Persist the plan text once the plan phase produces it. */
  setTaskPlan(tx: Transaction, id: string, plan: string): Promise<void>;

  /**
   * Attaches `metadata`'s PR to the task, the one write outside a run's
   * ownership (design/coding-delegation.md → Failure exits and cleanup →
   * GitHub): iff the task is at a status that can hold a PR and holds none, or
   * holds this one. `already`: the row holds this PR, unchanged. `conflict`:
   * it holds another, never overwritten. `not_attachable`: the task is at a
   * status before the push, or missing.
   */
  attachTaskPr(tx: Transaction, id: string, metadata: PrMetadata): Promise<AttachPrResult>;

  /**
   * Records the pre-submit's verdict iff the task is `verifying` under the
   * verdict's run, its `runId`, and holds no verdict keyed to that run and
   * pass: the first write for a key wins, in one conditional statement.
   * `kept`: an earlier attempt's verdict for the key, unchanged. `left`: the
   * run no longer owns the task (a Cancel during the dry run), and the row
   * keeps what the Cancel left.
   */
  setTaskPresubmitVerdict(
    tx: Transaction,
    id: string,
    verdict: PresubmitVerdict,
  ): Promise<SetPresubmitVerdictResult>;

  /**
   * An owning run's **shallow merge** of `patch` into `resource_usage`, iff
   * the task is at a live status claimed by `token`; otherwise it reports
   * where the task went. Postgres `||`: top-level fields in `patch`
   * overwrite, nested objects (`sandbox`, `provisioned`) are replaced
   * wholesale. Extending one nested field's keys goes through a targeted
   * method (`setTaskSandboxDeletedAt`).
   */
  setTaskResourceUsage(
    tx: Transaction,
    id: string,
    token: string,
    patch: Partial<ResourceUsage>,
  ): Promise<{ kind: "written" } | TaskLeftRow>;

  /**
   * An owning run's addition of fix pass `fixPass`'s session `usage` to the
   * row's `resource_usage` counters in one UPDATE, a missing counter read as
   * 0, recording the pass in `counted_fix_pass`, iff the task is at a live
   * status claimed by `token`. `already_counted`: the run owns the task and
   * the counters include this pass or a later one, so nothing is written.
   */
  addTaskResourceUsage(
    tx: Transaction,
    id: string,
    token: string,
    usage: SessionUsage,
    fixPass: number,
  ): Promise<{ kind: "added" } | { kind: "already_counted" } | TaskLeftRow>;

  /**
   * Stamp `resource_usage.sandbox.deleted_at` to `deletedAt` via
   * `jsonb_set` — single atomic UPDATE, no read — iff `claimant` is the
   * row's claimant, so a run another has taken the task from stamps nothing.
   * No-op when the `sandbox` block isn't present (resume-path tasks that
   * never wrote one, or pre-3c.5 rows) or when `deleted_at` is already set
   * (idempotency under replay).
   */
  setTaskSandboxDeletedAt(
    tx: Transaction,
    id: string,
    claimant: string,
    deletedAt: string,
  ): Promise<void>;

  /**
   * Count non-terminal tasks for a repo. Used to enforce
   * `coding_repos.max_concurrent_tasks` at admission.
   */
  countActiveTasksForRepo(tx: Transaction, repoId: string): Promise<number>;

  /**
   * Atomic conditional fail: flip status → `failed` with the supplied
   * `failure` iff the row's current status is non-terminal
   * (`!= pr_open && != failed && != cancelled`). Single SQL `UPDATE ... WHERE
   * status NOT IN (...)`, returns whether the row was actually written
   * (caller can short-circuit the cleanup-event emit when it lost the race).
   * Used by the coding cutover re-arm, which abandons a task no run holds.
   */
  failTaskIfNonTerminal(
    tx: Transaction,
    id: string,
    failure: TaskFailure,
  ): Promise<
    | { kind: "failed" }
    | { kind: "already_terminal"; status: CodingTaskStatus }
    | { kind: "not_found" }
  >;

  /** The task's status and claimant, without its JSONB columns; undefined for no row. */
  getTaskClaim(
    tx: Transaction,
    id: string,
  ): Promise<{ status: CodingTaskStatus; claimedByRunId: string | null } | undefined>;

  /**
   * An owning run's write of `fields`, iff the task is at a live status
   * claimed by `token`. Otherwise it reports where the task went.
   */
  setOwnedTaskFields(
    tx: Transaction,
    id: string,
    token: string,
    fields: OwnedTaskFields,
  ): Promise<{ kind: "written" } | TaskLeftRow>;

  /**
   * A run's failure write: `failed` with `failure` iff the task is at a live
   * status claimed by `token`. Otherwise it reports what the row holds
   * ({@link FailOwnedResult}).
   */
  failTaskIfOwned(
    tx: Transaction,
    id: string,
    token: string,
    failure: TaskFailure,
  ): Promise<FailOwnedResult>;

  /**
   * `failed` with `failure` iff the task sits exactly at `trigger`'s pending
   * state: its status, and the stamp or the pass the trigger carries.
   */
  failTaskAtTrigger(
    tx: Transaction,
    id: string,
    trigger: TriggerState,
    failure: TaskFailure,
  ): Promise<{ kind: "failed" } | { kind: "not_at_trigger" }>;

  /** Non-terminal tasks created before `before`, oldest first, for the cutover's re-arm. */
  listTasksForCutover(tx: Transaction, before: Date): Promise<ReadonlyArray<CutoverTask>>;

  /**
   * Atomic conditional status transition: `UPDATE ... SET status=$to
   * WHERE id=$1 AND status=$from RETURNING ...`. Returns the prior
   * status when the transition didn't fire (concurrent transition won
   * the race). Used at the head of the execute orchestrator to flip
   * `awaiting_approval` → `executing` without a TOCTOU gap that a
   * concurrent cancel callback could squeeze through.
   */
  transitionTaskStatus(
    tx: Transaction,
    id: string,
    from: CodingTaskStatus,
    to: CodingTaskForwardStatus,
    opts?: TransitionOptions,
  ): Promise<
    | { kind: "transitioned" }
    | { kind: "stale"; status: CodingTaskStatus; claimedByRunId: string | null }
    | { kind: "not_found" }
  >;

  /**
   * `verifying → pending_fix`, moving `presubmit_fix_passes` to `fixPass + 1`
   * and clearing `verify_output`, iff the task is `verifying` at `fixPass`,
   * claimed by `runId`, with a refused verdict or `verify_findings` keyed to
   * `runId` at that pass.
   * `stale` carries what the row holds.
   */
  transitionTaskPendingFix(
    tx: Transaction,
    id: string,
    key: { runId: string; fixPass: number },
  ): Promise<
    | { kind: "transitioned" }
    | {
        kind: "stale";
        status: CodingTaskStatus;
        fixPasses: number;
        failureReason: CodingTaskFailureReason | null;
        claimedByRunId: string | null;
      }
    | { kind: "not_found" }
  >;

  /**
   * Atomic plan-approval: stamp `plan_approved_at` iff the task is still
   * `awaiting_approval` AND not already approved. Discriminated result so
   * callbacks can render the right Telegram message without a separate
   * read trip + race window. `already_approved` carries the timestamp the
   * row holds, which is what the event has to agree with — see
   * `planGateEmission` in `../plan-gate.js`.
   */
  approvePlanIfPending(tx: Transaction, id: string, approvedAt: Date): Promise<ApprovePlanResult>;

  /**
   * Atomic cancel: set status=`cancelled` with `reason` iff the task is
   * non-terminal. Mirrors `approvePlanIfPending` — read+write in one
   * transaction so a concurrent state transition can't race.
   */
  cancelTaskIfActive(
    tx: Transaction,
    id: string,
    reason: CodingTaskCancelReason,
  ): Promise<
    | { kind: "cancelled"; conversationId: string | null }
    | { kind: "already_terminal"; status: CodingTaskStatus }
    | { kind: "not_found" }
  >;

  /**
   * Resolve a task's effective `coding_autoapprove_mode` by walking
   * `coding_tasks → conversations → profiles`. Returns `null` when the
   * task has no conversation, which the plan orchestrator reads as `off`.
   * Called only for `trigger_source = 'user'` tasks — automated triggers
   * clear the plan gate on their own terms. Used to decide whether to
   * stamp `plan_approved_at` in-run once the plan text is persisted.
   */
  getCodingAutoapproveModeForTask(tx: Transaction, taskId: string): Promise<"off" | "on" | null>;
}

/** The task, at a live status, claimed by `token`. */
function ownedBy(id: string, token: string) {
  return and(
    eq(codingTasks.id, id),
    inArray(codingTasks.status, [...RUN_LIVE_STATUSES]),
    eq(codingTasks.claimedByRunId, token),
  );
}

/** Column values shared by both repo insert paths. */
function repoValues(params: InsertRepoParams) {
  return {
    name: params.name,
    localPath: params.localPath,
    defaultBranch: params.defaultBranch,
    remoteUrl: params.remoteUrl,
    devcontainer: params.devcontainer ?? null,
    allowedBackends: [...params.allowedBackends],
    verifyCommand: params.verifyCommand,
    authorRunsCode: params.authorRunsCode,
    verifyInstallCommand: params.verifyInstallCommand,
    taskTokenBudget: params.taskTokenBudget,
    taskWallTimeSeconds: params.taskWallTimeSeconds,
    maxConcurrentTasks: params.maxConcurrentTasks,
    ...(params.identityName !== undefined && { identityName: params.identityName }),
    ...(params.verifyTimeoutSeconds !== undefined && {
      verifyTimeoutSeconds: params.verifyTimeoutSeconds,
    }),
  };
}

/** Column values shared by both task insert paths. */
function taskValues(params: InsertTaskParams) {
  return {
    repoId: params.repoId,
    conversationId: params.conversationId ?? null,
    goal: params.goal,
    triggerSource: params.triggerSource,
    triggerRef: params.triggerRef ?? null,
    backend: params.backend,
    seed: params.seed ?? null,
    status: "queued" as const,
  };
}

/** The tasks a skill draft started, whose id is their trigger's. */
function ofDraft(draftId: string) {
  return and(eq(codingTasks.triggerSource, "skill_draft"), eq(codingTasks.triggerRef, draftId));
}

export class DrizzleCodingStore implements CodingStore {
  // --- Repos ---

  async insertRepo(
    tx: Transaction,
    params: InsertRepoParams,
  ): Promise<Result<CodingRepoRow, RepoNameTaken>> {
    return inSavepoint(tx, (sp) =>
      uniqueViolationAs(
        "coding_repos_name_unique",
        { kind: "repo_name_taken", name: params.name } as const,
        async () => single(await sp.insert(codingRepos).values(repoValues(params)).returning()),
      ),
    );
  }

  async insertOrRecoverRepo(
    tx: Transaction,
    params: InsertRepoParams,
  ): Promise<{ kind: "new" | "recovered"; row: CodingRepoRow }> {
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    const rows = await tx
      .insert(codingRepos)
      .values(repoValues(params))
      .onConflictDoUpdate({ target: codingRepos.name, set: { name: params.name } })
      .returning({ ...getTableColumns(codingRepos), inserted: sql<boolean>`(xmax = 0)` });
    const { inserted, ...row } = single(rows);
    return { kind: inserted ? "new" : "recovered", row };
  }

  async getRepoByName(tx: Transaction, name: string): Promise<CodingRepoRow | undefined> {
    const rows = await tx.select().from(codingRepos).where(eq(codingRepos.name, name)).limit(1);
    return rows[0];
  }

  async getRepoById(tx: Transaction, id: string): Promise<CodingRepoRow | undefined> {
    const rows = await tx.select().from(codingRepos).where(eq(codingRepos.id, id)).limit(1);
    return rows[0];
  }

  async listRepos(tx: Transaction): Promise<readonly CodingRepoRow[]> {
    return tx.select().from(codingRepos).orderBy(asc(codingRepos.name));
  }

  async updateRepoRemoteUrl(tx: Transaction, id: string, remoteUrl: string): Promise<void> {
    await tx.update(codingRepos).set({ remoteUrl }).where(eq(codingRepos.id, id));
  }

  async updateRepoVerifySettings(
    tx: Transaction,
    id: string,
    settings: RepoVerifySettings,
  ): Promise<void> {
    const { verifyCommand, verifyInstallCommand, authorRunsCode } = settings;
    await tx
      .update(codingRepos)
      .set({ verifyCommand, verifyInstallCommand, authorRunsCode })
      .where(eq(codingRepos.id, id));
  }

  async removeRepo(tx: Transaction, id: string): Promise<void> {
    await tx.delete(codingRepos).where(eq(codingRepos.id, id));
  }

  async removeRepoIfIdle(
    tx: Transaction,
    id: string,
  ): Promise<
    { kind: "deleted" } | { kind: "not_found" } | { kind: "in_use"; activeTasks: number }
  > {
    // Verify the repo exists inside the transaction so a concurrent
    // `removeRepo` racing with us doesn't leave the caller misreporting.
    const existing = await tx
      .select({ id: codingRepos.id })
      .from(codingRepos)
      .where(eq(codingRepos.id, id))
      .limit(1);
    if (existing.length === 0) return { kind: "not_found" as const };
    const conditions = TERMINAL_STATUSES.map((s) => ne(codingTasks.status, s));
    const countRows = await tx
      .select({ value: count() })
      .from(codingTasks)
      .where(and(eq(codingTasks.repoId, id), ...conditions));
    const activeTasks = countRows[0]?.value ?? 0;
    if (activeTasks > 0) return { kind: "in_use" as const, activeTasks };
    await tx.delete(codingRepos).where(eq(codingRepos.id, id));
    return { kind: "deleted" as const };
  }

  // --- Tasks ---

  async insertTask(tx: Transaction, params: InsertTaskParams): Promise<CodingTaskRow> {
    return single(await tx.insert(codingTasks).values(taskValues(params)).returning());
  }

  async insertOrRecoverTask(
    tx: Transaction,
    params: InsertTaskParams & { idempotencyKey: string },
  ): Promise<InsertTaskResult> {
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    const rows = await tx
      .insert(codingTasks)
      .values({ ...taskValues(params), idempotencyKey: params.idempotencyKey })
      .onConflictDoUpdate({
        target: codingTasks.idempotencyKey,
        set: { idempotencyKey: params.idempotencyKey },
      })
      .returning({ ...getTableColumns(codingTasks), inserted: sql<boolean>`(xmax = 0)` });
    const { inserted, ...row } = single(rows);
    return { kind: inserted ? "new" : "recovered", row };
  }

  async getTaskByIdempotencyKey(tx: Transaction, key: string): Promise<CodingTaskRow | undefined> {
    const rows = await tx
      .select()
      .from(codingTasks)
      .where(eq(codingTasks.idempotencyKey, key))
      .limit(1);
    return rows[0];
  }

  async setTaskWorktreeAssignment(
    tx: Transaction,
    id: string,
    assignment: HostPathWorktreeAssignment,
  ): Promise<void> {
    await tx
      .update(codingTasks)
      .set({ worktreeAssignment: assignment })
      .where(eq(codingTasks.id, id));
  }

  async listTasksForConversation(
    tx: Transaction,
    conversationId: string,
  ): Promise<readonly CodingTaskRow[]> {
    return tx
      .select()
      .from(codingTasks)
      .where(eq(codingTasks.conversationId, conversationId))
      .orderBy(desc(codingTasks.createdAt));
  }

  async listTasks(tx: Transaction): Promise<readonly CodingTaskListing[]> {
    return tx
      .select({
        id: codingTasks.id,
        status: codingTasks.status,
        repoName: codingRepos.name,
        goal: codingTasks.goal,
        installRetryAt: codingTasks.installRetryAt,
        createdAt: codingTasks.createdAt,
      })
      .from(codingTasks)
      .innerJoin(codingRepos, eq(codingTasks.repoId, codingRepos.id))
      .orderBy(desc(codingTasks.createdAt), desc(codingTasks.id));
  }

  async getTask(tx: Transaction, id: string): Promise<CodingTaskRow | undefined> {
    const rows = await tx.select().from(codingTasks).where(eq(codingTasks.id, id)).limit(1);
    return rows[0];
  }

  async listDraftTaskIds(tx: Transaction, draftId: string): Promise<ReadonlyArray<string>> {
    const rows = await tx
      .select({ id: codingTasks.id })
      .from(codingTasks)
      .where(ofDraft(draftId))
      .orderBy(asc(codingTasks.id));
    return rows.map(({ id }) => id);
  }

  async getLastPublishedDraftTaskId(tx: Transaction, draftId: string): Promise<string | undefined> {
    const rows = await tx
      .select({ id: codingTasks.id })
      .from(codingTasks)
      .where(and(ofDraft(draftId), isNotNull(codingTasks.publishedCommit)))
      .orderBy(desc(codingTasks.id))
      .limit(1);
    return rows[0]?.id;
  }

  async getTaskStatuses(
    tx: Transaction,
    ids: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<{ id: string; status: CodingTaskStatus }>> {
    if (ids.length === 0) return [];
    return await tx
      .select({ id: codingTasks.id, status: codingTasks.status })
      .from(codingTasks)
      .where(inArray(codingTasks.id, [...ids]));
  }

  async setTaskSessionId(tx: Transaction, id: string, sessionId: string): Promise<void> {
    await tx.update(codingTasks).set({ sessionId }).where(eq(codingTasks.id, id));
  }

  async setTaskContainerId(tx: Transaction, id: string, containerId: string): Promise<void> {
    await tx.update(codingTasks).set({ containerId }).where(eq(codingTasks.id, id));
  }

  async setTaskPlan(tx: Transaction, id: string, plan: string): Promise<void> {
    await tx.update(codingTasks).set({ plan }).where(eq(codingTasks.id, id));
  }

  async attachTaskPr(tx: Transaction, id: string, metadata: PrMetadata): Promise<AttachPrResult> {
    const attached = await tx
      .update(codingTasks)
      .set({ prMetadata: metadata })
      .where(
        and(
          eq(codingTasks.id, id),
          inArray(codingTasks.status, [...PR_HOLDING_STATUSES]),
          isNull(codingTasks.prMetadata),
        ),
      )
      .returning({ id: codingTasks.id });
    if (attached.length > 0) return { kind: "attached" };
    const rows = await tx
      .select({ status: codingTasks.status, prMetadata: codingTasks.prMetadata })
      .from(codingTasks)
      .where(eq(codingTasks.id, id))
      .limit(1);
    const row = rows[0];
    if (!row) return { kind: "not_attachable", status: null };
    if (!PR_HOLDING_STATUSES.includes(row.status)) {
      return { kind: "not_attachable", status: row.status };
    }
    // The row holds a PR: a status that can hold one and no PR attached above.
    const held = row.prMetadata?.number ?? null;
    if (held === metadata.number) return { kind: "already" };
    if (held === null) throw new Error(`coding task ${id} refused a PR it could hold`);
    return { kind: "conflict", heldNumber: held };
  }

  async setTaskPresubmitVerdict(
    tx: Transaction,
    id: string,
    verdict: PresubmitVerdict,
  ): Promise<SetPresubmitVerdictResult> {
    // `->>` on the JSONB column: Drizzle's typed API has no JSON path operator.
    const heldKey = and(
      sql`${codingTasks.presubmitVerdict}->>'runId' = ${verdict.runId}`,
      sql`(${codingTasks.presubmitVerdict}->>'fixPass')::int = ${verdict.fixPass}`,
    );
    const updated = await tx
      .update(codingTasks)
      .set({ presubmitVerdict: verdict })
      .where(
        and(
          eq(codingTasks.id, id),
          eq(codingTasks.status, "verifying"),
          eq(codingTasks.claimedByRunId, verdict.runId),
          or(isNull(codingTasks.presubmitVerdict), not(heldKey ?? sql`false`)),
        ),
      )
      .returning({ id: codingTasks.id });
    if (updated.length > 0) return { kind: "recorded" };
    // The verify run that writes the verdict claimed this row.
    const row = single(
      await tx
        .select({
          status: codingTasks.status,
          claimedByRunId: codingTasks.claimedByRunId,
          presubmitVerdict: codingTasks.presubmitVerdict,
        })
        .from(codingTasks)
        .where(eq(codingTasks.id, id)),
    );
    const held = row.presubmitVerdict;
    const kept =
      row.status === "verifying" &&
      row.claimedByRunId === verdict.runId &&
      held !== null &&
      held.runId === verdict.runId &&
      held.fixPass === verdict.fixPass;
    return kept ? { kind: "kept", verdict: held } : { kind: "left", status: row.status };
  }

  async setTaskResourceUsage(
    tx: Transaction,
    id: string,
    token: string,
    patch: Partial<ResourceUsage>,
  ): Promise<{ kind: "written" } | TaskLeftRow> {
    // Validated here: the raw-SQL merge below bypasses the `jsonbZod`
    // toDriver path that would otherwise run validation.
    const validated = ResourceUsageSchema.partial().parse(patch);
    const updated = await tx
      .update(codingTasks)
      .set({
        // JSONB `||` is a shallow merge; COALESCE covers a null column.
        resourceUsage: sql`COALESCE(${codingTasks.resourceUsage}, '{}'::jsonb) || ${JSON.stringify(validated)}::jsonb`,
      })
      .where(ownedBy(id, token))
      .returning({ id: codingTasks.id });
    if (updated.length > 0) return { kind: "written" };
    const row = await this.getTaskClaim(tx, id);
    return row ? leftRow(row.status) : { kind: "not_found" };
  }

  async addTaskResourceUsage(
    tx: Transaction,
    id: string,
    token: string,
    usage: SessionUsage,
    fixPass: number,
  ): Promise<{ kind: "added" } | { kind: "already_counted" } | TaskLeftRow> {
    // Validated here: the raw-SQL merge below bypasses the `jsonbZod`
    // toDriver path that would otherwise run validation.
    const added = JSON.stringify(SessionUsageSchema.parse(usage));
    const marker = JSON.stringify(
      ResourceUsageSchema.pick({ counted_fix_pass: true }).parse({ counted_fix_pass: fixPass }),
    );
    const usageJson = codingTasks.resourceUsage;
    const updated = await tx
      .update(codingTasks)
      .set({
        // Each key of `added` summed with the row's (the aggregate is null
        // for an empty patch), then the pass recorded.
        resourceUsage: sql`COALESCE(${usageJson}, '{}'::jsonb) || COALESCE((
          SELECT jsonb_object_agg(key, COALESCE((${usageJson}->key)::numeric, 0) + value::numeric)
          FROM jsonb_each(${added}::jsonb)
        ), '{}'::jsonb) || ${marker}::jsonb`,
      })
      .where(
        and(
          ownedBy(id, token),
          // A JSONB path, which the typed API does not reach.
          lt(sql`COALESCE((${usageJson}->>'counted_fix_pass')::int, 0)`, fixPass),
        ),
      )
      .returning({ id: codingTasks.id });
    if (updated.length > 0) return { kind: "added" };
    const row = await this.getTaskClaim(tx, id);
    if (!row) return { kind: "not_found" };
    return ownsTask(row, token) ? { kind: "already_counted" } : leftRow(row.status);
  }

  async setTaskSandboxDeletedAt(
    tx: Transaction,
    id: string,
    claimant: string,
    deletedAt: string,
  ): Promise<void> {
    // `jsonb_set` updates the nested `sandbox.deleted_at` path
    // atomically. The WHERE clause gates on (a) the claimant, (b) the
    // `sandbox` block existing (resume-path tasks may not have one) and (c)
    // `deleted_at` being unset, which makes the call idempotent under
    // replay even if the cached return path were ever skipped.
    const usageJson = codingTasks.resourceUsage;
    await tx
      .update(codingTasks)
      .set({
        resourceUsage: sql`jsonb_set(${usageJson}, '{sandbox,deleted_at}', to_jsonb(${deletedAt}::text))`,
      })
      .where(
        and(
          eq(codingTasks.id, id),
          eq(codingTasks.claimedByRunId, claimant),
          // JSONB paths, which the typed API does not reach.
          isNotNull(sql`${usageJson}->'sandbox'`),
          isNull(sql`${usageJson}->'sandbox'->>'deleted_at'`),
        ),
      );
  }

  async countActiveTasksForRepo(tx: Transaction, repoId: string): Promise<number> {
    // Active = not in any terminal state. ne(status, 'pr_open') etc. is
    // expressed via two NEs; for three terminal values we just hard-code
    // the negation list — clearer than a sql template.
    const conditions = TERMINAL_STATUSES.map((s) => ne(codingTasks.status, s));
    const rows = await tx
      .select({ value: count() })
      .from(codingTasks)
      .where(and(eq(codingTasks.repoId, repoId), ...conditions));
    return rows[0]?.value ?? 0;
  }

  async failTaskIfNonTerminal(
    tx: Transaction,
    id: string,
    failure: TaskFailure,
  ): Promise<
    | { kind: "failed" }
    | { kind: "already_terminal"; status: CodingTaskStatus }
    | { kind: "not_found" }
  > {
    // Conditional UPDATE: only writes when the current status is
    // non-terminal. RETURNING is empty if the row is missing OR already
    // terminal; one follow-up SELECT disambiguates. Idempotent under
    // duplicate fires (a second reconcile invocation sees `failed` and
    // returns `already_terminal`).
    const updated = await tx
      .update(codingTasks)
      .set({ status: "failed", ...failureColumns(failure) })
      .where(and(eq(codingTasks.id, id), notInArray(codingTasks.status, [...TERMINAL_STATUSES])))
      .returning({ id: codingTasks.id });
    if (updated.length > 0) return { kind: "failed" as const };

    const rows = await tx
      .select({ status: codingTasks.status })
      .from(codingTasks)
      .where(eq(codingTasks.id, id))
      .limit(1);
    const row = rows[0];
    if (!row) return { kind: "not_found" as const };
    return { kind: "already_terminal" as const, status: row.status };
  }

  async getTaskClaim(
    tx: Transaction,
    id: string,
  ): Promise<{ status: CodingTaskStatus; claimedByRunId: string | null } | undefined> {
    const rows = await tx
      .select({ status: codingTasks.status, claimedByRunId: codingTasks.claimedByRunId })
      .from(codingTasks)
      .where(eq(codingTasks.id, id))
      .limit(1);
    return rows[0];
  }

  async setOwnedTaskFields(
    tx: Transaction,
    id: string,
    token: string,
    fields: OwnedTaskFields,
  ): Promise<{ kind: "written" } | TaskLeftRow> {
    const updated = await tx
      .update(codingTasks)
      .set(fields)
      .where(ownedBy(id, token))
      .returning({ id: codingTasks.id });
    if (updated.length > 0) return { kind: "written" };
    const row = await this.getTaskClaim(tx, id);
    return row ? leftRow(row.status) : { kind: "not_found" };
  }

  async failTaskIfOwned(
    tx: Transaction,
    id: string,
    token: string,
    failure: TaskFailure,
  ): Promise<FailOwnedResult> {
    const updated = await tx
      .update(codingTasks)
      .set({ status: "failed", ...failureColumns(failure) })
      .where(ownedBy(id, token))
      .returning({ id: codingTasks.id });
    if (updated.length > 0) return { kind: "failed" };
    const rows = await tx
      .select({
        status: codingTasks.status,
        claimedByRunId: codingTasks.claimedByRunId,
        failureReason: codingTasks.failureReason,
      })
      .from(codingTasks)
      .where(eq(codingTasks.id, id))
      .limit(1);
    const row = rows[0];
    if (!row) return { kind: "not_found" };
    if (row.status === "failed" && row.claimedByRunId === token && row.failureReason !== null) {
      return { kind: "ours", reason: row.failureReason };
    }
    return leftRow(row.status);
  }

  async failTaskAtTrigger(
    tx: Transaction,
    id: string,
    trigger: TriggerState,
    failure: TaskFailure,
  ): Promise<{ kind: "failed" } | { kind: "not_at_trigger" }> {
    const at = match(trigger)
      .with({ status: "queued" }, () => eq(codingTasks.status, "queued"))
      .with({ status: "awaiting_approval" }, ({ approvedAt }) =>
        and(
          eq(codingTasks.status, "awaiting_approval"),
          eq(codingTasks.planApprovedAt, approvedAt),
        ),
      )
      .with({ status: P.union("pending_fix", "pending_verify") }, ({ status, fixPass }) =>
        and(eq(codingTasks.status, status), eq(codingTasks.presubmitFixPasses, fixPass)),
      )
      .exhaustive();
    const updated = await tx
      .update(codingTasks)
      .set({ status: "failed", ...failureColumns(failure) })
      .where(and(eq(codingTasks.id, id), at))
      .returning({ id: codingTasks.id });
    return updated.length > 0 ? { kind: "failed" } : { kind: "not_at_trigger" };
  }

  async listTasksForCutover(tx: Transaction, before: Date): Promise<ReadonlyArray<CutoverTask>> {
    return tx
      .select({
        id: codingTasks.id,
        status: codingTasks.status,
        triggerSource: codingTasks.triggerSource,
        planApprovedAt: codingTasks.planApprovedAt,
        presubmitFixPasses: codingTasks.presubmitFixPasses,
        claimedByRunId: codingTasks.claimedByRunId,
      })
      .from(codingTasks)
      .where(
        and(
          lt(codingTasks.createdAt, before),
          notInArray(codingTasks.status, [...TERMINAL_STATUSES]),
        ),
      )
      .orderBy(asc(codingTasks.createdAt), asc(codingTasks.id));
  }

  async transitionTaskStatus(
    tx: Transaction,
    id: string,
    from: CodingTaskStatus,
    to: CodingTaskForwardStatus,
    opts: TransitionOptions = {},
  ): Promise<
    | { kind: "transitioned" }
    | { kind: "stale"; status: CodingTaskStatus; claimedByRunId: string | null }
    | { kind: "not_found" }
  > {
    // Single conditional UPDATE — atomic at the SQL level. If RETURNING
    // comes back empty, either the row doesn't exist or status didn't
    // match `from`; do a follow-up SELECT to disambiguate.
    //
    // A claim (one that supplies `claim`) also matches a row already
    // sitting at `to` with no claimant — the shape every row had before
    // migration 0054 added the column. Adopting it here rather than waving it
    // through at the caller is what makes the legacy path one-shot: the
    // adoption stamps this run, so the next duplicate delivery finds a
    // claimant that isn't its own and stands down. Without it, NULL never
    // clears and every delivery resumes the task afresh.
    const { claim, fixPasses, claimant } = opts;
    const claimable =
      claim === undefined
        ? eq(codingTasks.status, from)
        : or(
            eq(codingTasks.status, from),
            and(eq(codingTasks.status, to), isNull(codingTasks.claimedByRunId)),
          );
    const updated = await tx
      .update(codingTasks)
      .set({ status: to, ...(claim !== undefined && { claimedByRunId: claim }) })
      .where(
        and(
          eq(codingTasks.id, id),
          claimable,
          fixPasses === undefined ? undefined : eq(codingTasks.presubmitFixPasses, fixPasses),
          claimant === undefined ? undefined : eq(codingTasks.claimedByRunId, claimant),
        ),
      )
      .returning({ id: codingTasks.id });
    if (updated.length > 0) return { kind: "transitioned" as const };

    const rows = await tx
      .select({ status: codingTasks.status, claimedByRunId: codingTasks.claimedByRunId })
      .from(codingTasks)
      .where(eq(codingTasks.id, id))
      .limit(1);
    const row = rows[0];
    if (!row) return { kind: "not_found" as const };
    return { kind: "stale" as const, status: row.status, claimedByRunId: row.claimedByRunId };
  }

  async transitionTaskPendingFix(
    tx: Transaction,
    id: string,
    key: { runId: string; fixPass: number },
  ): Promise<
    | { kind: "transitioned" }
    | {
        kind: "stale";
        status: CodingTaskStatus;
        fixPasses: number;
        failureReason: CodingTaskFailureReason | null;
        claimedByRunId: string | null;
      }
    | { kind: "not_found" }
  > {
    const verdict = codingTasks.presubmitVerdict;
    /** The column's key names this run at this pass. JSONB paths, which the typed API does not reach. */
    const keyed = (column: typeof verdict | typeof codingTasks.verifyFindings) =>
      and(
        sql`${column}->>'runId' = ${key.runId}`,
        sql`${column}->>'fixPass' = ${String(key.fixPass)}`,
      );
    const updated = await tx
      .update(codingTasks)
      .set({ status: "pending_fix", presubmitFixPasses: key.fixPass + 1, verifyOutput: null })
      .where(
        and(
          eq(codingTasks.id, id),
          eq(codingTasks.status, "verifying"),
          eq(codingTasks.claimedByRunId, key.runId),
          eq(codingTasks.presubmitFixPasses, key.fixPass),
          or(
            and(sql`${verdict}->>'kind' = 'refused'`, keyed(verdict)),
            keyed(codingTasks.verifyFindings),
          ),
        ),
      )
      .returning({ id: codingTasks.id });
    if (updated.length > 0) return { kind: "transitioned" as const };
    const rows = await tx
      .select({
        status: codingTasks.status,
        fixPasses: codingTasks.presubmitFixPasses,
        failureReason: codingTasks.failureReason,
        claimedByRunId: codingTasks.claimedByRunId,
      })
      .from(codingTasks)
      .where(eq(codingTasks.id, id))
      .limit(1);
    const row = rows[0];
    if (!row) return { kind: "not_found" as const };
    return { kind: "stale" as const, ...row };
  }

  async approvePlanIfPending(
    tx: Transaction,
    id: string,
    approvedAt: Date,
  ): Promise<ApprovePlanResult> {
    // `.for('update')` row-locks the matched row so a concurrent
    // callback for the same task blocks here until our transaction
    // commits — without it, two simultaneous Telegram callback
    // deliveries can both observe `planApprovedAt = null` and both
    // return `kind: "approved"`, double-firing the plan-approved
    // event. Row-locking is the right tool here regardless of
    // isolation level — REPEATABLE READ would catch the conflicting
    // UPDATE via 40001, but blocking is cheaper than retrying.
    const rows = await tx
      .select({
        status: codingTasks.status,
        planApprovedAt: codingTasks.planApprovedAt,
        conversationId: codingTasks.conversationId,
      })
      .from(codingTasks)
      .where(eq(codingTasks.id, id))
      .limit(1)
      .for("update");
    const row = rows[0];
    if (!row) return { kind: "not_found" as const };
    if (row.planApprovedAt) {
      return { kind: "already_approved" as const, approvedAt: row.planApprovedAt };
    }
    if (row.status !== "awaiting_approval") {
      return { kind: "not_pending" as const, status: row.status };
    }
    await tx.update(codingTasks).set({ planApprovedAt: approvedAt }).where(eq(codingTasks.id, id));
    return { kind: "approved" as const, conversationId: row.conversationId };
  }

  async cancelTaskIfActive(
    tx: Transaction,
    id: string,
    reason: CodingTaskCancelReason,
  ): Promise<
    | { kind: "cancelled"; conversationId: string | null }
    | { kind: "already_terminal"; status: CodingTaskStatus }
    | { kind: "not_found" }
  > {
    // Same `.for('update')` reasoning as approvePlanIfPending — a
    // double-tap between approve and cancel (or two concurrent cancels)
    // could otherwise both observe the row as non-terminal and both
    // write status=cancelled with possibly different reasons.
    const rows = await tx
      .select({
        status: codingTasks.status,
        conversationId: codingTasks.conversationId,
      })
      .from(codingTasks)
      .where(eq(codingTasks.id, id))
      .limit(1)
      .for("update");
    const row = rows[0];
    if (!row) return { kind: "not_found" as const };
    if (TERMINAL_STATUSES.includes(row.status)) {
      return { kind: "already_terminal" as const, status: row.status };
    }
    await tx
      .update(codingTasks)
      .set({ status: "cancelled", failureReason: reason, failureDetail: null })
      .where(eq(codingTasks.id, id));
    return { kind: "cancelled" as const, conversationId: row.conversationId };
  }

  async getCodingAutoapproveModeForTask(
    tx: Transaction,
    taskId: string,
  ): Promise<"off" | "on" | null> {
    const rows = await tx
      .select({ mode: profiles.codingAutoapproveMode })
      .from(codingTasks)
      .innerJoin(conversations, eq(codingTasks.conversationId, conversations.id))
      .innerJoin(profiles, eq(conversations.profileId, profiles.id))
      .where(eq(codingTasks.id, taskId))
      .limit(1);
    return rows[0]?.mode ?? null;
  }
}
