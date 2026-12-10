/**
 * One run of `recover-conversation` (`recover-conversation.ts`): the keyed
 * cooldown write, then what an armed cooldown owes, through the `emit`
 * activity. The write's result is in history, so a run that dies before the
 * emit resumes into it. `conversation/cooldown/lapse-armed` goes out only for
 * a streak's first failure (design/turn-batching.md → After a failure).
 */

import { log, proxyActivities } from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { FlowActivities } from "../temporal/flow/activities.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import {
  COOLDOWN_LAPSE_CAPS,
  cooldownEnteredEventId,
  cooldownLapseArmedEventId,
} from "./cooldown.js";
import type { RecoverConversationActivities } from "./recover-conversation.js";

const { writeConversationCooldown } = proxyActivities<RecoverConversationActivities>({
  // One transaction behind the conversation write.
  startToCloseTimeout: "30s",
  // Keyed, so a retry after the commit returns what was recorded and a crash before completion still emits.
  retry: { maximumAttempts: 5 },
});

const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

export type RecoverConversationResult =
  | { status: "cooldown_armed"; cooldownSeconds: number; consecutiveFailures: number }
  | { status: "skipped"; reason: "conversation_not_found" | "turn_settled" | "write_superseded" };

export async function recoverConversationWorkflow(
  event: FlowEventOf<"conversation/errored">,
): Promise<RecoverConversationResult> {
  const { conversationId, runId, errorClass } = event.data;
  const written = await writeConversationCooldown({
    conversationId,
    runId,
    writeKey: event.id,
    errorClass,
  });
  if (!written.ok) {
    log.warn("recover-conversation: conversation not found", { conversationId, runId });
    return { status: "skipped", reason: "conversation_not_found" };
  }
  return match(written.value)
    .returnType<Promise<RecoverConversationResult>>()
    .with({ kind: "settled" }, async ({ status }) => {
      // The turn completed (its reply committed before the failure) or
      // another report failed it: no cooldown, nothing to announce.
      log.warn("recover-conversation: the run's turn already settled; cooldown not armed", {
        conversationId,
        runId,
        turnStatus: status,
      });
      return { status: "skipped", reason: "turn_settled" };
    })
    .with({ kind: "superseded" }, async () => {
      // A late attempt of a write a later report's write has replaced: its
      // emits went out with the attempt that completed.
      log.warn("recover-conversation: the write was superseded; nothing written", {
        conversationId,
        runId,
      });
      return { status: "skipped", reason: "write_superseded" };
    })
    .with({ kind: "armed" }, async ({ state, causeClass }) => {
      const { lastErroredAt, cooldownSeconds, consecutiveFailures } = state;
      await emit([
        {
          name: "conversation/cooldown/entered",
          id: cooldownEnteredEventId(runId),
          data: {
            conversationId,
            runId,
            lastErroredAt,
            cooldownSeconds,
            consecutiveFailures,
            causeClass,
          },
        },
        ...(consecutiveFailures === 1
          ? [
              {
                name: "conversation/cooldown/lapse-armed" as const,
                id: cooldownLapseArmedEventId(event.id),
                data: {
                  conversationId,
                  writeKey: event.id,
                  cooldownSeconds,
                  ...COOLDOWN_LAPSE_CAPS,
                },
              },
            ]
          : []),
      ]);
      return { status: "cooldown_armed", cooldownSeconds, consecutiveFailures };
    })
    .exhaustive();
}
