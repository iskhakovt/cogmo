/**
 * The coding runs' activities (design/coding-delegation.md → Activities):
 * each one use case with its deps bound at boot.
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
import { type CheckTaskCredentialsArgs, checkTaskCredentials } from "./check-task-credentials.js";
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
import { type GitHubDeps, type OpenPullRequestArgs, openPullRequest } from "./open-pr.js";
import { notifyPlanFinalized, parkPlan } from "./plan-gate-stage.js";
import { runPlanSession } from "./plan-session.js";
import {
  failPresubmit,
  type HandBackForFixArgs,
  handBackForFix,
  releaseVerifySandbox,
} from "./presubmit-hand-back.js";
import {
  type PresubmitDecision,
  type PresubmitDeps,
  type RunPresubmitArgs,
  runPresubmit,
} from "./presubmit-stage.js";
import type { ExecuteStreamHandle, PlanStreamHandle } from "./progress-stream.js";
import { type PublishTreeArgs, publishTree } from "./publish-tree.js";
import {
  type ReconcileCodingRunArgs,
  type ReconcileVerdict,
  reconcileCodingRun,
} from "./reconcile-coding-run.js";
import { reconcileTaskPr } from "./reconcile-task-pr.js";
import { type RecordRunFailureArgs, recordRunFailure } from "./record-run-failure.js";
import { recordingActivity } from "./recording-activity.js";
import { RUN_EXIT_DISPOSITIONS, type RunExit } from "./run-exit.js";
import { type StageDecision, type StageTreeArgs, stageTree } from "./stage-tree.js";
import type { CodingStore } from "./store/index.js";
import { releaseTaskSandbox, tryResumeTaskSandbox } from "./task-sandbox.js";
import { TASK_WATCH_INTERVAL_MS } from "./task-watch.js";
import { type SafeTeardownResult, teardownTaskWorktree } from "./teardown.js";
import { type ReadVerifyHandOffArgs, readVerifyHandOff } from "./verify-outcomes.js";
import {
  type CommitAndPushArgs,
  commitAndPush,
  markPushed,
  type RecordPrOpenedArgs,
  recordPrOpened,
} from "./verify-publish.js";
import {
  type RunVerifyArgs,
  readVerifyTimeout,
  runVerify,
  type VerifyDecision,
} from "./verify-stage.js";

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

export interface CodingTaskActivityDeps extends CodingTaskStoreActivityDeps, GitHubDeps {
  sandbox: SandboxClient;
  backend: CodingBackend;
  /** Resolves the Claude Code token, and the GitHub identity behind a teardown's WIP push. */
  secretsStore: SecretsStore;
  devbaseImage: string;
  defaultResourceLimits: ResourceLimits;
  taskTtlMs: number;
  worktreesDir: string;
  askpassBaseDir: string;
  /** The skills repo's pre-submit: register's dry run on the pushed tip. */
  presubmit: PresubmitDeps;
  /** Test-only override for the in-sandbox coding-auth resolver. */
  loadCodingSandboxEnv?: typeof loadCodingSandboxEnv;
}

