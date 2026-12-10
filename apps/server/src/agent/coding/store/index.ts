import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { Result } from "neverthrow";
import { single } from "../../../db/helpers.js";
import type { Transaction } from "../../../db/index.js";
import { inSavepoint, uniqueViolationAs } from "../../store/errors.js";
import { conversations, profiles } from "../../store/schema.js";
import {
  type CodingTaskCancelReason,
  type CodingTaskFailureReason,
  type DevcontainerSpec,
  type PresubmitVerdict,
  type PrMetadata,
  type ResourceUsage,
  ResourceUsageSchema,
  type SessionUsage,
  SessionUsageSchema,
  type TaskFailure,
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

export type CodingTriggerSource = "user" | "evolution" | "signal_pipeline";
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
 * take one — `failTaskIfNonTerminal`, `cancelTaskIfActive`, `failQueuedTask` —
 * reach them.
 */
export type CodingTaskForwardStatus = Exclude<CodingTaskStatus, "failed" | "cancelled">;

/** The two failure columns as one write; a failure with no text has a null detail. */
function failureColumns(failure: TaskFailure): {
  failureReason: CodingTaskFailureReason;
  failureDetail: string | null;
} {
  return {
    failureReason: failure.reason,
    failureDetail: failure.detail === "" ? null : failure.detail,
  };
}

const TERMINAL_STATUSES: ReadonlyArray<CodingTaskStatus> = [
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
  taskTokenBudget: number;
  taskWallTimeSeconds: number;
  maxConcurrentTasks: number;
  identityName?: string;
  verifyTimeoutSeconds?: number;
}

export interface InsertTaskParams {
  repoId: string;
  conversationId?: string | null;
  goal: string;
  triggerSource: CodingTriggerSource;
  triggerRef?: string | null;
  backend: CodingBackend;
  allowPrivilegedRunc: boolean;
}

/**
 * Outcome of an idempotent submission. `new` = this call minted the row;
 * `recovered` = a prior call with the same key already did, so this one is
 * a retry of the same submission.
 */
export type InsertTaskResult =
  | { kind: "new"; row: CodingTaskRow }
  | { kind: "recovered"; row: CodingTaskRow };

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
   * `allocate-worktree` step runs, both fields populated together once it
   * does. JSONB-with-Zod under the hood; consumers do one null check and
   * get both fields typed as string.
   */
  worktreeAssignment: WorktreeAssignment | null;
  sessionId: string | null;
  containerId: string | null;
  allowPrivilegedRunc: boolean;
  plan: string | null;
  planApprovedAt: Date | null;
  /** PR state, atomic — null until 4.0g's PR step populates it. */
  prMetadata: PrMetadata | null;
  status: CodingTaskStatus;
  /** Why the task ended; set exactly when `status` is `failed` or `cancelled`. */
  failureReason: CodingTaskFailureReason | null;
  /** The masked text behind `failureReason`; null without a reason, and for a Cancel. */
  failureDetail: string | null;
  resourceUsage: ResourceUsage | null;
  /**
   * Caller-supplied deterministic-per-submission token, or null when the
   * caller has no retry semantics. Backed by a plain UNIQUE constraint;
   * Postgres's NULL-not-equal semantics let null-key rows coexist.
   */
  idempotencyKey: string | null;
  /** Inngest run that most recently claimed this task via a status transition. */
  claimedByRunId: string | null;
  /** The skills repo's latest pre-submit verdict; null until the first, and on every other repo. */
  presubmitVerdict: PresubmitVerdict | null;
  /** Fix passes granted after pre-submit refusals, 0 to `PRESUBMIT_FIX_PASSES`. */
  presubmitFixPasses: number;
  createdAt: Date;
}

/** A task as `cogmo coding list` shows it. */
export interface CodingTaskListing {
  id: string;
  status: CodingTaskStatus;
  repoName: string;
  goal: string;
  createdAt: Date;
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
  // `remote_url` with the bare repo's `origin`, and its `verify_command`, which
  // Cogmo owns. Single-field methods rather than a generic `updateRepo`, so
  // every other column stays immutable.

  /** Update `remote_url` for an existing repo. */
  updateRepoRemoteUrl(tx: Transaction, id: string, remoteUrl: string): Promise<void>;

  /** Update `verify_command` for an existing repo. */
  updateRepoVerifyCommand(tx: Transaction, id: string, verifyCommand: string): Promise<void>;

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
   * accepted here — the orchestrator's `allocate-worktree` step derives them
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

  /**
   * Fail a task that is still `queued`, reporting whether it fired.
   *
   * For the submitter cleaning up after its own `inngest.send` threw. That
   * throw is ambiguous — the bus may have accepted the event and failed only
   * on the response — so by the time the cleanup runs an orchestrator may
   * already have claimed the row and started work. Gating on `queued` means
   * the cleanup can only ever fail a task nobody owns.
   */
  failQueuedTask(tx: Transaction, id: string, failure: TaskFailure): Promise<boolean>;

