/**
 * The coding runs' activities (design/coding-delegation.md → Activities):
 * each one use case with its deps bound at boot. A forward activity owned by
 * the run goes through `recordingActivity`; a long one heartbeats, and a
 * session runs under the task watch.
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
import { type CheckTaskCredentialsArgs, checkTaskCredentials } from "./check-task-credentials.js";
import {
  type ClaimCodingTaskArgs,
  type ClaimVerdict,
  claimCodingTask,
} from "./claim-coding-task.js";
import { type CreateTaskSandboxArgs, createTaskSandbox } from "./create-task-sandbox.js";
import { ensureTaskImage } from "./ensure-task-image.js";
import type { RunOwner } from "./fail-owned-task.js";
import { type NotifyCodingStreamArgs, notifyCodingStream } from "./notify-coding-stream.js";
import { type Gate, notifyPlanFinalized, parkPlan } from "./plan-gate-stage.js";
import { type PlanSessionArgs, runPlanSession } from "./plan-session.js";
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

export interface CodingTaskActivityDeps {
  runInTx: Transactor;
  store: CodingStore;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  sandbox: SandboxClient;
  backend: CodingBackend;
  /** Resolves the Claude Code token, and the GitHub identity behind a teardown's WIP push. */
  secretsStore: SecretsStore;
  devbaseImage: string;
  defaultResourceLimits: ResourceLimits;
  taskTtlMs: number;
  worktreesDir: string;
  askpassBaseDir: string;
  /** The task's plan progress, from the streaming registry. */
  planStream(taskId: string): PlanStreamHandle;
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
  runPlanSession(args: PlanSessionArgs): Promise<ActivityOutcome<"completed", RunExit>>;
  parkPlan(args: RunOwner): Promise<ActivityOutcome<{ gate: Gate }, RunExit>>;
  notifyPlanFinalized(args: { taskId: string; autoApproved: boolean }): Promise<void>;
  recordRunFailure(args: RecordRunFailureArgs): Promise<RunExit>;
  releaseTaskSandbox(args: { taskId: string; stamp: boolean }): Promise<"removed" | "unconfirmed">;
  teardownTaskWorktree(args: { taskId: string }): Promise<SafeTeardownResult["kind"]>;
  notifyCodingStream(args: NotifyCodingStreamArgs): Promise<void>;
  reconcileCodingRun(args: ReconcileCodingRunArgs): Promise<ReconcileVerdict>;
}

export function createCodingTaskActivities(deps: CodingTaskActivityDeps): CodingTaskActivities {
  const recording = { ...deps, cancellationSignal: () => Context.current().cancellationSignal };
  return {
    claimCodingTask: (args) => claimCodingTask(deps, args),
    checkTaskCredentials: recordingActivity("checkTaskCredentials", recording, (args) =>
      checkTaskCredentials(deps, args),
    ),
    allocateTaskWorktree: recordingActivity("allocateTaskWorktree", recording, (args) =>
      heartbeating(() => allocateTaskWorktree(deps, args)),
    ),
    ensureTaskImage: (args) => heartbeating(() => ensureTaskImage(deps, args)),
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
    recordRunFailure: (args) => recordRunFailure(deps, args),
    releaseTaskSandbox: (args) => releaseTaskSandbox(deps, args),
    teardownTaskWorktree: (args) => heartbeating(() => teardownTaskWorktree(deps, args)),
    notifyCodingStream: (args) => notifyCodingStream(deps, args),
    reconcileCodingRun: (args) => reconcileCodingRun(deps, args),
  };
}
