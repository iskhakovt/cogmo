/**
 * Each stage activity's timeouts and retry policy (design/stage-workflow.md →
 * Activities), as the workflows' `proxyActivities` and
 * `proxyLocalActivities` take them. The activities a stage's turn shares with
 * a chat turn keep `TURN_ACTIVITY_OPTIONS`. Workflow-safe: plain data and the
 * workflow SDK's types.
 */

import type { ActivityOptions, LocalActivityOptions } from "@temporalio/workflow";
import { TURN_HEARTBEAT_TIMEOUT } from "../handle-message/activity-options.js";
import type { StageActivities } from "./stage-activities.js";

/** The activities the stage's workflow runs as local activities: reads that change nothing. */
type LocalStageActivity = "loadStageRun" | "readOriginTurn";

export const STAGE_LOCAL_ACTIVITY_OPTIONS = {
  loadStageRun: { startToCloseTimeout: "5s", retry: { maximumAttempts: 3 } },
  readOriginTurn: { startToCloseTimeout: "5s", retry: { maximumAttempts: 3 } },
} as const satisfies Record<LocalStageActivity, LocalActivityOptions>;

/**
 * `openStageTurn` and `failStageRun` run inside
 * `CancellationScope.nonCancellable`. `finishStage` can fail its run, so with
 * both its timeouts equal an attempt that times out has used up the retries'
 * time: only one that reported its end, or whose heartbeat stopped, is retried.
 */
export const STAGE_ACTIVITY_OPTIONS = {
  parkStageAtGate: { startToCloseTimeout: "30s", retry: { maximumAttempts: 5 } },
  openStageTurn: { startToCloseTimeout: "30s", retry: { maximumAttempts: 5 } },
  prepareStageTurn: {
    startToCloseTimeout: "10m",
    heartbeatTimeout: TURN_HEARTBEAT_TIMEOUT,
    retry: { maximumAttempts: 3 },
  },
  finishStage: {
    startToCloseTimeout: "10m",
    scheduleToCloseTimeout: "10m",
    heartbeatTimeout: TURN_HEARTBEAT_TIMEOUT,
    retry: { initialInterval: "5s", backoffCoefficient: 2, maximumAttempts: 5 },
  },
  failStageRun: { startToCloseTimeout: "30s", retry: { maximumAttempts: 5 } },
  notifyStageRun: { startToCloseTimeout: "30s", retry: { maximumAttempts: 3 } },
} as const satisfies Record<Exclude<keyof StageActivities, LocalStageActivity>, ActivityOptions>;
