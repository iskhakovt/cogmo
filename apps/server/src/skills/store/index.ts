import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { isMatching, match, P } from "ts-pattern";
import { type Lateness, schedules } from "../../agent/store/schema.js";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import type {
  ClassifierLog,
  SkillEffects,
  SkillInputs,
  SkillIo,
  SkillRunResourceUsage,
  SkillSchemas,
} from "../types.js";
import { STARTED_RUN_BOUND_MS } from "../wall-clock.js";
import {
  RUNNING_RUN,
  skillContextCalls,
  type skillCronSkipReason,
  type skillDeployStatus,
  skillDeploys,
  type skillRiskTier,
  type skillRunErrorKind,
  type skillRunRecoveryPoint,
  type skillRunStatus,
  skillRuns,
  type skillRunTrigger,
  skills,
  type skillsMirrorFailure,
  type skillsMirrorStatus,
  skillsRepoLayout,
  skillsRepoMirror,
  type skillTier,
} from "./schema.js";

/**
 * Throws if `schedule` and `scheduleNextRunAt` aren't both null or both
 * non-null. Surfaces as a TypeError before the SQL round-trip, instead of
 * letting the schedule's row fail
 * with an opaque Postgres error.
 */
function assertScheduleInvariant(schedule: string | null, scheduleNextRunAt: Date | null): void {
  if ((schedule === null) !== (scheduleNextRunAt === null)) {
    throw new TypeError(
      `schedule and scheduleNextRunAt must agree on null-ness (got schedule=${schedule === null ? "null" : "string"}, scheduleNextRunAt=${scheduleNextRunAt === null ? "null" : "Date"})`,
    );
  }
}

/**
 * The user and profile a scheduled skill runs as. Stored on the skills row
 * (`run_as_user_id`, `run_as_profile_id`) iff the schedule is live: set, on
 * an enabled row.
 */
export interface SkillRunIdentity {
  userId: string;
  profileId: string;
}

/**
 * The run-as columns for a row with `schedule`: `runAs` when the write puts
 * the schedule live, none when there is no schedule or the row stays
 * disabled. Whoever puts a schedule live is who it runs as, so code never
 * runs as whoever vouched for the code before it.
 */
function runAsColumns(
  schedule: string | null,
  runAs: SkillRunIdentity | null,
): { runAsUserId: string | null; runAsProfileId: string | null } {
  return schedule === null || runAs === null
    ? { runAsUserId: null, runAsProfileId: null }
    : { runAsUserId: runAs.userId, runAsProfileId: runAs.profileId };
}

export type SkillTier = (typeof skillTier.enumValues)[number];
export type SkillRiskTier = (typeof skillRiskTier.enumValues)[number];
export type SkillRunStatus = (typeof skillRunStatus.enumValues)[number];
export type SkillRunTrigger = (typeof skillRunTrigger.enumValues)[number];
export type SkillDeployStatus = (typeof skillDeployStatus.enumValues)[number];
export type SkillsMirrorStatus = (typeof skillsMirrorStatus.enumValues)[number];
export type SkillsMirrorFailure = (typeof skillsMirrorFailure.enumValues)[number];

/** The skills remote's mirror state (design/skills.md → Repo location → Mirror state). */
export interface SkillsMirrorRow {
  status: SkillsMirrorStatus;
  localSha: string | null;
  pushedSha: string | null;
  lastFailure: SkillsMirrorFailure | null;
}
/** See {@link skillRunRecoveryPoint} in schema.ts for the per-state contract. */
export type SkillRunRecoveryPoint = (typeof skillRunRecoveryPoint.enumValues)[number];
/** See {@link skillRunErrorKind} in schema.ts. */
export type SkillRunErrorKind = (typeof skillRunErrorKind.enumValues)[number];
/** See {@link skillCronSkipReason} in schema.ts. */
export type SkillCronSkipReason = (typeof skillCronSkipReason.enumValues)[number];

export interface SkillRow {
  id: string;
  name: string;
  tier: SkillTier;
  riskTier: SkillRiskTier;
  effects: SkillEffects;
  /** Its `schedules` row, which holds when it fires; null = not scheduled. */
  scheduleId: string | null;
  /** The schedule's cron expression. */
  schedule: string | null;
  /**
   * Next scheduled fire time in UTC. Set iff `schedule` is; both, and
   * `lastFiredAt`, come from the skill's `schedules` row.
   */
  nextRunAt: Date | null;
  /** Who a cron fire runs as. Both set iff the schedule is live (`chk_skills_run_as_iff_live_schedule`). */
  runAsUserId: string | null;
  runAsProfileId: string | null;
  /** Last fire timestamp. Null = never fired. */
  lastFiredAt: Date | null;
  gitSha: string;
  /**
   * sha256 of `requirements.lock` at `git_sha`. Null when the manifest
   * declares no dependencies. Drives the dependency-populator's cache key
   * and the reachability sweep. Written atomically with `gitSha` in
   * register/approve/rollback.
   */
  lockfileHash: string | null;
  inputs: SkillInputs;
  outputs: SkillIo | null;
  disabled: boolean;
  createdAt: Date;
}

/** A skill with its schedule. */
export interface ScheduledSkill {
  skill: SkillRow;
  schedule: {
    id: string;
    cron: string;
    nextRunAt: Date;
    lastRunAt: Date | null;
    /** The highest slot a claim dispatched; null until the first. */
    lastDispatchedFor: Date | null;
    lateness: Lateness;
  };
}

export interface SkillDeployRow {
  id: string;
  skillId: string;
  gitSha: string;
  priorGitSha: string | null;
  riskTier: SkillRiskTier;
  status: SkillDeployStatus;
  approvedBy: string | null;
  classifierLog: ClassifierLog;
  /** The schemas register checked; null only on rows from before they were recorded. */
  schemas: SkillSchemas | null;
  /** A rollback's target; set iff `status` is `rolled_back`. */
  restoresGitSha: string | null;
  /** The commit whose files the deploy was judged on; null only on rows from before it was recorded. */
  reviewedGitSha: string | null;
  createdAt: Date;
  resolvedAt: Date | null;
}

export interface SkillRunRow {
  id: string;
  skillId: string;
  trigger: SkillRunTrigger;
  inputs: unknown;
  status: SkillRunStatus;
  output: unknown | null;
  error: string | null;
  /** Set iff `error` is. */
  errorKind: SkillRunErrorKind | null;
  /** Set iff `errorKind` is `fire_skipped`. */
  skipReason: SkillCronSkipReason | null;
  /**
   * Per-run wall-clock + peak-memory metrics. Null before
   * `recovery_point='executed'`; written with the executed payload or by
   * the sweeper. Shape: {@link SkillRunResourceUsage}.
   */
  resourceUsage: SkillRunResourceUsage | null;
  /**
   * Caller-supplied deterministic token. Null for one-shot invocations
   * (CLI, ad-hoc tests). When present, the `uniq_skill_runs_idempotency_key`
   * UNIQUE constraint plus the {@link recoveryPoint} state machine give
   * at-most-once execution with cached-result recovery across retries —
   * see `runner.invoke`.
   * Postgres's default NULL-not-equal semantics let null-key rows coexist
   * freely under the same constraint.
   */
  idempotencyKey: string | null;
  /**
   * Stripe-pattern phase marker: `started` → row inserted, task not sent;
   * `dispatched` → task sent, or about to be; `executed` → execute
   * completed and its result committed; `finished` → row terminal. Drives
   * `runner.invoke`'s replay branches.
   */
  recoveryPoint: SkillRunRecoveryPoint;
  /** Written at dispatch; null on a row never dispatched. */
  deadlineAt: Date | null;
  /** The skill's sha the run executed, and who it ran as; null only on rows from before the columns. */
  gitSha: string | null;
  runAsUserId: string | null;
  runAsProfileId: string | null;
  shadow: boolean;
  createdAt: Date;
  finishedAt: Date | null;
}

export interface SkillContextCallRow {
  id: string;
  runId: string;
  method: string;
  target: string | null;
  ok: boolean;
  error: string | null;
  createdAt: Date;
}

export interface InsertSkillParams {
  name: string;
  tier: SkillTier;
  riskTier: SkillRiskTier;
  effects: SkillEffects;
  schedule: string | null;
  /**
   * Required to be non-null iff `schedule` is non-null, which the store
   * checks. The
   * store layer additionally asserts the invariant pre-write to surface the
   * mismatch as a clear TypeError instead of a Postgres CHECK violation.
   */
  scheduleNextRunAt: Date | null;
  /** Non-null iff `schedule` is non-null (an inserted row is enabled). */
  scheduleRunAs: SkillRunIdentity | null;
  gitSha: string;
  /** sha256 of `requirements.lock` at `gitSha`, or null when no deps. */
  lockfileHash: string | null;
  inputs: SkillInputs;
  outputs: SkillIo | null;
}

export interface InsertDeployParams {
  skillId: string;
  gitSha: string;
  priorGitSha: string | null;
  riskTier: SkillRiskTier;
  /** A `rolled_back` row comes only from {@link SkillStore.executeRollback}, which records what it restored. */
  status: Exclude<SkillDeployStatus, "rolled_back">;
  classifierLog: ClassifierLog;
  /** The schemas register checked, which approve and rollback put live. */
  schemas: SkillSchemas;
  /** Set iff `status` is terminal (`chk_skill_deploys_resolved_at_iff_terminal`). */
  resolvedAt: Date | null;
}

