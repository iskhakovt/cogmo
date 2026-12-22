/**
 * Each turn activity's timeouts and retry policy (design/turn-workflow.md →
 * Activities), as the workflows' `proxyActivities` and
 * `proxyLocalActivities` take them. Keyed transactions take 5 attempts,
 * since a retry after the commit replays and writes nothing; provider and
 * handler work takes 3. Retries back off from the SDK's 1 s doubling unless a
 * row says otherwise. Workflow-safe: plain data and the workflow SDK's types.
 */

import {
  ActivityCancellationType,
  type ActivityOptions,
  type LocalActivityOptions,
} from "@temporalio/workflow";
import type { ToolRetry } from "../tools.js";
import type { TurnActivities } from "./turn-activities.js";

/** The activities `turnWorkflow` runs as local activities. */
type LocalTurnActivity = "resolveReplyTargets" | "loadTurnFlags";

/**
 * The heartbeat timeout of every heartbeating turn activity, by the heartbeat
 * rule: at least 15 s, and at least twice the longest gap between beats under
 * the heaviest load one worker carries, which the heartbeat-gap test
 * (`heartbeat-gap.integration.test.ts`) measures and asserts on every run. At
 * a 5 s interval a gap is the interval plus the event-loop stall around a
 * beat, so the floor holds while no stall passes 2.5 s, and a stall that
 * breaks the rule fails the test well before it would time an attempt out.
 */
export const TURN_HEARTBEAT_TIMEOUT = "15s";

/** A write that never runs out of attempts: one Postgres transaction whose every outcome is a value. */
const UNLIMITED = {
  initialInterval: "1s",
  backoffCoefficient: 2,
  maximumInterval: "30s",
  maximumAttempts: Number.POSITIVE_INFINITY,
} as const;

/**
 * `turnWorkflow`'s activities, by name. `failTurnAndArm` and `interruptTurn`
 * run inside `CancellationScope.nonCancellable`; `llmIteration` is cancelled with
 * `WAIT_CANCELLATION_COMPLETED`, so a cancel waits for the attempt's
 * acknowledgement.
 */
export const TURN_ACTIVITY_OPTIONS = {
  admitTurn: { startToCloseTimeout: "30s", retry: { maximumAttempts: 5 } },
  notifyInCooldown: { startToCloseTimeout: "30s", retry: { maximumAttempts: 3 } },
  notifyTurnFailure: { startToCloseTimeout: "30s", retry: { maximumAttempts: 3 } },
  prepareTurn: {
    startToCloseTimeout: "10m",
    heartbeatTimeout: TURN_HEARTBEAT_TIMEOUT,
    retry: { maximumAttempts: 3 },
  },
  llmIteration: {
    startToCloseTimeout: "15m",
    heartbeatTimeout: TURN_HEARTBEAT_TIMEOUT,
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    retry: { maximumAttempts: 3 },
  },
  completeIteration: { startToCloseTimeout: "1m", retry: { maximumAttempts: 5 } },
  degradedReply: {
    startToCloseTimeout: "5m",
    heartbeatTimeout: TURN_HEARTBEAT_TIMEOUT,
    retry: { maximumAttempts: 3 },
  },
  finishStream: { startToCloseTimeout: "2m", retry: { maximumAttempts: 3 } },
  persistTurn: { startToCloseTimeout: "30s", retry: { maximumAttempts: 5 } },
  deliverToSession: { startToCloseTimeout: "2m", retry: { maximumAttempts: 5 } },
  failDelivery: { startToCloseTimeout: "30s", retry: { maximumAttempts: 5 } },
  announceReply: { startToCloseTimeout: "30s", retry: { maximumAttempts: 5 } },
  pauseTurn: { startToCloseTimeout: "30s", retry: { maximumAttempts: 5 } },
  resumeTurn: { startToCloseTimeout: "30s", retry: { maximumAttempts: 5 } },
  failTurnAndArm: { startToCloseTimeout: "30s", retry: UNLIMITED },
  interruptTurn: { startToCloseTimeout: "2m", retry: UNLIMITED },
} as const satisfies Record<
  Exclude<keyof TurnActivities, "toolCall" | LocalTurnActivity>,
  ActivityOptions
>;

/**
 * `toolCall` by the call's retry class (`IterationCall.retry`): 3 attempts
 * for `safe` and `in_settle`, one for `once`, whose position a lost attempt
 * leaves `started` for `completeIteration` to settle `unknown`.
 */
export const TOOL_CALL_OPTIONS = {
  safe: toolCallOptions(3),
  in_settle: toolCallOptions(3),
  once: toolCallOptions(1),
} as const satisfies Record<ToolRetry, ActivityOptions>;

function toolCallOptions(maximumAttempts: number) {
  return {
    startToCloseTimeout: "15m",
    heartbeatTimeout: TURN_HEARTBEAT_TIMEOUT,
    retry: { maximumAttempts },
  } as const satisfies ActivityOptions;
}

/**
 * `turnWorkflow`'s local activities: reads under a second that change nothing.
 */
export const TURN_LOCAL_ACTIVITY_OPTIONS = {
  resolveReplyTargets: { startToCloseTimeout: "5s", retry: { maximumAttempts: 3 } },
  loadTurnFlags: { startToCloseTimeout: "5s", retry: { maximumAttempts: 3 } },
} as const satisfies Record<LocalTurnActivity, LocalActivityOptions>;

/**
 * The `emit` of the turn's telemetry (`conversation/cooldown/entered`,
 * `conversation/cooldown/cleared`, `conversation/degraded`), which no
 * function consumes: a few attempts, after the reply or the notice, and out of
 * attempts it is logged and dropped.
 */
export const TELEMETRY_EMIT_OPTIONS = {
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 3 },
} as const satisfies ActivityOptions;

/**
 * `routeWake`: one transaction behind the conversation write, its retries
 * backing off to one minute.
 */
export const ROUTE_WAKE_OPTIONS = {
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 10, maximumInterval: "1m" },
} as const satisfies ActivityOptions;

/**
 * `notifyPaused`: best-effort, after a turn's first pause and after routing
 * deferred a wake to a paused turn.
 */
export const NOTIFY_PAUSED_OPTIONS = {
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 3 },
} as const satisfies ActivityOptions;

/**
 * `resumePausedTurn`: one `turnControl` update, resent through a `phase`
 * rejection under a deadline inside the attempt
 * (`TURN_CONTROL_DEADLINES.activityMs`); `unreachable` retries the attempt,
 * and out of attempts the pause timer resumes the turn.
 */
export const RESUME_PAUSED_TURN_OPTIONS = {
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 5 },
} as const satisfies ActivityOptions;

/**
 * `reportTurnFailure`: one transaction behind the conversation write.
 */
export const REPORT_TURN_FAILURE_OPTIONS = {
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 5 },
} as const satisfies ActivityOptions;

/**
 * The reconciler's activities: each a scan or one keyed write.
 */
export const TURN_RECONCILE_OPTIONS = {
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 5 },
} as const satisfies ActivityOptions;

/**
 * `sweepTurnRows`: 5 min start-to-close, a 1 min heartbeat timeout (it beats
 * every 10 s through `heartbeating`), 3 attempts. Its time budget and owner-read
 * bound fit inside the start-to-close: design/turn-workflow.md → Retention.
 */
export const TURN_RETENTION_OPTIONS = {
  startToCloseTimeout: "5m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 3 },
} as const satisfies ActivityOptions;