  /** List tasks for a conversation, ordered by createdAt DESC (newest first). */
  listTasksForConversation(
    tx: Transaction,
    conversationId: string,
  ): Promise<readonly CodingTaskRow[]>;

  /** Every task with its repo's name, newest first, for `cogmo coding list`. */
  listTasks(tx: Transaction): Promise<readonly CodingTaskListing[]>;

  getTask(tx: Transaction, id: string): Promise<CodingTaskRow | undefined>;

  /**
   * Batch lookup — returns rows for the subset of `ids` that exist. Used by
   * the orphan-run-branch sweep to avoid N round-trips for N refs. Empty
   * input returns an empty array (no SQL).
   */
  getTasksByIds(tx: Transaction, ids: ReadonlyArray<string>): Promise<readonly CodingTaskRow[]>;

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
   * `allocate-worktree` step. JSONB-validated by `WorktreeAssignmentSchema`
   * on the way in. Called once per task; idempotent (a retry sees the
   * values already set and skips the recompute).
   */
  setTaskWorktreeAssignment(
    tx: Transaction,
    id: string,
    assignment: WorktreeAssignment,
  ): Promise<void>;

  /** Persist the CLI session id captured on the first stream event. */
  setTaskSessionId(tx: Transaction, id: string, sessionId: string): Promise<void>;

  /** Persist the sandbox container row id once the task container is up. */
  setTaskContainerId(tx: Transaction, id: string, containerId: string): Promise<void>;

  /** Persist the plan text once the plan phase produces it. */
  setTaskPlan(tx: Transaction, id: string, plan: string): Promise<void>;

  /** Persist the PR metadata blob once the PR is opened (slice 4.0g). */
  setTaskPrMetadata(tx: Transaction, id: string, metadata: PrMetadata): Promise<void>;

  /**
   * Records the pre-submit's verdict iff the task is `verifying`. `left`: the
   * task moved out of `verifying` during the dry run, and keeps the row its
   * Cancel left.
   */
  setTaskPresubmitVerdict(
    tx: Transaction,
    id: string,
    verdict: PresubmitVerdict,
  ): Promise<{ kind: "recorded" } | { kind: "left"; status: CodingTaskStatus }>;

  /**
   * **Shallow-merge** `patch` into the existing `resource_usage` JSONB
   * column via Postgres `||` — atomic, single statement, no read.
   * Top-level fields in `patch` overwrite the existing values; nested
   * objects (`memory_bytes`, `sandbox`, `provisioned`) are replaced
   * wholesale, not deep-merged. Callers wanting to extend one nested
   * field's keys must either use a targeted method (e.g.
   * `setTaskSandboxDeletedAt`) or pass the full nested object.
   */
  setTaskResourceUsage(tx: Transaction, id: string, patch: Partial<ResourceUsage>): Promise<void>;

  /**
   * Adds fix pass `fixPass`'s session `usage` to the row's `resource_usage`
   * counters in one UPDATE, a missing counter read as 0, and records the
   * pass in `counted_fix_pass`. `already_counted`: the counters include this
   * pass or a later one, and nothing is written.
   */
  addTaskResourceUsage(
    tx: Transaction,
    id: string,
    usage: SessionUsage,
    fixPass: number,
  ): Promise<{ kind: "added" } | { kind: "already_counted" }>;

  /**
   * Stamp `resource_usage.sandbox.deleted_at` to `deletedAt` via
   * `jsonb_set` — single atomic UPDATE, no read. No-op when the
   * `sandbox` block isn't present (resume-path tasks that never wrote
   * one, or pre-3c.5 rows) or when `deleted_at` is already set
   * (idempotency under Inngest replay).
   */
  setTaskSandboxDeletedAt(tx: Transaction, id: string, deletedAt: string): Promise<void>;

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
   * (caller can short-circuit the cleanup-event emit when it lost the race
   * against the in-worker catch path or a concurrent reconcile). Used by the
   * `coding-task-reconcile` Inngest function (`inngest/function.failed`
   * subscriber) to recover from worker disconnect / OOM where the in-worker
   * catch never ran.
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