/** What every new run row records. */
export interface NewRunParams {
  skillId: string;
  trigger: SkillRunTrigger;
  inputs: unknown;
  /** The skill's sha the run executes. */
  gitSha: string;
  /** Who the run acts for. */
  runAs: SkillRunIdentity;
}

export interface InsertRunParams extends NewRunParams {
  /**
   * Plain insert: a taken key throws on `uniq_skill_runs_idempotency_key`.
   * Keyed callers use {@link SkillStore.startOrRecoverRun}.
   */
  idempotencyKey?: string;
}

export interface RecordContextCallParams {
  runId: string;
  method: string;
  target: string | null;
  ok: boolean;
  error: string | null;
}

/**
 * Atomic register operation. Caller hands in already-validated state (parsed
 * manifest, classifier output, branch tip sha) plus an `applyFilesystem`
 * callback that performs the `git update-ref refs/heads/main` advance and
 * any branch cleanup.
 *
 * The store opens one transaction, takes a per-skill-name advisory lock,
 * runs the no-op + pending-deploy checks, writes DB rows, then invokes the
 * callback. The lock queues concurrent registers but doesn't refresh the
 * loser's snapshot, so those checks can read state from before the winner's
 * commit (`.agents/rules/store-pattern.md`; audit filed in todo.md). Both
 * DB-write failure and filesystem failure roll the entire transaction back.
 * The only remaining inconsistency window is "tx commit fails after
 * applyFilesystem succeeded" — narrower than the reverse ordering, where any
 * DB write after FS would leave main advanced with no skills row. Logged +
 * reconcilable manually via the `skill_deploys` audit history.
 */
export interface ExecuteRegisterParams {
  name: string;
  tier: SkillTier;
  riskTier: SkillRiskTier;
  effects: SkillEffects;
  schedule: string | null;
  /** Non-null iff `schedule` is non-null. See {@link InsertSkillParams}. */
  scheduleNextRunAt: Date | null;
  branchTipSha: string;
  /** sha256 of `requirements.lock` at `branchTipSha`, or null when no deps. */
  lockfileHash: string | null;
  inputs: SkillInputs;
  outputs: SkillIo | null;
  classifierLog: ClassifierLog;
  /** Who the schedule runs as once this deploy is live. */
  runAs: SkillRunIdentity;
  /**
   * Called inside the register transaction *after* DB rows are written and
   * *before* the transaction commits. Throw to abort the register — the DB
   * tx will roll back. This is the last step before commit so a successful
   * filesystem update is followed only by the commit itself.
   */
  applyFilesystem(): Promise<void>;
}

/** {@link ExecuteRegisterResult}, or a rollback refused because the caller's expected live sha moved. */
export type ExecuteRollbackResult = ExecuteRegisterResult | { kind: "live_version_moved" };

export type ExecuteRegisterResult =
  | {
      kind: "live";
      skill: SkillRow;
      deploy: SkillDeployRow;
    }
  | {
      kind: "pending_approval";
      skill: SkillRow;
      deploy: SkillDeployRow;
    }
  | {
      kind: "no_op";
      skill: SkillRow;
    }
  | {
      kind: "rejected";
      reason: string;
    };

/**
 * Atomic resolve-pending-deploy + advance-main + update-skills-row.
 *
 * Caller re-reads the manifest from git at `deploy.gitSha` and passes the full
 * set of manifest-derived columns. Without this, approving a pending deploy
 * would only flip `gitSha`/`disabled` while leaving `tier`/`riskTier`/
 * `effects`/`schedule`/`inputs`/`outputs` stale from whatever the row was
 * before the pending-approval insert — so the LLM tool definition and ajv
 * input validator would diverge from the source on disk that just got
 * promoted to main.
 */
export interface ExecuteApproveParams {
  pendingId: string;
  approvedBy: string | null;
  tier: SkillTier;
  riskTier: SkillRiskTier;
  effects: SkillEffects;
  schedule: string | null;
  /** Non-null iff `schedule` is non-null. See {@link InsertSkillParams}. */
  scheduleNextRunAt: Date | null;
  /** sha256 of `requirements.lock` at the approved sha, or null when no deps. */
  lockfileHash: string | null;
  inputs: SkillInputs;
  outputs: SkillIo | null;
  /** Who the schedule runs as once this deploy is live. */
  runAs: SkillRunIdentity;
  applyFilesystem(): Promise<void>;
}

/**
 * Same projection rationale as {@link ExecuteApproveParams}: the rolled-back
 * sha may have a different manifest shape than the current live one
 * (different `inputs` schema, different `effects`, etc.); the skills row has
 * to follow.
 */
export interface ExecuteRollbackParams {
  name: string;
  /**
   * The commit the skill runs from once rolled back: the restoring commit on
   * `main`, or the live sha itself when its files already equal the target's.
   */
  restoringGitSha: string;
  /** The rollback's target, never itself a restoring commit: what the row's `restores_git_sha` records. */
  restoresGitSha: string;
  /**
   * The skill's live sha the caller acted on, checked inside the transaction
   * (`live_version_moved` when it moved); null checks nothing.
   */
  expectedLiveSha: string | null;
  tier: SkillTier;
  riskTier: SkillRiskTier;
  effects: SkillEffects;
  schedule: string | null;
  /** Non-null iff `schedule` is non-null. See {@link InsertSkillParams}. */
  scheduleNextRunAt: Date | null;
  /** sha256 of `requirements.lock` at the target, or null when no deps. */
  lockfileHash: string | null;
  inputs: SkillInputs;
  outputs: SkillIo | null;
  classifierLog: ClassifierLog;
  /** Who the schedule runs as once this deploy is live. */
  runAs: SkillRunIdentity;
  applyFilesystem(): Promise<void>;
}

/**
 * Why a run failed: the `error_kind` and `error` columns. An
 * `output_invalid` error keeps what the skill returned, since its effects
 * happened — null when it returned nothing JSON could carry; no other kind
 * has an output (`chk_skill_runs_outcome`).
 */
export type SkillRunError =
  | { kind: Exclude<SkillRunErrorKind, "output_invalid" | "fire_skipped">; message: string }
  | { kind: "output_invalid"; message: string; output: unknown | null }
  /** A cron fire's skip tombstone: no skill code ran. */
  | { kind: "fire_skipped"; message: string; skipReason: SkillCronSkipReason };

/** The kinds a run that failed before its dispatch records: no skill code ran. */
export type PreDispatchErrorKind = Extract<
  SkillRunErrorKind,
  "runtime_unavailable" | "dependency_unavailable" | "egress_unavailable"
>;

/**
 * What an executed run produced, as `transitionToExecuted` writes it and the
 * `executed` row records it: an output or an error.
 */
export type ExecutedOutcome =
  { kind: "output"; output: unknown | null } | { kind: "error"; error: SkillRunError };

/**
 * A finished run's verdict, one shape per terminal status: the columns
 * `transitionToFinished` writes, and the shape `chk_skill_runs_outcome` pins
 * on the row.
 */
export type SkillRunVerdict =
  { status: "success"; output: unknown | null } | { status: "error"; error: SkillRunError };

/** A cron fire's skip, as the tombstone {@link SkillStore.skipKeyedRun} writes. */
export interface SkipKeyedRunParams {
  skillId: string;
  trigger: SkillRunTrigger;
  inputs: unknown;
  idempotencyKey: string;
  skipReason: SkillCronSkipReason;
  /** What the reason alone doesn't say: the tombstone's `error`. */
  message: string;
  finishedAt: Date;
}

/** Outcome of {@link SkillStore.skipKeyedRun}. */
export type SkipKeyedRun =
  /** The tombstone holds the key: no run can start under it. */
  | { kind: "inserted" }
  /** A run already held the key, in whatever state it is. */
  | { kind: "recovered"; row: SkillRunRow }
  /** The skill row is gone, so its foreign key refuses any run under the key. */
  | { kind: "no_skill" };

/** Outcome of {@link SkillStore.transitionToDispatched}. */
export type DispatchRunTransition =
  | { kind: "dispatched" }
  /** The sweeper finished the run first: the task must not be sent. */
  | { kind: "swept"; row: SkillRunRow };

/** Outcome of {@link SkillStore.transitionToExecuted} and {@link SkillStore.failBeforeDispatch}. */
export type ExecuteRunTransition =
  | { kind: "transitioned" }
  /** The sweeper finished the run first; the payload was not written. */
  | { kind: "swept"; row: SkillRunRow };

/** Outcome of {@link SkillStore.transitionToFinished}. */
export type FinishRunTransition =
  /** By this call; `run` is what the finish may owe a message for. */
  | { kind: "transitioned"; run: Pick<SkillRunRow, "skillId" | "trigger" | "shadow"> }
  | { kind: "already_finished"; row: SkillRunRow };

/**
 * A run in flight past its bound: `started` and never dispatched, or
 * `dispatched` past its `deadline_at` (design/skills-runs.md → Stuck runs).
 */
export interface StuckRun {
  id: string;
  stuckAt: "started" | "dispatched";
  createdAt: Date;
}

/** The bounds past which a run in flight is stuck. */
export interface StuckRunCutoffs {
  /** A `started` row created before it was never dispatched. */
  createdBefore: Date;
  /** A `dispatched` row whose `deadline_at` is before it had no result. */
  deadlineBefore: Date;
}

/** Outcome of {@link SkillStore.sweepRun}. */
export type SweepRunTransition =
  | { kind: "swept" }
  /** The row left the stuck state first: its own transition won. */
  | { kind: "moved_on" };

