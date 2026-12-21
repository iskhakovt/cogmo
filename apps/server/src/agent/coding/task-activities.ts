/**
 * The coding runs' activities (design/coding-delegation.md → Activities):
 * each one use case with its deps bound at boot. A forward activity owned by
 * the run goes through `recordingActivity`; a long one heartbeats, and a
 * session runs under the task watch. The ones that touch only the database
 * are registered with or without a coding sandbox, so a run that can't plan
 * still records its failure and the lane's report still reconciles.
 */

import { Context } from "@temporalio/activity";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { SandboxClient, SandboxSessionState } from "../../sandbox/index.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { type ActivityOutcome, resultActivity } from "../../temporal/activity.js";
import { heartbeating } from "../../temporal/heartbeat.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { allocateTaskWorktree } from "./allocate-task-worktree.js";
import type { loadCodingSandboxEnv } from "./auth.js";
import type { CodingBackend } from "./backend.js";
import {
  checkExecutable,
  type ExecuteSessionKind,
  type ExecuteTrigger,
} from "./check-executable.js";
import { checkTaskCredentials } from "./check-task-credentials.js";
import {
  type ClaimCodingTaskArgs,
  type ClaimVerdict,
  claimCodingTask,
} from "./claim-coding-task.js";
import { type CreateTaskSandboxArgs, createTaskSandbox } from "./create-task-sandbox.js";
import { ensureTaskImage } from "./ensure-task-image.js";
import {
  type HandOffDisposition,
  type HandOffToVerifyArgs,
  handOffToVerify,
  readHandOff,
} from "./execute-outcomes.js";
import {
  type ExecuteSessionCompleted,
  type RunExecuteSessionArgs,
  runExecuteSession,
} from "./execute-session.js";
import type { RunOwner } from "./fail-owned-task.js";
import { type NotifyCodingStreamArgs, notifyCodingStream } from "./notify-coding-stream.js";
import { type Gate, notifyPlanFinalized, parkPlan } from "./plan-gate-stage.js";
import { runPlanSession } from "./plan-session.js";
import type { ExecuteStreamHandle, PlanStreamHandle } from "./progress-stream.js";
import {
  type ReconcileCodingRunArgs,
  type ReconcileVerdict,
  reconcileCodingRun,
} from "./reconcile-coding-run.js";
import { type RecordRunFailureArgs, recordRunFailure } from "./record-run-failure.js";
import { recordingActivity } from "./recording-activity.js";
import type { RunExit } from "./run-exit.js";
import type { CodingStore } from "./store/index.js";
import { releaseTaskSandbox, tryResumeTaskSandbox } from "./task-sandbox.js";
import { TASK_WATCH_INTERVAL_MS } from "./task-watch.js";
import { type SafeTeardownResult, teardownTaskWorktree } from "./teardown.js";

const log = logger.child({ component: "coding.task-activities" });

/** What the database-only activities take. */
export interface CodingTaskStoreActivityDeps {
  runInTx: Transactor;
  store: CodingStore;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  /** The task's plan progress, from the streaming registry. */
  planStream(taskId: string): PlanStreamHandle;
  /** The task's execute progress, from the streaming registry. */
  executeStream(taskId: string): ExecuteStreamHandle;
}

export interface CodingTaskActivityDeps extends CodingTaskStoreActivityDeps {
  sandbox: SandboxClient;
  backend: CodingBackend;
  /** Resolves the Claude Code token, and the GitHub identity behind a teardown's WIP push. */
  secretsStore: SecretsStore;
  devbaseImage: string;
  defaultResourceLimits: ResourceLimits;
  taskTtlMs: number;
  worktreesDir: string;
  askpassBaseDir: string;
  /** Test-only override for the in-sandbox coding-auth resolver. */
  loadCodingSandboxEnv?: typeof loadCodingSandboxEnv;
}