  /**
   * Atomic conditional fail: `failed` with `failure` iff the task is at
   * `from`. `stale` carries the status and failure reason the row holds, so
   * the caller tells its own committed write (`failed` with its reason) from
   * another writer's.
   */
  failTaskFromStatus(
    tx: Transaction,
    id: string,
    from: CodingTaskStatus,
    failure: TaskFailure,
  ): Promise<
    | { kind: "failed" }
    | {
        kind: "stale";
        status: CodingTaskStatus;
        failureReason: CodingTaskFailureReason | null;
      }
    | { kind: "not_found" }
  >;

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
    /**
     * Inngest run making the claim. Stamped on success and echoed back on
     * `stale`, so a caller can tell its own re-executed claim (resume) from a
     * duplicate delivery (skip) — a distinction `status` alone cannot make.
     *
     * Supplying it also widens what counts as claimable: a row already at
     * `to` with a NULL claimant is adopted, which is how rows predating
     * migration 0054 get bound to exactly one run instead of being resumed by
     * every delivery. Omit for transitions that aren't ownership claims.
     */
    claimedByRunId?: string,
    /** Also matches `presubmit_fix_passes`: a claim keyed by the trigger's pass. */
    fixPasses?: number,
  ): Promise<
    | { kind: "transitioned" }
    | { kind: "stale"; status: CodingTaskStatus; claimedByRunId: string | null }
    | { kind: "not_found" }
  >;

  /**
   * `verifying → pending_fix`, moving `presubmit_fix_passes` to `fixPass + 1`,
   * iff the task is `verifying` at `fixPass` with a refused verdict keyed to
   * `runId` at that pass. `stale` carries what the row holds.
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
    allowPrivilegedRunc: params.allowPrivilegedRunc,
    status: "queued" as const,
  };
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
    // Keyed insert: see `.agents/rules/inngest.md`.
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

  async updateRepoVerifyCommand(tx: Transaction, id: string, verifyCommand: string): Promise<void> {
    await tx.update(codingRepos).set({ verifyCommand }).where(eq(codingRepos.id, id));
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
    // Keyed insert: see `.agents/rules/inngest.md`.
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

  async failQueuedTask(tx: Transaction, id: string, failure: TaskFailure): Promise<boolean> {
    const updated = await tx
      .update(codingTasks)
      .set({ status: "failed", ...failureColumns(failure) })
      .where(and(eq(codingTasks.id, id), eq(codingTasks.status, "queued")))
      .returning({ id: codingTasks.id });
    return updated.length > 0;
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
    assignment: WorktreeAssignment,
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

  async getTasksByIds(
    tx: Transaction,
    ids: ReadonlyArray<string>,
  ): Promise<readonly CodingTaskRow[]> {
    if (ids.length === 0) return [];
    return await tx
      .select()
      .from(codingTasks)
      .where(inArray(codingTasks.id, [...ids]));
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

  async setTaskPrMetadata(tx: Transaction, id: string, metadata: PrMetadata): Promise<void> {
    await tx.update(codingTasks).set({ prMetadata: metadata }).where(eq(codingTasks.id, id));
  }

  async setTaskPresubmitVerdict(
    tx: Transaction,
    id: string,
    verdict: PresubmitVerdict,
  ): Promise<{ kind: "recorded" } | { kind: "left"; status: CodingTaskStatus }> {
    const updated = await tx
      .update(codingTasks)
      .set({ presubmitVerdict: verdict })
      .where(and(eq(codingTasks.id, id), eq(codingTasks.status, "verifying")))
      .returning({ id: codingTasks.id });
    if (updated.length > 0) return { kind: "recorded" };
    // The verify run that writes the verdict claimed this row.
    const { status } = single(
      await tx
        .select({ status: codingTasks.status })
        .from(codingTasks)
        .where(eq(codingTasks.id, id)),
    );
    return { kind: "left", status };
  }

  async setTaskResourceUsage(
    tx: Transaction,
    id: string,
    patch: Partial<ResourceUsage>,
  ): Promise<void> {
    // Validate the patch on its own so a malformed patch fails here at
    // the write boundary rather than at the next `fromDriver` read.
    // The raw-SQL update below bypasses the `jsonbZod` toDriver path
    // that would otherwise run validation. ResourceUsageSchema's
    // top-level fields are all optional already, but `.partial()`
    // signals intent and is robust to a future required field.
    const validated = ResourceUsageSchema.partial().parse(patch);
    await tx
      .update(codingTasks)
      .set({
        // Postgres JSONB `||` is shallow-merge — top-level keys in the
        // patch overwrite the existing column, nested objects replace
        // wholesale (matches the contract on the interface). COALESCE
        // handles the null-column case before any writes.
        resourceUsage: sql`COALESCE(${codingTasks.resourceUsage}, '{}'::jsonb) || ${JSON.stringify(validated)}::jsonb`,
      })
      .where(eq(codingTasks.id, id));
  }

  async addTaskResourceUsage(
    tx: Transaction,
    id: string,
    usage: SessionUsage,
    fixPass: number,
  ): Promise<{ kind: "added" } | { kind: "already_counted" }> {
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
          eq(codingTasks.id, id),
          // A JSONB path, which the typed API does not reach.
          lt(sql`COALESCE((${usageJson}->>'counted_fix_pass')::int, 0)`, fixPass),
        ),
      )
      .returning({ id: codingTasks.id });
    return updated.length > 0 ? { kind: "added" } : { kind: "already_counted" };
  }

  async setTaskSandboxDeletedAt(tx: Transaction, id: string, deletedAt: string): Promise<void> {
    // `jsonb_set` updates the nested `sandbox.deleted_at` path
    // atomically. The WHERE clause gates on (a) the `sandbox` block
    // existing (resume-path tasks may not have one) and (b)
    // `deleted_at` being unset, which makes the call idempotent under
    // Inngest replay even if the cached return path were ever skipped.
    await tx.execute(sql`
      UPDATE coding_tasks
      SET resource_usage = jsonb_set(
        resource_usage,
        '{sandbox,deleted_at}',
        to_jsonb(${deletedAt}::text)
      )
      WHERE id = ${id}
        AND resource_usage->'sandbox' IS NOT NULL
        AND (resource_usage->'sandbox'->>'deleted_at') IS NULL
    `);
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

  async failTaskFromStatus(
    tx: Transaction,
    id: string,
    from: CodingTaskStatus,
    failure: TaskFailure,
  ): Promise<
    | { kind: "failed" }
    | {
        kind: "stale";
        status: CodingTaskStatus;
        failureReason: CodingTaskFailureReason | null;
      }
    | { kind: "not_found" }
  > {
    const updated = await tx
      .update(codingTasks)
      .set({ status: "failed", ...failureColumns(failure) })
      .where(and(eq(codingTasks.id, id), eq(codingTasks.status, from)))
      .returning({ id: codingTasks.id });
    if (updated.length > 0) return { kind: "failed" as const };

    const rows = await tx
      .select({ status: codingTasks.status, failureReason: codingTasks.failureReason })
      .from(codingTasks)
      .where(eq(codingTasks.id, id))
      .limit(1);
    const row = rows[0];
    if (!row) return { kind: "not_found" as const };
    return { kind: "stale" as const, status: row.status, failureReason: row.failureReason };
  }

  async transitionTaskStatus(
    tx: Transaction,
    id: string,
    from: CodingTaskStatus,
    to: CodingTaskForwardStatus,
    claimedByRunId?: string,
    fixPasses?: number,
  ): Promise<
    | { kind: "transitioned" }
    | { kind: "stale"; status: CodingTaskStatus; claimedByRunId: string | null }
    | { kind: "not_found" }
  > {
    // Single conditional UPDATE — atomic at the SQL level. If RETURNING
    // comes back empty, either the row doesn't exist or status didn't
    // match `from`; do a follow-up SELECT to disambiguate.
    //
    // A claim (one that supplies `claimedByRunId`) also matches a row already
    // sitting at `to` with no claimant — the shape every row had before
    // migration 0054 added the column. Adopting it here rather than waving it
    // through at the caller is what makes the legacy path one-shot: the
    // adoption stamps this run, so the next duplicate delivery finds a
    // claimant that isn't its own and stands down. Without it, NULL never
    // clears and every delivery resumes the task afresh.
    const claimable =
      claimedByRunId === undefined
        ? eq(codingTasks.status, from)
        : or(
            eq(codingTasks.status, from),
            and(eq(codingTasks.status, to), isNull(codingTasks.claimedByRunId)),
          );
    const updated = await tx
      .update(codingTasks)
      .set({ status: to, ...(claimedByRunId !== undefined && { claimedByRunId }) })
      .where(
        and(
          eq(codingTasks.id, id),
          claimable,
          fixPasses === undefined ? undefined : eq(codingTasks.presubmitFixPasses, fixPasses),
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
      }
    | { kind: "not_found" }
  > {
    const verdict = codingTasks.presubmitVerdict;
    const updated = await tx
      .update(codingTasks)
      .set({ status: "pending_fix", presubmitFixPasses: key.fixPass + 1 })
      .where(
        and(
          eq(codingTasks.id, id),
          eq(codingTasks.status, "verifying"),
          eq(codingTasks.presubmitFixPasses, key.fixPass),
          // JSONB paths, which the typed API does not reach.
          sql`${verdict}->>'kind' = 'refused'`,
          sql`${verdict}->>'runId' = ${key.runId}`,
          sql`${verdict}->>'fixPass' = ${String(key.fixPass)}`,
        ),
      )
      .returning({ id: codingTasks.id });
    if (updated.length > 0) return { kind: "transitioned" as const };
    const rows = await tx
      .select({
        status: codingTasks.status,
        fixPasses: codingTasks.presubmitFixPasses,
        failureReason: codingTasks.failureReason,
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