/** Whether a credential's run is where its class is admitted. */
export type EgressRun =
  | { kind: "missing" }
  | { kind: "not_admitted" }
  | { kind: "admitted"; skillName: string; gitSha: string; shadow: boolean };

/** Outcome of {@link SkillStore.denyPendingDeploy}. */
export type DenyDeployTransition =
  | { kind: "transitioned"; deployId: string }
  | { kind: "not_found" }
  | { kind: "not_pending"; status: SkillDeployStatus };

export interface SkillStore {
  // --- skills ---
  insertSkill(tx: Transaction, params: InsertSkillParams): Promise<SkillRow>;
  getSkillByName(tx: Transaction, name: string): Promise<SkillRow | undefined>;
  getSkillById(tx: Transaction, id: string): Promise<SkillRow | undefined>;
  /** Live (non-disabled) rows, ordered by name for stable tool-list output. */
  listEnabledSkills(tx: Transaction): Promise<readonly SkillRow[]>;
  /**
   * All rows including disabled, ordered by name. Backs the operator-facing
   * `/skills` list where seeing previously-disabled entries is the whole
   * point (you can't `/enable foo` if you've forgotten the name). Tool-list
   * paths still use {@link listEnabledSkills}.
   */
  listAllSkills(tx: Transaction): Promise<readonly SkillRow[]>;
  /**
   * Distinct non-null `lockfile_hash` values across every skill row
   * (enabled or disabled -- disabled skills can re-enable). Backs the
   * `/skill-venvs/` cache reaper: every dir whose name isn't in this set
   * AND is older than the grace window is unreachable and safe to remove.
   */
  listReachableLockfileHashes(tx: Transaction): Promise<ReadonlySet<string>>;
  /**
   * True iff `(skill_id, git_sha)` has a `live` row, or a `rolled_back` row
   * whose `restores_git_sha` has one. Used by `enable` to gate
   * re-activation: a never-approved-then-denied first deploy leaves the
   * skills row at `disabled=true` with the rejected sha; `/enable foo`
   * without this check would smuggle code past the approval gate.
   * A rollback to a target that once had a `live` row passes; one to a
   * target that never did is refused (design/skills-deploy.md → Deploy lifecycle,
   * failure modes).
   */
  hasLiveDeployForSkill(
    tx: Transaction,
    params: { skillId: string; gitSha: string },
  ): Promise<boolean>;
  updateSkillSha(tx: Transaction, params: { id: string; gitSha: string }): Promise<void>;
  /** Disable a skill. A schedule that is not live runs as no one, so its identity clears. */
  disableSkill(tx: Transaction, id: string): Promise<void>;
  /** Enable a skill; a schedule it puts live runs as `runAs`. */
  enableSkill(tx: Transaction, params: { id: string; runAs: SkillRunIdentity }): Promise<void>;

  /**
   * Up to `limit` skills that are not disabled and whose schedule is enabled
   * with `next_run_at <= now`, passing over the ids in `except`, in
   * `next_run_at` order. Locks both rows `FOR NO KEY UPDATE SKIP LOCKED`,
   * so concurrent ticker invocations don't double-pick a row.
   *
   * Caller MUST advance the schedule of every skill it fires in the same
   * transaction (`advanceSchedule`); one left alone is due again on the next
   * tick.
   *
   * Replay-safety: the return value is the ticker's activity result,
   * which Temporal records, so the workflow never re-reads it.
   */
  lockDueScheduledSkills(
    tx: Transaction,
    params: { now: Date; limit: number; except: readonly string[] },
  ): Promise<readonly ScheduledSkill[]>;

  /**
   * Lock a scheduled skill's schedule `FOR UPDATE`: the claims of its fires
   * decide one after another. Undefined when the skill has no schedule.
   */
  lockSkillSchedule(tx: Transaction, skillId: string): Promise<ScheduledSkill | undefined>;

  /** P3.3: atomic register flow — see {@link ExecuteRegisterParams}. */
  executeRegister(tx: Transaction, params: ExecuteRegisterParams): Promise<ExecuteRegisterResult>;
  /** P3.3: atomic approve flow for an `approve`-tier pending deploy. */
  executeApprove(tx: Transaction, params: ExecuteApproveParams): Promise<ExecuteRegisterResult>;
  /**
   * `pending_approval` → `denied` as one conditional UPDATE; `skills` and
   * main are untouched. A zero-row match re-reads the row to tell an
   * unknown id from one already resolved.
   */
  denyPendingDeploy(tx: Transaction, params: { pendingId: string }): Promise<DenyDeployTransition>;
  /**
   * Atomic rollback: points `skills.git_sha` at the restoring commit and
   * inserts a `rolled_back` row recording it, its target and, as
   * `prior_git_sha`, the version it replaced; `applyFilesystem` then moves
   * `main` onto a new restoring commit.
   */
  executeRollback(tx: Transaction, params: ExecuteRollbackParams): Promise<ExecuteRollbackResult>;
  /**
   * The deploy whose version the skill runs: the newest `live` or
   * `rolled_back` row, by when it resolved, at the skills row's sha. Null
   * while the skill is disabled, and for a sha that never went live.
   */
  getCurrentDeployId(tx: Transaction, skillId: string): Promise<string | null>;
  /**
   * The target a `rolled_back` row of skill `name` at `gitSha` restored, or
   * null when no such row exists: a rollback to a restoring commit restores
   * that commit's own target.
   */
  restoredTargetAt(
    tx: Transaction,
    params: { name: string; gitSha: string },
  ): Promise<string | null>;
  /** Whether any deploy row records `gitSha`, the forward rollback's recovery check. */
  hasDeployAt(tx: Transaction, gitSha: string): Promise<boolean>;

  // --- skills_repo_mirror (design/skills.md → Repo location → Mirror state) ---
  /**
   * Insert the singleton `behind`, with no `local_sha`, when it is missing; a
   * present row is left as it is. Either way the row is locked until the
   * transaction ends.
   */
  ensureMirror(tx: Transaction): Promise<void>;
  /** Lock the singleton until the transaction ends; false before it is inserted. */
  lockMirror(tx: Transaction): Promise<boolean>;
  getMirror(tx: Transaction): Promise<SkillsMirrorRow | null>;
  /**
   * A transaction advances `main` to `localSha`: `synced` and `behind` become
   * `behind`; `diverged` stays. A row already at `localSha` is left as it is,
   * so a recovery can repeat it. Written before the `update-ref`, so a
   * conflict on the singleton retries the transaction before `main` moves.
   */
  markMainAdvanced(tx: Transaction, localSha: string): Promise<void>;
  /** A push landed `sha`: `synced` when it is `local_sha`, read here. Returns whether that held. */
  recordMirrorLanded(tx: Transaction, sha: string): Promise<boolean>;
  /** A push failed unreachable, on auth or on time: `behind` keeps, recording why. */
  recordMirrorFailed(
    tx: Transaction,
    failure: Exclude<SkillsMirrorFailure, "rejected">,
  ): Promise<void>;
  /** A push was rejected by a remote `main` local `main` does not descend from: `behind` → `diverged`. Returns whether it entered. */
  recordMirrorDiverged(tx: Transaction): Promise<boolean>;
  /**
   * The remote's `main` is again an ancestor of `localSha`: `diverged` →
   * `behind`, when `local_sha` is still `localSha`, read here. Returns whether
   * that held.
   */
  recordMirrorBehind(tx: Transaction, localSha: string): Promise<boolean>;

  // --- skills_repo_layout ---
  /** The recorded layout commit (design/skills.md → Per-skill structure), or null before one is. */
  getLayoutCommitSha(tx: Transaction): Promise<string | null>;
  /** Record the layout commit, the singleton row; returns the sha the row holds. */
  recordLayoutCommit(tx: Transaction, layoutCommitSha: string): Promise<string>;
  /**
   * Drop the recorded layout commit, so the layout move runs again: after an
   * adopt replaced the bare layout commit, or when the recorded one is stale.
   */
  forgetLayoutCommit(tx: Transaction): Promise<void>;

  // --- skill_deploys ---
  insertDeploy(tx: Transaction, params: InsertDeployParams): Promise<SkillDeployRow>;
  /** Returns the single pending-approval deploy for a skill, or null. */
  getPendingDeploy(tx: Transaction, skillId: string): Promise<SkillDeployRow | undefined>;
  /** Returns the deploy row by id, or null. */
  getDeployById(tx: Transaction, id: string): Promise<SkillDeployRow | undefined>;
  /**
   * The schemas the skill's latest deploy of `gitSha` that went live (a `live`
   * or `rolled_back` row) recorded, or null when none recorded any.
   */
  liveDeploySchemas(
    tx: Transaction,
    params: { name: string; gitSha: string },
  ): Promise<SkillSchemas | null>;
  /** Every deploy awaiting approval, oldest first. Backs the listings' pending column. */
  listPendingDeploys(tx: Transaction): Promise<readonly SkillDeployRow[]>;

  // --- skill_runs ---
  insertRun(tx: Transaction, params: InsertRunParams): Promise<SkillRunRow>;
  getRun(tx: Transaction, id: string): Promise<SkillRunRow | undefined>;
  getRunByIdempotencyKey(tx: Transaction, idempotencyKey: string): Promise<SkillRunRow | undefined>;