export interface CodingTaskActivities {
  claimCodingTask(args: ClaimCodingTaskArgs): Promise<ClaimVerdict>;
  checkTaskCredentials(args: RunOwner): Promise<ActivityOutcome<"present", RunExit>>;
  allocateTaskWorktree(args: RunOwner): Promise<ActivityOutcome<"allocated", RunExit>>;
  ensureTaskImage(args: { taskId: string }): Promise<void>;
  createTaskSandbox(
    args: CreateTaskSandboxArgs,
  ): Promise<ActivityOutcome<SandboxSessionState, RunExit>>;
  runPlanSession(args: RunOwner): Promise<ActivityOutcome<"completed", RunExit>>;
  checkExecutable(args: {
    taskId: string;
    trigger: ExecuteTrigger;
  }): Promise<{ session: ExecuteSessionKind }>;
  tryResumeTaskSandbox(args: { taskId: string }): Promise<SandboxSessionState | null>;
  runExecuteSession(
    args: RunExecuteSessionArgs,
  ): Promise<ActivityOutcome<ExecuteSessionCompleted, RunExit>>;
  handOffToVerify(args: HandOffToVerifyArgs): Promise<ActivityOutcome<"handed_off", RunExit>>;
  readHandOff(args: HandOffToVerifyArgs): Promise<HandOffDisposition>;
  parkPlan(args: RunOwner): Promise<ActivityOutcome<{ gate: Gate }, RunExit>>;
  notifyPlanFinalized(args: { taskId: string }): Promise<void>;
  recordRunFailure(args: RecordRunFailureArgs): Promise<RunExit>;
  releaseTaskSandbox(args: { taskId: string; token: string }): Promise<"removed" | "unconfirmed">;
  teardownTaskWorktree(args: { taskId: string }): Promise<SafeTeardownResult["kind"]>;
  notifyCodingStream(args: NotifyCodingStreamArgs): Promise<void>;
  reconcileCodingRun(args: ReconcileCodingRunArgs): Promise<ReconcileVerdict>;
}

export type CodingTaskStoreActivities = Pick<
  CodingTaskActivities,
  | "claimCodingTask"
  | "checkExecutable"
  | "readHandOff"
  | "recordRunFailure"
  | "releaseTaskSandbox"
  | "teardownTaskWorktree"
  | "notifyCodingStream"
  | "reconcileCodingRun"
>;

/**
 * The activities registered with or without a coding sandbox. With none, a
 * run fails at its first sandbox activity, its exit's release has nothing to
 * remove, and its teardown, which salvages the tree in containers, keeps the
 * tree and reports `errored`.
 */
export function createCodingTaskStoreActivities(
  deps: CodingTaskStoreActivityDeps,
): CodingTaskStoreActivities {
  // An invariant miss throws non-retryable `invariant`; no outcome is returned.
  const executable = resultActivity(
    (args: { taskId: string; trigger: ExecuteTrigger }) => checkExecutable(deps, args),
    { invariant: "non_retryable" },
  );
  return {
    claimCodingTask: (args) => claimCodingTask(deps, args),
    readHandOff: (args) => readHandOff(deps, args),
    checkExecutable: async (args) => {
      const checked = await executable(args);
      // `error` is `never`: every kind is thrown.
      return checked.ok ? checked.value : checked.error;
    },
    recordRunFailure: (args) => recordRunFailure(deps, args),
    releaseTaskSandbox: async () => "removed",
    teardownTaskWorktree: async ({ taskId }) => {
      log.warn({ taskId }, "no coding sandbox to salvage the worktree in; the tree is kept");
      return "errored";
    },
    notifyCodingStream: (args) => notifyCodingStream(deps, args),
    reconcileCodingRun: (args) => reconcileCodingRun(deps, args),
  };
}

export function createCodingTaskActivities(deps: CodingTaskActivityDeps): CodingTaskActivities {
  const recording = { ...deps, cancellationSignal: () => Context.current().cancellationSignal };
  return {
    ...createCodingTaskStoreActivities(deps),
    checkTaskCredentials: recordingActivity("checkTaskCredentials", recording, (args) =>
      checkTaskCredentials(deps, args),
    ),
    allocateTaskWorktree: recordingActivity("allocateTaskWorktree", recording, (args) =>
      heartbeating((signal) => allocateTaskWorktree(deps, args, signal)),
    ),
    ensureTaskImage: (args) => heartbeating((signal) => ensureTaskImage(deps, args, signal)),
    createTaskSandbox: recordingActivity("createTaskSandbox", recording, (args) =>
      createTaskSandbox(deps, args),
    ),
    runPlanSession: recordingActivity("runPlanSession", recording, (args) =>
      heartbeating((cancellation) =>
        runPlanSession(deps, args, { cancellation, intervalMs: TASK_WATCH_INTERVAL_MS }),
      ),
    ),
    tryResumeTaskSandbox: (args) => tryResumeTaskSandbox(deps, args),
    runExecuteSession: recordingActivity("runExecuteSession", recording, (args) =>
      heartbeating((cancellation) =>
        runExecuteSession(deps, args, { cancellation, intervalMs: TASK_WATCH_INTERVAL_MS }),
      ),
    ),
    handOffToVerify: recordingActivity("handOffToVerify", recording, (args) =>
      handOffToVerify(deps, args),
    ),
    parkPlan: recordingActivity("parkPlan", recording, (args) => parkPlan(deps, args)),
    notifyPlanFinalized: (args) => notifyPlanFinalized(deps, args),
    releaseTaskSandbox: (args) => releaseTaskSandbox(deps, args),
    teardownTaskWorktree: (args) => heartbeating(() => teardownTaskWorktree(deps, args)),
  };
}
