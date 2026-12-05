import type { Transactor } from "../../db/index.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { AgentStore } from "../store/index.js";

/** Why the idle timer's fire found the conversation still active. */
export type NotIdleReason = "conversation_missing" | "recent_message" | "unanswered_inbound";

export type IdleVerdict = { kind: "idle" } | { kind: "not_idle"; reason: NotIdleReason };

export interface CheckConversationIdleDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "getConversationStats" | "getLastAssistantMessage">;
  transportStore: Pick<TransportStore, "getUnbatchedInbound">;
  idleTimeoutMs: number;
  now: () => Date;
}

/**
 * The idle timer's fire-time check (design/orchestration-temporal.md → Event
 * fan-out): the conversation is idle when its newest message is at least the
 * idle timeout old and no chat inbound waits past its newest reply's cursor.
 * The ordered cancel that closes the timer's window is an optimization; this
 * read of the rows decides.
 */
export async function checkConversationIdle(
  deps: CheckConversationIdleDeps,
  args: { conversationId: string },
): Promise<IdleVerdict> {
  const { conversationId } = args;
  const notIdle = (reason: NotIdleReason): IdleVerdict => ({ kind: "not_idle", reason });
  return deps.runInTx(async (tx) => {
    const stats = await deps.agentStore.getConversationStats(tx, conversationId);
    if (stats === undefined) return notIdle("conversation_missing");
    if (
      stats.lastMessageAt !== null &&
      deps.now().getTime() - stats.lastMessageAt.getTime() < deps.idleTimeoutMs
    ) {
      return notIdle("recent_message");
    }
    const lastAssistant = await deps.agentStore.getLastAssistantMessage(tx, conversationId);
    const waiting = await deps.transportStore.getUnbatchedInbound(
      tx,
      conversationId,
      lastAssistant?.lastInboundMessageId ?? null,
    );
    return waiting.length > 0 ? notIdle("unanswered_inbound") : { kind: "idle" };
  });
}