  /**
   * Race-safe lookup-or-create for a keyed run. Used by `runner.invoke`
   * when an idempotency key is supplied:
   *
   *   - `kind: 'new'` — the row didn't exist; we just inserted it in
   *     `recovery_point='started'`. Caller proceeds with execute.
   *   - `kind: 'recovered'` — the row existed (either a prior attempt
   *     that crashed, or a successful run being replayed). Caller
   *     branches on `row.recoveryPoint`.
   */
  startOrRecoverRun(
    tx: Transaction,
    params: NewRunParams & { idempotencyKey: string },
  ): Promise<{ kind: "new" | "recovered"; row: SkillRunRow }>;

  /**
   * Fence a skipped cron fire's key: insert a `finished` `fire_skipped` error
   * row under it, through the keyed insert {@link startOrRecoverRun} uses, so
   * an attempt that reaches `startOrRecoverRun` later replays the skip
   * instead of running. A row the key already holds is recovered untouched.
   */
  skipKeyedRun(tx: Transaction, params: SkipKeyedRunParams): Promise<SkipKeyedRun>;

  /**
   * Atomic transition `started → dispatched`, writing `deadline_at`; a
   * runtime takes it immediately before sending the task. `swept` when the
   * sweeper finished the row first; any other state is a bug and throws.
   */
  transitionToDispatched(
    tx: Transaction,
    params: { id: string; deadlineAt: Date },
  ): Promise<DispatchRunTransition>;

  /**
   * Atomic transition `dispatched → executed`. Writes the executed payload —
   * the worker's outcome, `resource_usage` and `finished_at` — in the same
   * UPDATE that advances `recovery_point`. `swept` when the sweeper finished
   * the row first; any other state is a bug and throws.
   */
  transitionToExecuted(
    tx: Transaction,
    params: {
      id: string;
      outcome: ExecutedOutcome;
      resourceUsage: SkillRunResourceUsage;
      finishedAt: Date;
    },
  ): Promise<ExecuteRunTransition>;

  /**
   * Atomic transition `started → executed` for a run that failed before
   * its dispatch, so no skill code ran: an error in a pausing kind. `swept`
   * as for {@link transitionToExecuted}.
   */
  failBeforeDispatch(
    tx: Transaction,
    params: {
      id: string;
      error: { kind: PreDispatchErrorKind; message: string };
      resourceUsage: SkillRunResourceUsage;
      finishedAt: Date;
    },
  ): Promise<ExecuteRunTransition>;

  /** Runs in flight past their bound, oldest first. */
  listStuckRuns(
    tx: Transaction,
    params: { cutoffs: StuckRunCutoffs; limit: number },
  ): Promise<readonly StuckRun[]>;

  /**
   * Finish a stuck run as an error: `host_lost` from `started`,
   * `result_lost` from `dispatched`, guarded on that recovery point and the
   * cutoff it passed. `moved_on` when the row left it first.
   */
  sweepRun(
    tx: Transaction,
    params: {
      run: StuckRun;
      cutoffs: StuckRunCutoffs;
      message: string;
      resourceUsage: SkillRunResourceUsage;
      finishedAt: Date;
    },
  ): Promise<SweepRunTransition>;

  /**
   * Atomic transition `executed → finished`. Writes the verdict — the
   * terminal `status` the execute step doesn't have, since output validation
   * runs after it, with the output a `success` keeps or the reason an
   * `error` records — and flips `recovery_point` to `finished`.
   *
   * Two keyed retries that both recovered the row at `executed` race here;
   * the loser gets `already_finished` with the row the winner settled. A row
   * that is missing or not yet `executed` is a bug and throws.
   */
  transitionToFinished(
    tx: Transaction,
    params: { id: string; verdict: SkillRunVerdict },
  ): Promise<FinishRunTransition>;

  /**
   * The run a credential names, admitted for `run` while it is `dispatched`
   * and before its deadline, and for `populate` while it is `started` and
   * younger than {@link STARTED_RUN_BOUND_MS}, by the database's clock.
   */
  getEgressRun(
    tx: Transaction,
    subject: { class: "run" | "populate"; runId: string },
  ): Promise<EgressRun>;

  // --- skill_context_calls ---
  recordContextCall(tx: Transaction, params: RecordContextCallParams): Promise<void>;
  listContextCallsForRun(tx: Transaction, runId: string): Promise<readonly SkillContextCallRow[]>;
}

/** The columns a run's outcome occupies. */
interface OutcomeColumns {
  output: unknown | null;
  error: string | null;
  errorKind: SkillRunErrorKind | null;
  skipReason: SkillCronSkipReason | null;
}

/**
 * A run stuck at `point` past its cutoff: `started` and created before
 * `createdBefore`, or `dispatched` with a `deadline_at` before
 * `deadlineBefore`. The listing and the sweep's guard share it.
 */
function stuckAt(point: StuckRun["stuckAt"], cutoffs: StuckRunCutoffs): SQL | undefined {
  return match(point)
    .with("started", () =>
      and(eq(skillRuns.recoveryPoint, "started"), lt(skillRuns.createdAt, cutoffs.createdBefore)),
    )
    .with("dispatched", () =>
      and(
        eq(skillRuns.recoveryPoint, "dispatched"),
        lt(skillRuns.deadlineAt, cutoffs.deadlineBefore),
      ),
    )
    .exhaustive();
}

/** A run error's columns: only an `output_invalid` keeps an output. */
function errorColumns(error: SkillRunError): OutcomeColumns {
  const columns = { error: error.message, errorKind: error.kind };
  return match(error)
    .returnType<OutcomeColumns>()
    .with({ kind: "output_invalid" }, ({ output }) => ({ ...columns, output, skipReason: null }))
    .with({ kind: "fire_skipped" }, ({ skipReason }) => ({ ...columns, output: null, skipReason }))
    .with({ kind: P.not(P.union("output_invalid", "fire_skipped")) }, () => ({
      ...columns,
      output: null,
      skipReason: null,
    }))
    .exhaustive();
}

/**
 * The columns every insert writes. `shadow` has no default, so it is written
 * here: a run started through these inserts runs live (design/skills-authoring.md →
 * Risk tiers without a human, for the shadow fire).
 */
function newRunColumns(params: NewRunParams) {
  return {
    skillId: params.skillId,
    trigger: params.trigger,
    inputs: params.inputs,
    status: "running" as const,
    gitSha: params.gitSha,
    runAsUserId: params.runAs.userId,
    runAsProfileId: params.runAs.profileId,
    shadow: false,
  };
}

/** A skill's columns, with those of the schedule it points at. */
const SKILL_COLUMNS = {
  ...getTableColumns(skills),
  schedule: schedules.cron,
  nextRunAt: schedules.nextRunAt,
  lastFiredAt: schedules.lastRunAt,
};

/** Every skill, with its schedule when it has one. */
function selectSkills(tx: Transaction) {
  return tx
    .select(SKILL_COLUMNS)
    .from(skills)
    .leftJoin(schedules, eq(schedules.id, skills.scheduleId));
}

/** Every scheduled skill. */
function selectScheduledSkills(tx: Transaction) {
  return tx
    .select({ skill: SKILL_COLUMNS, schedule: schedules })
    .from(skills)
    .innerJoin(schedules, eq(schedules.id, skills.scheduleId));
}

type ScheduledSkillRow = Awaited<ReturnType<typeof selectScheduledSkills>>[number];

function rowToScheduledSkill({ skill, schedule }: ScheduledSkillRow): ScheduledSkill {
  const { id, cron, nextRunAt, lastRunAt, lastDispatchedFor, lateness } = schedule;
  // `scheduleSkill` writes a recurring row, whose cron `chk_schedules_cron` requires.
  if (cron === null) throw new Error(`skill ${skill.id}: its schedule ${id} has no cron`);
  return { skill, schedule: { id, cron, nextRunAt, lastRunAt, lastDispatchedFor, lateness } };
}

/** The version a deploy puts live, as its manifest declares it. */
type LiveVersion = Pick<
  ExecuteApproveParams,
  | "tier"
  | "riskTier"
  | "effects"
  | "schedule"
  | "scheduleNextRunAt"
  | "lockfileHash"
  | "inputs"
  | "outputs"
  | "runAs"
>;

/** What a deploy says of when its skill runs. */
interface DeployedSchedule {
  schedule: string | null;
  scheduleNextRunAt: Date | null;
}

/**
 * Write the schedule a deploy gives its skill, in place where the skill has
 * one, so its fires and its highest dispatched slot stay. Resolves to the id
 * the skill's row takes. A schedule the deploy drops is locked here and
 * deleted by {@link dropSchedule}, once no skill points at it.
 */
async function scheduleSkill(
  tx: Transaction,
  current: string | null,
  { schedule, scheduleNextRunAt }: DeployedSchedule,
): Promise<string | null> {
  if (schedule === null || scheduleNextRunAt === null) {
    if (current !== null) {
      // Before the skill's row, as a claim takes the two.
      await tx
        .select({ id: schedules.id })
        .from(schedules)
        .where(eq(schedules.id, current))
        .for("update");
    }
    return null;
  }
  if (current !== null) {
    await tx
      .update(schedules)
      .set({ cron: schedule, nextRunAt: scheduleNextRunAt, enabled: true })
      .where(eq(schedules.id, current));
    return current;
  }
  const inserted = await tx
    .insert(schedules)
    .values({
      kind: "recurring",
      cron: schedule,
      timezone: null,
      nextRunAt: scheduleNextRunAt,
      enabled: true,
      lateness: { kind: "next_occurrence" },
    })
    .returning({ id: schedules.id });
  return single(inserted).id;
}

