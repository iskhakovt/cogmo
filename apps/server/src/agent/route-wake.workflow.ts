/**
 * One run of `route-wake` (`turn-functions.ts`, design/turn-workflow.md →
 * Routing a wake): an `inbound/ready` routed by the `routeWake` activity,
 * which Defers a window wake's rows to a held turn or records the owed
 * `turn/wake` the turn lane admits on, sends the pause notice a
 * `notify_paused` route owes, best-effort, and signals `turnInterrupt` to the
 * turn an `interrupt` route asked to stop. The run's id is the dispatcher's
 * over the event id, so a redelivery within retention starts no second run,
 * and one past it re-routes against the current rows.
 */

import {
  ApplicationFailure,
  getExternalWorkflowHandle,
  isCancellation,
  log,
  proxyActivities,
  TemporalFailure,
} from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import { rethrowUnlessActivityFailure } from "../temporal/activity-failure.js";
import type { InboundReadyData } from "../temporal/events.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import { NOTIFY_PAUSED_OPTIONS, ROUTE_WAKE_OPTIONS } from "./handle-message/activity-options.js";
import type {
  ConversationNotFound,
  NotifyPausedArgs,
  RouteWakeActivities,
  RouteWakeVerdict,
  TurnWakeOrigin,
} from "./handle-message/turn-activities.js";
import { turnInterruptSignal } from "./handle-message/turn-interrupt.js";

const { routeWake } = proxyActivities<RouteWakeActivities>(ROUTE_WAKE_OPTIONS);
const { notifyPaused } = proxyActivities<RouteWakeActivities>(NOTIFY_PAUSED_OPTIONS);

/** How the run routed its wake, or that the conversation is gone. */
export type RouteWakeResult = RouteWakeVerdict | ConversationNotFound;

export async function routeWakeWorkflow(
  event: FlowEventOf<"inbound/ready">,
): Promise<RouteWakeResult> {
  const { conversationId } = event.data;
  const routed = await routeWake({
    conversationId,
    wakeEventId: event.id,
    wake: wakeOriginOf(event.data),
  });
  const result: RouteWakeResult = routed.ok ? routed.value : routed.error;
  log.info("route-wake: routed", { conversationId, wakeEventId: event.id, outcome: result.kind });
  await match(result)
    .with({ kind: "notify_paused" }, ({ turnId, generation }) =>
      notifyPausedBestEffort({ conversationId, turnId, generation }, event.id),
    )
    .with({ kind: "interrupt" }, ({ turnId, executionKey }) =>
      signalInterrupt({ conversationId, wakeEventId: event.id, turnId, executionKey }),
    )
    .with(
      { kind: "none" },
      { kind: "deferred" },
      { kind: "forwarded" },
      { kind: "conversation_not_found" },
      async () => undefined,
    )
    .exhaustive();
  return result;
}

/** The pause notice, best-effort: out of attempts it is logged, and the run completes. */
async function notifyPausedBestEffort(args: NotifyPausedArgs, wakeEventId: string): Promise<void> {
  try {
    await notifyPaused(args);
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    log.warn("route-wake: pause notice out of attempts", { ...args, wakeEventId });
  }
}

/** The failure type a signal to a closed or unknown workflow fails with. */
const NOT_FOUND = "ExternalWorkflowExecutionNotFound";

/**
 * Wake the turn's workflow to read its request. The request is in Postgres,
 * so a failed signal is logged and the run completes: the turn reads it at
 * its next safe point. A workflow that has closed fails the signal
 * `ExternalWorkflowExecutionNotFound`, which is success: the request is
 * ignored, and the settlement wake answers the deferred rows.
 */
async function signalInterrupt(ids: {
  conversationId: string;
  wakeEventId: string;
  turnId: string;
  executionKey: string;
}): Promise<void> {
  try {
    await getExternalWorkflowHandle(ids.executionKey).signal(turnInterruptSignal);
  } catch (error) {
    if (isCancellation(error) || !(error instanceof TemporalFailure)) throw error;
    if (error instanceof ApplicationFailure && error.type === NOT_FOUND) {
      log.info("route-wake: interrupt signal found the turn closed", ids);
      return;
    }
    log.warn("route-wake: interrupt signal failed", {
      ...ids,
      errorName: error.name,
      failureType: error instanceof ApplicationFailure ? error.type : null,
    });
  }
}

/** The wake's origin; a window event without one reads as `window`. */
function wakeOriginOf(data: InboundReadyData): TurnWakeOrigin {
  return match(data)
    .returnType<TurnWakeOrigin>()
    .with({ origin: "settlement" }, ({ turnId }) => ({ origin: "settlement", turnId }))
    .with({ origin: "cooldown_lapse" }, () => ({ origin: "cooldown_lapse" }))
    .with({ origin: P.optional("window") }, ({ triggerInboundId }) => ({
      origin: "window",
      triggerInboundId,
    }))
    .exhaustive();
}
