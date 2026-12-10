/**
 * One debounce router run: its window hands it the burst's last
 * `inbound/arrived` once the conversation went quiet or the ceiling passed.
 * It emits the turn's `inbound/ready`, triggered by the conversation's newest
 * inbound, under an id from the run's own, which the window names per fire,
 * so a retried run emits it once.
 */

import { proxyActivities, workflowInfo } from "@temporalio/workflow";
import type { FlowActivities } from "../temporal/flow/activities.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import type { DebounceRouterActivities } from "./debounce.js";

const { newestInboundTrigger } = proxyActivities<DebounceRouterActivities>({
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 5 },
});

const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

export async function debounceRouterWorkflow(
  event: FlowEventOf<"inbound/arrived">,
): Promise<{ triggerInboundId: string }> {
  const { conversationId, inboundMessageId } = event.data;
  const triggerInboundId = await newestInboundTrigger({ conversationId, inboundMessageId });
  await emit([
    {
      name: "inbound/ready",
      id: `${workflowInfo().workflowId}:emit-ready`,
      data: { conversationId, triggerInboundId, origin: "window" },
    },
  ]);
  return { triggerInboundId };
}