/** Delete the schedule a deploy dropped, with its fires. */
async function dropSchedule(tx: Transaction, id: string): Promise<void> {
  await tx.delete(schedules).where(eq(schedules.id, id));
}

export class DrizzleSkillStore implements SkillStore {
  // --- skills ---

  async insertSkill(tx: Transaction, params: InsertSkillParams): Promise<SkillRow> {
    assertScheduleInvariant(params.schedule, params.scheduleNextRunAt);
    if ((params.schedule === null) !== (params.scheduleRunAs === null)) {
      throw new TypeError("schedule and scheduleRunAs must agree on null-ness");
    }
    const inserted = single(
      await tx
        .insert(skills)
        .values({
          name: params.name,
          tier: params.tier,
          riskTier: params.riskTier,
          effects: params.effects,
          scheduleId: await scheduleSkill(tx, null, params),
          runAsUserId: params.scheduleRunAs?.userId ?? null,
          runAsProfileId: params.scheduleRunAs?.profileId ?? null,
          gitSha: params.gitSha,
          lockfileHash: params.lockfileHash,
          inputs: params.inputs,
          outputs: params.outputs,
        })
        .returning({ id: skills.id }),
    );
    return single(await selectSkills(tx).where(eq(skills.id, inserted.id)));
  }

  async getSkillByName(tx: Transaction, name: string): Promise<SkillRow | undefined> {
    const rows = await selectSkills(tx).where(eq(skills.name, name)).limit(1);
    return rows[0];
  }

  async getSkillById(tx: Transaction, id: string): Promise<SkillRow | undefined> {
    const rows = await selectSkills(tx).where(eq(skills.id, id)).limit(1);
    return rows[0];
  }

  async listEnabledSkills(tx: Transaction): Promise<readonly SkillRow[]> {
    return selectSkills(tx).where(eq(skills.disabled, false)).orderBy(asc(skills.name));
  }

  async listAllSkills(tx: Transaction): Promise<readonly SkillRow[]> {
    return selectSkills(tx).orderBy(asc(skills.name));
  }

  async listReachableLockfileHashes(tx: Transaction): Promise<ReadonlySet<string>> {
    const rows = await tx
      .selectDistinct({ lockfileHash: skills.lockfileHash })
      .from(skills)
      .where(isNotNull(skills.lockfileHash));
    return new Set(rows.map((r) => r.lockfileHash).filter((h) => h !== null));
  }

  async hasLiveDeployForSkill(
    tx: Transaction,
    params: { skillId: string; gitSha: string },
  ): Promise<boolean> {
    const restored = await tx
      .select({ restoresGitSha: skillDeploys.restoresGitSha })
      .from(skillDeploys)
      .where(
        and(
          eq(skillDeploys.skillId, params.skillId),
          eq(skillDeploys.gitSha, params.gitSha),
          eq(skillDeploys.status, "rolled_back"),
        ),
      );
    const shas = [
      params.gitSha,
      ...restored.flatMap((r) => (r.restoresGitSha === null ? [] : [r.restoresGitSha])),
    ];
    const live = await tx
      .select({ id: skillDeploys.id })
      .from(skillDeploys)
      .where(
        and(
          eq(skillDeploys.skillId, params.skillId),
          inArray(skillDeploys.gitSha, shas),
          eq(skillDeploys.status, "live"),
        ),
      )
      .limit(1);
    return live.length > 0;
  }

