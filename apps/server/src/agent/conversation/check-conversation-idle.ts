import type { Transactor } from "../../db/index.js";
import type { AgentStore } from "../store/index.js";

/** Why the idle timer's fire found the conversation still active. */
export type NotIdleReason = "superseded" | "unanswered_inbound";

export type IdleVerdict = { kind: "idle" } | { kind: "not_idle"; reason: NotIdleReason };

export interface CheckConversationIdleDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "getLastAssistantMessage" | "hasWaitingInbound">;
}

/**
 * The idle timer's fire-time check (design/orchestration-temporal.md → Event
 * fan-out). The window fired a timeout after the reply `messageId`; the
 * conversation is idle for that fire when the reply is still its newest chat
 * reply and it has no waiting row: a `pending` or `claimed` chat inbound
 * (design/turn-batching.md → Admission). A newer reply arms its own window, so
 * no clock is read. Pipeline stage rows count as neither: the newest chat
 * reply skips them, and they are never waiting. The ordered cancel that
 * closes the window is an optimization; this read decides.
 */
export async function checkConversationIdle(
  deps: CheckConversationIdleDeps,
  args: { conversationId: string; messageId: string },
): Promise<IdleVerdict> {
  const { conversationId, messageId } = args;
  const notIdle = (reason: NotIdleReason): IdleVerdict => ({ kind: "not_idle", reason });
  return deps.runInTx(async (tx) => {
    const newest = await deps.agentStore.getLastAssistantMessage(tx, conversationId);
    if (newest?.id !== messageId) return notIdle("superseded");
    const waiting = await deps.agentStore.hasWaitingInbound(tx, conversationId);
    return waiting ? notIdle("unanswered_inbound") : { kind: "idle" };
  });
}
