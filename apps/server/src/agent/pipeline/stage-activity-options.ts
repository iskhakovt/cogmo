/**
 * Each stage activity's timeouts and retry policy (design/stage-workflow.md →
 * Activities), as the workflow's `proxyActivities` and `proxyLocalActivities`
 * take them. Workflow-safe: plain data and the workflow SDK's types.
 */

import type { ActivityOptions, LocalActivityOptions } from "@temporalio/workflow";
import { TURN_HEARTBEAT_TIMEOUT } from "../handle-message/activity-options.js";
import type { StageActivities } from "./stage-activities.js";

/** The reads the workflow runs as local activities. */
type LocalStageActivity = "loadStageRun" | "readOriginTurn";

/** One transaction, whose retry after the commit reads it back. */
const TRANSACTION = {
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 5 },
} as const satisfies ActivityOptions;

/**
 * `openStageTurn` and `failStageRun` run inside
 * `CancellationScope.nonCancellable`.
 *
 * @public `pipelineStageWorkflow` and its lane report proxy their activities with it.
 */
export const STAGE_ACTIVITY_OPTIONS = {
  parkStageAtGate: TRANSACTION,
  openStageTurn: TRANSACTION,
  takeStageEnding: TRANSACTION,
  prepareStageTurn: {
    startToCloseTimeout: "10m",
    heartbeatTimeout: TURN_HEARTBEAT_TIMEOUT,
    retry: { maximumAttempts: 3 },
  },
  extractStageArtifact: {
    startToCloseTimeout: "5m",
    heartbeatTimeout: TURN_HEARTBEAT_TIMEOUT,
    retry: { maximumAttempts: 3 },
  },
  advanceRun: TRANSACTION,
  failStageRun: TRANSACTION,
  notifyStageRun: { startToCloseTimeout: "30s", retry: { maximumAttempts: 3 } },
} as const satisfies Record<Exclude<keyof StageActivities, LocalStageActivity>, ActivityOptions>;

/**
 * The stage's local activities: reads under a second that change nothing.
 *
 * @public `pipelineStageWorkflow` proxies its local activities with it.
 */
export const STAGE_LOCAL_ACTIVITY_OPTIONS = {
  loadStageRun: { startToCloseTimeout: "5s", retry: { maximumAttempts: 3 } },
  readOriginTurn: { startToCloseTimeout: "5s", retry: { maximumAttempts: 3 } },
} as const satisfies Record<LocalStageActivity, LocalActivityOptions>;