export interface CodingTaskActivities {
  claimCodingTask(args: ClaimCodingTaskArgs): Promise<ClaimVerdict>;
  checkTaskCredentials(
    args: CheckTaskCredentialsArgs,
  ): Promise<ActivityOutcome<"present", RunExit>>;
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
  readVerifyHandOff(args: ReadVerifyHandOffArgs): Promise<HandOffDisposition>;
  readVerifyTimeout(args: { taskId: string }): Promise<number>;
  stageTree(args: StageTreeArgs): Promise<ActivityOutcome<StageDecision, RunExit>>;
  runVerify(args: RunVerifyArgs): Promise<ActivityOutcome<VerifyDecision, RunExit>>;
  publishTree(args: PublishTreeArgs): Promise<ActivityOutcome<{ branchSha: string }, RunExit>>;
  /** It only refuses; the success is what a run opened under the order before recorded. */
  commitAndPush(args: CommitAndPushArgs): Promise<ActivityOutcome<{ branchSha: string }, RunExit>>;
  releaseVerifySandbox(args: RunOwner): Promise<ActivityOutcome<"released", RunExit>>;
  runPresubmit(args: RunPresubmitArgs): Promise<ActivityOutcome<PresubmitDecision, RunExit>>;
  handBackForFix(args: HandBackForFixArgs): Promise<ActivityOutcome<"handed_off", RunExit>>;
  failPresubmit(args: RunOwner): Promise<ActivityOutcome<never, RunExit>>;
  markPushed(args: RunOwner): Promise<ActivityOutcome<"advanced", RunExit>>;
  openPullRequest(
    args: OpenPullRequestArgs,
  ): Promise<ActivityOutcome<{ prNumber: number }, RunExit>>;
  recordPrOpened(args: RecordPrOpenedArgs): Promise<ActivityOutcome<"advanced", RunExit>>;
  reconcileTaskPr(args: { taskId: string }): Promise<{ prNumber: number | null }>;
  parkPlan(args: RunOwner): Promise<ActivityOutcome<"parked", RunExit>>;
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
  | "readVerifyHandOff"
  | "recordRunFailure"
  | "releaseTaskSandbox"
  | "teardownTaskWorktree"
  | "notifyCodingStream"
  | "reconcileCodingRun"
>;

/**
 * The activities registered with or without a coding sandbox, so a run that
 * can't plan still records its failure and the lane's report still
 * reconciles. With none, a run fails at its first sandbox activity, its
 * exit's release has nothing to remove, and its teardown, which salvages the
 * tree in containers, keeps the tree and reports `errored`.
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
    readVerifyHandOff: (args) => readVerifyHandOff(deps, args),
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

/**
 * Every activity, for a process with a coding sandbox. A run's forward
 * activity goes through one of two adapters:
 *
 * - `recordingActivity` ends the run on a throw.
 * - `resultActivity` alone is for one that is safe to repeat under the run's
 *   token: a throw is retried, and the workflow records the failure once the
 *   attempts are out.
 *
 * A long one runs under `heartbeating`, and so does a short one that acts on
 * its cancellation signal, since the server's cancel arrives only on a heartbeat.
 */
export function createCodingTaskActivities(deps: CodingTaskActivityDeps): CodingTaskActivities {
  const recording = { ...deps, cancellationSignal: () => Context.current().cancellationSignal };
  // An unreachable GitHub is retried; no outcome is returned.
  const reconciled = resultActivity(
    (args: { taskId: string }) => heartbeating((signal) => reconcileTaskPr(deps, args, signal)),
    { unreachable: "retryable" },
  );
  return {
    ...createCodingTaskStoreActivities(deps),
    checkTaskCredentials: resultActivity(
      (args: CheckTaskCredentialsArgs) => checkTaskCredentials(deps, args),
      RUN_EXIT_DISPOSITIONS,
    ),
    allocateTaskWorktree: recordingActivity("allocateTaskWorktree", recording, (args) =>
      heartbeating((signal) => allocateTaskWorktree(deps, args, signal)),
    ),
    ensureTaskImage: (args) => heartbeating((signal) => ensureTaskImage(deps, args, signal)),
    createTaskSandbox: recordingActivity("createTaskSandbox", recording, (args) =>
      heartbeating((signal) => createTaskSandbox(deps, args, signal)),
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
    readVerifyTimeout: (args) => readVerifyTimeout(deps, args),
    runVerify: recordingActivity("runVerify", recording, (args) =>
      heartbeating((cancellation) =>
        runVerify(deps, args, { cancellation, intervalMs: TASK_WATCH_INTERVAL_MS }),
      ),
    ),
    stageTree: recordingActivity("stageTree", recording, (args) =>
      heartbeating((cancellation) =>
        stageTree(deps, args, { cancellation, intervalMs: TASK_WATCH_INTERVAL_MS }),
      ),
    ),
    publishTree: recordingActivity("publishTree", recording, (args) =>
      heartbeating((cancellation) =>
        publishTree(deps, args, { cancellation, intervalMs: TASK_WATCH_INTERVAL_MS }),
      ),
    ),
    commitAndPush: recordingActivity("commitAndPush", recording, (args) =>
      commitAndPush(deps, args),
    ),
    releaseVerifySandbox: resultActivity(
      (args: RunOwner) => heartbeating((signal) => releaseVerifySandbox(deps, args, signal)),
      RUN_EXIT_DISPOSITIONS,
    ),
    runPresubmit: recordingActivity("runPresubmit", recording, (args) =>
      heartbeating((cancellation) =>
        runPresubmit(
          deps,
          args,
          { cancellation, intervalMs: TASK_WATCH_INTERVAL_MS },
          Context.current().info.attempt,
        ),
      ),
    ),
    handBackForFix: resultActivity(
      (args: HandBackForFixArgs) => handBackForFix(deps, args),
      RUN_EXIT_DISPOSITIONS,
    ),
    failPresubmit: recordingActivity("failPresubmit", recording, (args) =>
      failPresubmit(deps, args),
    ),
    markPushed: resultActivity((args: RunOwner) => markPushed(deps, args), RUN_EXIT_DISPOSITIONS),
    openPullRequest: recordingActivity("openPullRequest", recording, (args) =>
      heartbeating((signal) => openPullRequest(deps, args, signal)),
    ),
    recordPrOpened: resultActivity(
      (args: RecordPrOpenedArgs) => heartbeating((signal) => recordPrOpened(deps, args, signal)),
      RUN_EXIT_DISPOSITIONS,
    ),
    reconcileTaskPr: async (args) => {
      const outcome = await reconciled(args);
      // `error` is `never`: every kind is thrown.
      return outcome.ok ? outcome.value : outcome.error;
    },
    parkPlan: resultActivity((args: RunOwner) => parkPlan(deps, args), RUN_EXIT_DISPOSITIONS),
    notifyPlanFinalized: (args) => notifyPlanFinalized(deps, args),
    releaseTaskSandbox: (args) => releaseTaskSandbox(deps, args),
    teardownTaskWorktree: (args) => heartbeating(() => teardownTaskWorktree(deps, args)),
  };
}
