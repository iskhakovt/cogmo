/**
 * One run of `route-wake` (`turn-functions.ts`, design/turn-workflow.md →
 * Routing a wake): an `inbound/ready` routed by the `routeWake` activity,
 * which Defers a window wake's rows to a held turn or records the owed
 * `turn/wake` the turn lane admits on. The run's id is the dispatcher's over
 * the event id, so a redelivery within retention starts no second run, and
 * one past it re-routes against the current rows.
 */

import { log, proxyActivities } from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import type { InboundReadyData } from "../inngest/events.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import { ROUTE_WAKE_OPTIONS } from "./handle-message/activity-options.js";
import type {
  ConversationNotFound,
  RouteWakeActivities,
  RouteWakeVerdict,
  TurnWakeOrigin,
} from "./handle-message/turn-activities.js";

const { routeWake } = proxyActivities<RouteWakeActivities>(ROUTE_WAKE_OPTIONS);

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
  return result;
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
