/**
 * One idle timer fire: its window hands it the conversation's newest
 * `response/ready` once the idle timeout passed with no newer reply and no
 * cancelling inbound. The fire-time check decides; `conversation/idle` is
 * emitted with an id from the trigger's, so a retried fire emits it once.
 */

import { proxyActivities } from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { FlowActivities } from "../temporal/flow/activities.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import type { IdleVerdict } from "./conversation/check-conversation-idle.js";
import type { IdleTimerActivities } from "./idle-timer.js";

const { checkConversationIdle } = proxyActivities<IdleTimerActivities>({
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 5 },
});

const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

export async function idleTimerWorkflow(
  event: FlowEventOf<"response/ready">,
): Promise<IdleVerdict> {
  const { conversationId, messageId } = event.data;
  const verdict = await checkConversationIdle({ conversationId, messageId });
  await match(verdict)
    .with({ kind: "idle" }, () =>
      emit([
        {
          name: "conversation/idle",
          id: `${event.id}:idle-timer:emit-idle`,
          data: { conversationId },
        },
      ]),
    )
    .with({ kind: "not_idle" }, async () => undefined)
    .exhaustive();
  return verdict;
}
