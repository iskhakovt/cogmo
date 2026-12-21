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
import type { SandboxClient, SandboxSessionState } from "../../sandbox/index.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { ActivityOutcome } from "../../temporal/activity.js";
import { heartbeating } from "../../temporal/heartbeat.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { allocateTaskWorktree } from "./allocate-task-worktree.js";
import type { loadCodingSandboxEnv } from "./auth.js";
import type { CodingBackend } from "./backend.js";
import { checkTaskCredentials } from "./check-task-credentials.js";
import {
  type ClaimCodingTaskArgs,
  type ClaimVerdict,
  claimCodingTask,
} from "./claim-coding-task.js";
import { createTaskSandbox } from "./create-task-sandbox.js";
import { ensureTaskImage } from "./ensure-task-image.js";
import type { RunOwner } from "./fail-owned-task.js";
import { type NotifyCodingStreamArgs, notifyCodingStream } from "./notify-coding-stream.js";
import { type Gate, notifyPlanFinalized, parkPlan } from "./plan-gate-stage.js";
import { runPlanSession } from "./plan-session.js";
import type { PlanStreamHandle } from "./progress-stream.js";
import {
  type ReconcileCodingRunArgs,
  type ReconcileVerdict,
  reconcileCodingRun,
} from "./reconcile-coding-run.js";
import { type RecordRunFailureArgs, recordRunFailure } from "./record-run-failure.js";
import { recordingActivity } from "./recording-activity.js";
import type { RunExit } from "./run-exit.js";
import type { CodingStore } from "./store/index.js";
import { releaseTaskSandbox } from "./task-sandbox.js";
import { TASK_WATCH_INTERVAL_MS } from "./task-watch.js";
import { type SafeTeardownResult, teardownTaskWorktree } from "./teardown.js";

/** What the database-only activities take. */
export interface CodingTaskStoreActivityDeps {
  runInTx: Transactor;
  store: CodingStore;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  /** The task's plan progress, from the streaming registry. */
  planStream(taskId: string): PlanStreamHandle;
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
  createTaskSandbox(args: RunOwner): Promise<ActivityOutcome<SandboxSessionState, RunExit>>;
  runPlanSession(args: RunOwner): Promise<ActivityOutcome<"completed", RunExit>>;
  parkPlan(args: RunOwner): Promise<ActivityOutcome<{ gate: Gate }, RunExit>>;
  notifyPlanFinalized(args: { taskId: string }): Promise<void>;
  recordRunFailure(args: RecordRunFailureArgs): Promise<RunExit>;
  releaseTaskSandbox(args: { taskId: string; stamp: boolean }): Promise<"removed" | "unconfirmed">;
  teardownTaskWorktree(args: { taskId: string }): Promise<SafeTeardownResult["kind"]>;
  notifyCodingStream(args: NotifyCodingStreamArgs): Promise<void>;
  reconcileCodingRun(args: ReconcileCodingRunArgs): Promise<ReconcileVerdict>;
}

export type CodingTaskStoreActivities = Pick<
  CodingTaskActivities,
  | "claimCodingTask"
  | "recordRunFailure"
  | "releaseTaskSandbox"
  | "notifyCodingStream"
  | "reconcileCodingRun"
>;

/**
 * The activities registered with or without a coding sandbox. With none, a
 * run fails at its first sandbox activity, and its exit's release has
 * nothing to remove.
 */
export function createCodingTaskStoreActivities(
  deps: CodingTaskStoreActivityDeps,
): CodingTaskStoreActivities {
  return {
    claimCodingTask: (args) => claimCodingTask(deps, args),
    recordRunFailure: (args) => recordRunFailure(deps, args),
    releaseTaskSandbox: async () => "removed",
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
    parkPlan: recordingActivity("parkPlan", recording, (args) => parkPlan(deps, args)),
    notifyPlanFinalized: (args) => notifyPlanFinalized(deps, args),
    releaseTaskSandbox: (args) => releaseTaskSandbox(deps, args),
    teardownTaskWorktree: (args) => heartbeating(() => teardownTaskWorktree(deps, args)),
  };
}