  /**
   * Whether the version `(skill_id, git_sha)` was ever current: a `live` row,
   * or a `rolled_back` one (the owner put that code live). The `prior_git_sha`
   * a register or rollback records is the current version only when it was.
   */
  async #versionWentLive(tx: Transaction, params: { skillId: string; gitSha: string }) {
    const rows = await tx
      .select({ id: skillDeploys.id })
      .from(skillDeploys)
      .where(
        and(
          eq(skillDeploys.skillId, params.skillId),
          eq(skillDeploys.gitSha, params.gitSha),
          inArray(skillDeploys.status, ["live", "rolled_back"]),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async updateSkillSha(tx: Transaction, params: { id: string; gitSha: string }): Promise<void> {
    await tx.update(skills).set({ gitSha: params.gitSha }).where(eq(skills.id, params.id));
  }

  async disableSkill(tx: Transaction, id: string): Promise<void> {
    await tx
      .update(skills)
      .set({ disabled: true, runAsUserId: null, runAsProfileId: null })
      .where(eq(skills.id, id));
  }

  async enableSkill(
    tx: Transaction,
    params: { id: string; runAs: SkillRunIdentity },
  ): Promise<void> {
    const rows = await tx
      .select({ scheduleId: skills.scheduleId })
      .from(skills)
      .where(eq(skills.id, params.id))
      .limit(1);
    const row = rows[0];
    if (!row) return;
    await tx
      .update(skills)
      .set({ disabled: false, ...runAsColumns(row.scheduleId, params.runAs) })
      .where(eq(skills.id, params.id));
  }

  async lockDueScheduledSkills(
    tx: Transaction,
    params: { now: Date; limit: number; except: readonly string[] },
  ): Promise<readonly ScheduledSkill[]> {
    const rows = await selectScheduledSkills(tx)
      .where(
        and(
          eq(skills.disabled, false),
          eq(schedules.enabled, true),
          lte(schedules.nextRunAt, params.now),
          notInArray(skills.id, [...params.except]),
        ),
      )
      .orderBy(asc(schedules.nextRunAt))
      .limit(params.limit)
      // The skill's row too, so one being disabled keeps its slot; not against a run's foreign key.
      .for("no key update", { of: [schedules, skills], skipLocked: true });
    return rows.map(rowToScheduledSkill);
  }

  async lockSkillSchedule(tx: Transaction, skillId: string): Promise<ScheduledSkill | undefined> {
    const [row] = await selectScheduledSkills(tx)
      .where(eq(skills.id, skillId))
      .for("update", { of: schedules });
    if (row === undefined) return undefined;
    // A disable writes the skill's row alone: one committed since the snapshot raises 40001 here.
    await tx.select({ id: skills.id }).from(skills).where(eq(skills.id, skillId)).for("share");
    return rowToScheduledSkill(row);
  }

  /** Put a deploy's version live on its skill's row, with the schedule it declares. */
  async #putLive(
    tx: Transaction,
    existing: SkillRow,
    gitSha: string,
    params: LiveVersion,
  ): Promise<SkillRow> {
    const scheduleId = await scheduleSkill(tx, existing.scheduleId, params);
    await tx
      .update(skills)
      .set({
        tier: params.tier,
        riskTier: params.riskTier,
        effects: params.effects,
        scheduleId,
        ...runAsColumns(params.schedule, params.runAs),
        gitSha,
        lockfileHash: params.lockfileHash,
        inputs: params.inputs,
        outputs: params.outputs,
        disabled: false,
      })
      .where(eq(skills.id, existing.id));
    if (existing.scheduleId !== null && scheduleId === null) {
      await dropSchedule(tx, existing.scheduleId);
    }
    return single(await selectSkills(tx).where(eq(skills.id, existing.id)));
  }

  async executeRegister(
    tx: Transaction,
    params: ExecuteRegisterParams,
  ): Promise<ExecuteRegisterResult> {
    assertScheduleInvariant(params.schedule, params.scheduleNextRunAt);
    // Serialize concurrent registers on the same skill name. Released at
    // tx commit/rollback.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`skill_register:${params.name}`})::bigint)`,
    );

    const existingRows = await selectSkills(tx).where(eq(skills.name, params.name)).limit(1);
    const existing = existingRows[0];

    // No-op: branch tip already matches main AND the row is currently live.
    // The `!disabled` guard handles the deny-then-re-register case: a denied
    // pending-approval register leaves the skills row at branchTipSha but
    // disabled=true; without this check the user re-running register against
    // the same branch would get "nothing to deploy" while the skill stayed
    // dark.
    if (existing && existing.gitSha === params.branchTipSha && !existing.disabled) {
      return { kind: "no_op", skill: existing } as const;
    }

    // Pending-approval guard: refuse to start a new register while one is
    // already waiting for human approval. Caller must approve or deny first.
    if (existing) {
      const pendingRows = await tx
        .select()
        .from(skillDeploys)
        .where(
          and(eq(skillDeploys.skillId, existing.id), eq(skillDeploys.status, "pending_approval")),
        )
        .limit(1);
      if (pendingRows.length > 0) {
        return {
          kind: "rejected" as const,
          reason: "pending_deploy_exists: approve or deny the pending deploy first",
        };
      }
    }

    const goesLive = params.riskTier !== "approve";
    const deployStatus: SkillDeployStatus = goesLive ? "live" : "pending_approval";
    // The live version this deploy replaces. A skills row whose sha never
    // went live (a denied or pending first deploy) is no prior version.
    const priorGitSha =
      existing &&
      (await this.#versionWentLive(tx, { skillId: existing.id, gitSha: existing.gitSha }))
        ? existing.gitSha
        : null;

    // Ordering: DB writes FIRST, applyFilesystem LAST. If any DB write
    // fails, the tx rolls back before main moves; if applyFilesystem
    // fails, the tx still rolls back (we throw out of the callback). The
    // only remaining inconsistency window is "tx commit fails after
    // applyFilesystem succeeded" — narrower than "any DB write after FS
    // succeeds fails", which is what the previous FS-then-DB ordering
    // exposed. Documented on ExecuteRegisterParams.applyFilesystem.
    //
    // Pending-approval semantics for an existing skill:
    // - The currently-live skill (at existing.gitSha) STAYS LIVE during
    //   the approval window. Pending deploys live entirely on
    //   skill_deploys; the skills row is the projection of `main`, not of
    //   "what someone wants to deploy."
    // - Without this rule, queuing an approve-tier upgrade for a
    //   currently-notify skill would disable the live version for the
    //   duration of the approval — and forever if the deploy is denied
    //   (denyPendingDeploy doesn't reset the row).
    let skillRow: SkillRow;
    if (existing) {
      if (goesLive) {
        skillRow = await this.#putLive(tx, existing, params.branchTipSha, params);
      } else {
        // Pending-approval re-deploy on a live skill — leave the existing
        // row untouched. The pending state lives on skill_deploys.
        skillRow = existing;
      }
    } else {
      // First-ever deploy for this name. Pending-approval deploys still
      // get a row (the skill_deploys row needs a skill_id FK target) but
      // it stays disabled — there's no prior live version to preserve.
      // approveDeploy flips disabled=false when the human signs off.
      const insertedRows = await tx
        .insert(skills)
        .values({
          name: params.name,
          tier: params.tier,
          riskTier: params.riskTier,
          effects: params.effects,
          scheduleId: await scheduleSkill(tx, null, params),
          ...runAsColumns(params.schedule, goesLive ? params.runAs : null),
          gitSha: params.branchTipSha,
          lockfileHash: params.lockfileHash,
          inputs: params.inputs,
          outputs: params.outputs,
          disabled: !goesLive,
        })
        .returning({ id: skills.id });
      skillRow = single(await selectSkills(tx).where(eq(skills.id, single(insertedRows).id)));
    }

    const deployRows = await tx
      .insert(skillDeploys)
      .values({
        skillId: skillRow.id,
        gitSha: params.branchTipSha,
        reviewedGitSha: params.branchTipSha,
        priorGitSha,
        riskTier: params.riskTier,
        status: deployStatus,
        classifierLog: params.classifierLog,
        schemas: { inputs: params.inputs, outputs: params.outputs },
        ...(goesLive && { resolvedAt: new Date() }),
      })
      .returning();
    const deploy = single(deployRows);

    if (goesLive) {
      await params.applyFilesystem();
    }

    return goesLive
      ? ({ kind: "live", skill: skillRow, deploy } as const)
      : ({ kind: "pending_approval", skill: skillRow, deploy } as const);
  }

  async executeApprove(
    tx: Transaction,
    params: ExecuteApproveParams,
  ): Promise<ExecuteRegisterResult> {
    assertScheduleInvariant(params.schedule, params.scheduleNextRunAt);
    const deployRows = await tx
      .select()
      .from(skillDeploys)
      .where(eq(skillDeploys.id, params.pendingId))
      .limit(1);
    const deploy = deployRows[0];
    if (!deploy) {
      return { kind: "rejected", reason: "deploy_not_found" } as const;
    }
    // A row this snapshot already shows resolved is refused before the
    // advisory lock, so a second tap on a live deploy does not queue behind
    // an in-flight register's update-ref.
    if (deploy.status !== "pending_approval") {
      return {
        kind: "rejected",
        reason: `deploy_not_pending: status is '${deploy.status}'`,
      } as const;
    }

    const skillRows = await selectSkills(tx).where(eq(skills.id, deploy.skillId)).limit(1);
    const skill = skillRows[0];
    if (!skill) {
      return { kind: "rejected", reason: "skill_not_found" } as const;
    }
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`skill_register:${skill.name}`})::bigint)`,
    );

    // The transition is the transaction's first write: `pending_approval` →
    // `live` as one conditional UPDATE. A resolution committed after this
    // snapshot raises `40001` here under REPEATABLE READ, and the transactor
    // retries from a fresh snapshot, which the check above refuses. The
    // zero-row match below is hardening for a path REPEATABLE READ does not
    // reach: nothing precedes it, so returning the rejection commits nothing.
    const resolvedDeployRows = await tx
      .update(skillDeploys)
      .set({
        status: "live",
        approvedBy: params.approvedBy,
        resolvedAt: new Date(),
      })
      .where(
        and(eq(skillDeploys.id, params.pendingId), eq(skillDeploys.status, "pending_approval")),
      )
      .returning();
    const resolvedDeploy = resolvedDeployRows[0];
    if (!resolvedDeploy) {
      // Under REPEATABLE READ only a write in this same transaction reaches
      // this branch (a committed concurrent resolution raises `40001` at the
      // UPDATE instead), and the re-read names what that write set; under
      // READ COMMITTED the UPDATE re-evaluates its WHERE after a lock wait,
      // and the re-read names what it saw.
      const current = await tx
        .select({ status: skillDeploys.status })
        .from(skillDeploys)
        .where(eq(skillDeploys.id, params.pendingId))
        .limit(1);
      return {
        kind: "rejected",
        reason: `deploy_not_pending: status is '${single(current).status}'`,
      } as const;
    }

    // Project the full manifest into the skills row alongside gitSha +
    // disabled. Approving an `approve`-tier deploy promotes the source on
    // disk to live; without copying the manifest-derived columns over, the
    // stored row would drift from what's actually at deploy.gitSha (e.g.
    // `inputs` schema would still match the prior live commit, not the
    // approved one).
    //
    // Ordering matches executeRegister: DB writes first, applyFilesystem
    // last. See the comment in executeRegister.
    const updatedSkill = await this.#putLive(tx, skill, deploy.gitSha, params);

    await params.applyFilesystem();

    return { kind: "live", skill: updatedSkill, deploy: resolvedDeploy };
  }

  async denyPendingDeploy(
    tx: Transaction,
    params: { pendingId: string },
  ): Promise<DenyDeployTransition> {
    const denied = await tx
      .update(skillDeploys)
      .set({ status: "denied", resolvedAt: new Date() })
      .where(
        and(eq(skillDeploys.id, params.pendingId), eq(skillDeploys.status, "pending_approval")),
      )
      .returning({ id: skillDeploys.id });
    if (denied[0]) return { kind: "transitioned", deployId: denied[0].id };

    const current = await tx
      .select({ status: skillDeploys.status })
      .from(skillDeploys)
      .where(eq(skillDeploys.id, params.pendingId))
      .limit(1);
    const row = current[0];
    return row ? { kind: "not_pending", status: row.status } : { kind: "not_found" };
  }

  async executeRollback(
    tx: Transaction,
    params: ExecuteRollbackParams,
  ): Promise<ExecuteRollbackResult> {
    assertScheduleInvariant(params.schedule, params.scheduleNextRunAt);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`skill_register:${params.name}`})::bigint)`,
    );

    const skillRows = await selectSkills(tx).where(eq(skills.name, params.name)).limit(1);
    const skillRowRaw = skillRows[0];
    if (!skillRowRaw) {
      return { kind: "rejected", reason: "skill_not_found" } as const;
    }
    const existing = skillRowRaw;
    // A deploy committed after this snapshot also updated the row, so the
    // UPDATE below raises 40001 and the retry reads it here.
    if (params.expectedLiveSha !== null && existing.gitSha !== params.expectedLiveSha) {
      return { kind: "live_version_moved" } as const;
    }
    if (existing.gitSha === params.restoringGitSha && !existing.disabled) {
      return { kind: "no_op", skill: existing } as const;
    }

    // Project the full manifest from the rolled-back sha. Same rationale
    // as executeApprove — the prior code likely had a different `inputs`
    // schema / different declared effects, and the row has to follow.
    // DB-first ordering matches executeRegister.
    const updated = await this.#putLive(tx, existing, params.restoringGitSha, params);

    const deployRows = await tx
      .insert(skillDeploys)
      .values({
        skillId: existing.id,
        gitSha: params.restoringGitSha,
        reviewedGitSha: params.restoringGitSha,
        restoresGitSha: params.restoresGitSha,
        priorGitSha: (await this.#versionWentLive(tx, {
          skillId: existing.id,
          gitSha: existing.gitSha,
        }))
          ? existing.gitSha
          : null,
        riskTier: params.classifierLog.risk_tier,
        status: "rolled_back",
        classifierLog: params.classifierLog,
        schemas: { inputs: params.inputs, outputs: params.outputs },
        resolvedAt: new Date(),
      })
      .returning();
    const deploy = single(deployRows);

    await params.applyFilesystem();

    return { kind: "live", skill: updated, deploy };
  }

  // --- skill_deploys ---

  async insertDeploy(tx: Transaction, params: InsertDeployParams): Promise<SkillDeployRow> {
    return single(
      await tx
        .insert(skillDeploys)
        .values({
          skillId: params.skillId,
          gitSha: params.gitSha,
          reviewedGitSha: params.gitSha,
          priorGitSha: params.priorGitSha,
          riskTier: params.riskTier,
          status: params.status,
          classifierLog: params.classifierLog,
          schemas: params.schemas,
          resolvedAt: params.resolvedAt,
        })
        .returning(),
    );
  }

  async getPendingDeploy(tx: Transaction, skillId: string): Promise<SkillDeployRow | undefined> {
    const rows = await tx
      .select()
      .from(skillDeploys)
      .where(and(eq(skillDeploys.skillId, skillId), eq(skillDeploys.status, "pending_approval")))
      .limit(1);
    return rows[0];
  }

  async getDeployById(tx: Transaction, id: string): Promise<SkillDeployRow | undefined> {
    const rows = await tx.select().from(skillDeploys).where(eq(skillDeploys.id, id)).limit(1);
    return rows[0];
  }

  async getCurrentDeployId(tx: Transaction, skillId: string): Promise<string | null> {
    const rows = await tx
      .select({ id: skillDeploys.id })
      .from(skillDeploys)
      .innerJoin(
        skills,
        and(eq(skills.id, skillDeploys.skillId), eq(skills.gitSha, skillDeploys.gitSha)),
      )
      .where(
        and(
          eq(skills.id, skillId),
          eq(skills.disabled, false),
          inArray(skillDeploys.status, ["live", "rolled_back"]),
        ),
      )
      .orderBy(desc(skillDeploys.resolvedAt), desc(skillDeploys.id))
      .limit(1);
    return rows[0]?.id ?? null;
  }

  async liveDeploySchemas(
    tx: Transaction,
    params: { name: string; gitSha: string },
  ): Promise<SkillSchemas | null> {
    const rows = await tx
      .select({ schemas: skillDeploys.schemas })
      .from(skillDeploys)
      .innerJoin(skills, eq(skills.id, skillDeploys.skillId))
      .where(
        and(
          eq(skills.name, params.name),
          eq(skillDeploys.gitSha, params.gitSha),
          inArray(skillDeploys.status, ["live", "rolled_back"]),
          isNotNull(skillDeploys.schemas),
        ),
      )
      .orderBy(desc(skillDeploys.createdAt), desc(skillDeploys.id))
      .limit(1);
    return rows[0]?.schemas ?? null;
  }

  async restoredTargetAt(
    tx: Transaction,
    params: { name: string; gitSha: string },
  ): Promise<string | null> {
    const rows = await tx
      .select({ restoresGitSha: skillDeploys.restoresGitSha })
      .from(skillDeploys)
      .innerJoin(skills, eq(skills.id, skillDeploys.skillId))
      .where(
        and(
          eq(skills.name, params.name),
          eq(skillDeploys.gitSha, params.gitSha),
          eq(skillDeploys.status, "rolled_back"),
        ),
      )
      .orderBy(desc(skillDeploys.createdAt), desc(skillDeploys.id))
      .limit(1);
    return rows[0]?.restoresGitSha ?? null;
  }

  async hasDeployAt(tx: Transaction, gitSha: string): Promise<boolean> {
    const rows = await tx
      .select({ id: skillDeploys.id })
      .from(skillDeploys)
      .where(eq(skillDeploys.gitSha, gitSha))
      .limit(1);
    return rows.length > 0;
  }

  async getLayoutCommitSha(tx: Transaction): Promise<string | null> {
    const rows = await tx
      .select({ layoutCommitSha: skillsRepoLayout.layoutCommitSha })
      .from(skillsRepoLayout)
      .limit(1);
    return rows[0]?.layoutCommitSha ?? null;
  }

  async recordLayoutCommit(tx: Transaction, layoutCommitSha: string): Promise<string> {
    // A row committed after this transaction's snapshot raises 40001 in the
    // conflict arm, which the transactor retries; a row the snapshot sees is
    // returned unchanged.
    const rows = await tx
      .insert(skillsRepoLayout)
      .values({ singleton: true, layoutCommitSha })
      .onConflictDoUpdate({ target: skillsRepoLayout.singleton, set: { singleton: true } })
      .returning({ layoutCommitSha: skillsRepoLayout.layoutCommitSha });
    return single(rows).layoutCommitSha;
  }

  async forgetLayoutCommit(tx: Transaction): Promise<void> {
    await tx.delete(skillsRepoLayout);
  }

  async ensureMirror(tx: Transaction): Promise<void> {
    await tx
      .insert(skillsRepoMirror)
      .values({ singleton: true, status: "behind", localSha: null })
      .onConflictDoUpdate({ target: skillsRepoMirror.singleton, set: { singleton: true } });
  }

  async lockMirror(tx: Transaction): Promise<boolean> {
    const rows = await tx
      .select({ id: skillsRepoMirror.id })
      .from(skillsRepoMirror)
      .limit(1)
      .for("update");
    return rows.length > 0;
  }

  async getMirror(tx: Transaction): Promise<SkillsMirrorRow | null> {
    const rows = await tx
      .select({
        status: skillsRepoMirror.status,
        localSha: skillsRepoMirror.localSha,
        pushedSha: skillsRepoMirror.pushedSha,
        lastFailure: skillsRepoMirror.lastFailure,
      })
      .from(skillsRepoMirror)
      .limit(1);
    return rows[0] ?? null;
  }

  async markMainAdvanced(tx: Transaction, localSha: string): Promise<void> {
    const moved = or(isNull(skillsRepoMirror.localSha), ne(skillsRepoMirror.localSha, localSha));
    await tx
      .update(skillsRepoMirror)
      .set({ localSha })
      .where(and(moved, eq(skillsRepoMirror.status, "diverged")));
    await tx
      .update(skillsRepoMirror)
      .set({ localSha, status: "behind" })
      .where(and(moved, inArray(skillsRepoMirror.status, ["synced", "behind"])));
  }

  async recordMirrorLanded(tx: Transaction, sha: string): Promise<boolean> {
    const rows = await tx
      .update(skillsRepoMirror)
      .set({ status: "synced", pushedSha: sha, lastFailure: null })
      .where(eq(skillsRepoMirror.localSha, sha))
      .returning({ id: skillsRepoMirror.id });
    return rows.length > 0;
  }

  async recordMirrorFailed(
    tx: Transaction,
    failure: Exclude<SkillsMirrorFailure, "rejected">,
  ): Promise<void> {
    await tx
      .update(skillsRepoMirror)
      .set({ lastFailure: failure })
      .where(eq(skillsRepoMirror.status, "behind"));
  }

  async recordMirrorDiverged(tx: Transaction): Promise<boolean> {
    const rows = await tx
      .update(skillsRepoMirror)
      .set({ status: "diverged", lastFailure: "rejected" })
      .where(eq(skillsRepoMirror.status, "behind"))
      .returning({ id: skillsRepoMirror.id });
    return rows.length > 0;
  }

  async recordMirrorBehind(tx: Transaction, localSha: string): Promise<boolean> {
    const rows = await tx
      .update(skillsRepoMirror)
      .set({ status: "behind", lastFailure: null })
      .where(and(eq(skillsRepoMirror.status, "diverged"), eq(skillsRepoMirror.localSha, localSha)))
      .returning({ id: skillsRepoMirror.id });
    return rows.length > 0;
  }

  async listPendingDeploys(tx: Transaction): Promise<readonly SkillDeployRow[]> {
    return tx
      .select()
      .from(skillDeploys)
      .where(eq(skillDeploys.status, "pending_approval"))
      .orderBy(asc(skillDeploys.createdAt), asc(skillDeploys.id));
  }

  // --- skill_runs ---

  async insertRun(tx: Transaction, params: InsertRunParams): Promise<SkillRunRow> {
    if (params.inputs === null || params.inputs === undefined) {
      // skill_runs.inputs is NOT NULL by design — callers must materialize
      // an empty object rather than relying on null/undefined coercion.
      throw new Error("insertRun: inputs must not be null/undefined");
    }
    return single(
      await tx
        .insert(skillRuns)
        .values({
          ...newRunColumns(params),
          ...(params.idempotencyKey !== undefined && {
            idempotencyKey: params.idempotencyKey,
          }),
        })
        .returning(),
    );
  }

  async startOrRecoverRun(
    tx: Transaction,
    params: NewRunParams & { idempotencyKey: string },
  ): Promise<{ kind: "new" | "recovered"; row: SkillRunRow }> {
    if (params.inputs === null || params.inputs === undefined) {
      throw new Error("startOrRecoverRun: inputs must not be null/undefined");
    }
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    const rows = await tx
      .insert(skillRuns)
      .values({ ...newRunColumns(params), idempotencyKey: params.idempotencyKey })
      .onConflictDoUpdate({
        target: skillRuns.idempotencyKey,
        set: { idempotencyKey: params.idempotencyKey },
      })
      .returning({ ...getTableColumns(skillRuns), inserted: sql<boolean>`(xmax = 0)` });
    const { inserted, ...row } = single(rows);
    return { kind: inserted ? "new" : "recovered", row };
  }

  async skipKeyedRun(tx: Transaction, params: SkipKeyedRunParams): Promise<SkipKeyedRun> {
    const [skill] = await tx
      .select({ id: skills.id })
      .from(skills)
      .where(eq(skills.id, params.skillId));
    if (skill === undefined) return { kind: "no_skill" };
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts. No
    // skill code runs, as no one, so the audit columns stay null
    // (`chk_skill_runs_audit_together`).
    const rows = await tx
      .insert(skillRuns)
      .values({
        skillId: params.skillId,
        trigger: params.trigger,
        inputs: params.inputs,
        status: "error",
        error: params.message,
        errorKind: "fire_skipped",
        skipReason: params.skipReason,
        resourceUsage: { wallClockMs: 0, peakMemoryBytes: null },
        idempotencyKey: params.idempotencyKey,
        recoveryPoint: "finished",
        shadow: false,
        finishedAt: params.finishedAt,
      })
      .onConflictDoUpdate({
        target: skillRuns.idempotencyKey,
        set: { idempotencyKey: params.idempotencyKey },
      })
      .returning({ ...getTableColumns(skillRuns), inserted: sql<boolean>`(xmax = 0)` });
    const { inserted, ...row } = single(rows);
    return inserted ? { kind: "inserted" } : { kind: "recovered", row };
  }

  async transitionToDispatched(
    tx: Transaction,
    params: { id: string; deadlineAt: Date },
  ): Promise<DispatchRunTransition> {
    const updated = await tx
      .update(skillRuns)
      .set({ recoveryPoint: "dispatched", deadlineAt: params.deadlineAt })
      .where(and(eq(skillRuns.id, params.id), eq(skillRuns.recoveryPoint, "started")))
      .returning({ id: skillRuns.id });
    if (updated.length > 0) return { kind: "dispatched" };
    return {
      kind: "swept",
      row: await this.#sweptRow(tx, params.id, "transitionToDispatched", "host_lost"),
    };
  }

  async transitionToExecuted(
    tx: Transaction,
    params: {
      id: string;
      outcome: ExecutedOutcome;
      resourceUsage: SkillRunResourceUsage;
      finishedAt: Date;
    },
  ): Promise<ExecuteRunTransition> {
    const outcomeColumns = match(params.outcome)
      .returnType<OutcomeColumns>()
      .with({ kind: "output" }, ({ output }) => ({
        output,
        error: null,
        errorKind: null,
        skipReason: null,
      }))
      .with({ kind: "error" }, ({ error }) => errorColumns(error))
      .exhaustive();
    const updated = await tx
      .update(skillRuns)
      .set({
        ...outcomeColumns,
        resourceUsage: params.resourceUsage,
        finishedAt: params.finishedAt,
        recoveryPoint: "executed",
      })
      .where(and(eq(skillRuns.id, params.id), eq(skillRuns.recoveryPoint, "dispatched")))
      .returning({ id: skillRuns.id });
    if (updated.length > 0) return { kind: "transitioned" };
    return {
      kind: "swept",
      row: await this.#sweptRow(tx, params.id, "transitionToExecuted", "result_lost"),
    };
  }

  async failBeforeDispatch(
    tx: Transaction,
    params: {
      id: string;
      error: { kind: PreDispatchErrorKind; message: string };
      resourceUsage: SkillRunResourceUsage;
      finishedAt: Date;
    },
  ): Promise<ExecuteRunTransition> {
    const updated = await tx
      .update(skillRuns)
      .set({
        ...errorColumns(params.error),
        resourceUsage: params.resourceUsage,
        finishedAt: params.finishedAt,
        recoveryPoint: "executed",
      })
      .where(and(eq(skillRuns.id, params.id), eq(skillRuns.recoveryPoint, "started")))
      .returning({ id: skillRuns.id });
    if (updated.length > 0) return { kind: "transitioned" };
    return {
      kind: "swept",
      row: await this.#sweptRow(tx, params.id, "failBeforeDispatch", "host_lost"),
    };
  }

  async listStuckRuns(
    tx: Transaction,
    params: { cutoffs: StuckRunCutoffs; limit: number },
  ): Promise<readonly StuckRun[]> {
    const { cutoffs } = params;
    const rows = await tx
      .select({
        id: skillRuns.id,
        recoveryPoint: skillRuns.recoveryPoint,
        createdAt: skillRuns.createdAt,
      })
      .from(skillRuns)
      .where(and(RUNNING_RUN, or(stuckAt("started", cutoffs), stuckAt("dispatched", cutoffs))))
      .orderBy(asc(skillRuns.createdAt), asc(skillRuns.id))
      .limit(params.limit);
    return rows.map((row) => ({
      id: row.id,
      createdAt: row.createdAt,
      stuckAt: match(row.recoveryPoint)
        .returnType<StuckRun["stuckAt"]>()
        .with("started", "dispatched", (point) => point)
        .with("executed", "finished", (point) => {
          throw new Error(`listStuckRuns: run ${row.id} selected at '${point}'`);
        })
        .exhaustive(),
    }));
  }

  async sweepRun(
    tx: Transaction,
    params: {
      run: StuckRun;
      cutoffs: StuckRunCutoffs;
      message: string;
      resourceUsage: SkillRunResourceUsage;
      finishedAt: Date;
    },
  ): Promise<SweepRunTransition> {
    const { run, cutoffs } = params;
    const errorKind = match(run.stuckAt)
      .returnType<SkillRunErrorKind>()
      .with("started", () => "host_lost")
      .with("dispatched", () => "result_lost")
      .exhaustive();
    const updated = await tx
      .update(skillRuns)
      .set({
        recoveryPoint: "finished",
        status: "error",
        output: null,
        error: params.message,
        errorKind,
        resourceUsage: params.resourceUsage,
        finishedAt: params.finishedAt,
      })
      .where(and(eq(skillRuns.id, run.id), stuckAt(run.stuckAt, cutoffs)))
      .returning({ id: skillRuns.id });
    return updated.length > 0 ? { kind: "swept" } : { kind: "moved_on" };
  }

  /**
   * The row a transition matched none of, when the sweeper finished it from
   * the state the transition leaves — `host_lost` from `started`,
   * `result_lost` from `dispatched`. Any other row, or none, means the caller
   * drove the row out of order, which is a bug.
   */
  async #sweptRow(
    tx: Transaction,
    id: string,
    transition: string,
    sweptAs: "host_lost" | "result_lost",
  ): Promise<SkillRunRow> {
    const row = await this.getRun(tx, id);
    if (row === undefined) throw new Error(`${transition}(${id}): row not found`);
    if (isMatching({ recoveryPoint: "finished", errorKind: sweptAs }, row)) return row;
    throw new Error(
      `${transition}(${id}): row is at '${row.recoveryPoint}' (error_kind ${row.errorKind ?? "null"}), not one the sweeper finished as ${sweptAs}`,
    );
  }

  async transitionToFinished(
    tx: Transaction,
    params: { id: string; verdict: SkillRunVerdict },
  ): Promise<FinishRunTransition> {
    const verdictColumns = match(params.verdict)
      .returnType<OutcomeColumns & { status: SkillRunStatus }>()
      .with({ status: "success" }, ({ output }) => ({
        status: "success",
        output,
        error: null,
        errorKind: null,
        skipReason: null,
      }))
      .with({ status: "error" }, ({ error }) => ({ status: "error", ...errorColumns(error) }))
      .exhaustive();
    // Guarded on `recovery_point='executed'`, so an out-of-order call
    // matches nothing instead of regressing the row.
    const updated = await tx
      .update(skillRuns)
      .set({ ...verdictColumns, recoveryPoint: "finished" })
      .where(and(eq(skillRuns.id, params.id), eq(skillRuns.recoveryPoint, "executed")))
      .returning({
        skillId: skillRuns.skillId,
        trigger: skillRuns.trigger,
        shadow: skillRuns.shadow,
      });
    const [run] = updated;
    if (run !== undefined) return { kind: "transitioned", run };
    const current = await this.getRun(tx, params.id);
    if (current?.recoveryPoint === "finished") return { kind: "already_finished", row: current };
    throw new Error(
      `transitionToFinished(${params.id}): row not found or recovery_point != 'executed'`,
    );
  }

  async getRun(tx: Transaction, id: string): Promise<SkillRunRow | undefined> {
    const rows = await tx.select().from(skillRuns).where(eq(skillRuns.id, id)).limit(1);
    return rows[0];
  }

  async getRunByIdempotencyKey(
    tx: Transaction,
    idempotencyKey: string,
  ): Promise<SkillRunRow | undefined> {
    const rows = await tx
      .select()
      .from(skillRuns)
      .where(eq(skillRuns.idempotencyKey, idempotencyKey))
      .limit(1);
    return rows[0];
  }

  async getEgressRun(
    tx: Transaction,
    subject: { class: "run" | "populate"; runId: string },
  ): Promise<EgressRun> {
    const admitted = match(subject.class)
      .with("run", () =>
        and(eq(skillRuns.recoveryPoint, "dispatched"), gt(skillRuns.deadlineAt, sql`now()`)),
      )
      .with("populate", () =>
        and(
          eq(skillRuns.recoveryPoint, "started"),
          gt(
            skillRuns.createdAt,
            sql`now() - make_interval(secs => ${STARTED_RUN_BOUND_MS / 1000})`,
          ),
        ),
      )
      .exhaustive();
    const [row] = await tx
      .select({
        skillName: skills.name,
        gitSha: skillRuns.gitSha,
        shadow: skillRuns.shadow,
        admitted: sql<boolean>`${admitted}`,
      })
      .from(skillRuns)
      .innerJoin(skills, eq(skills.id, skillRuns.skillId))
      .where(eq(skillRuns.id, subject.runId));
    if (row === undefined) return { kind: "missing" };
    const { gitSha, skillName, shadow } = row;
    if (!row.admitted || gitSha === null) return { kind: "not_admitted" };
    return { kind: "admitted", skillName, gitSha, shadow };
  }

  // --- skill_context_calls ---

  async recordContextCall(tx: Transaction, params: RecordContextCallParams): Promise<void> {
    await tx.insert(skillContextCalls).values({
      runId: params.runId,
      method: params.method,
      target: params.target,
      ok: params.ok,
      error: params.error,
    });
  }

  async listContextCallsForRun(
    tx: Transaction,
    runId: string,
  ): Promise<readonly SkillContextCallRow[]> {
    return tx
      .select()
      .from(skillContextCalls)
      .where(eq(skillContextCalls.runId, runId))
      .orderBy(asc(skillContextCalls.createdAt));
  }
}
