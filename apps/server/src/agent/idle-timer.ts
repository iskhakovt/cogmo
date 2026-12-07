import { defineFunction, type RegisteredFunction } from "../temporal/flow/define.js";
import {
  type CheckConversationIdleDeps,
  checkConversationIdle,
  type IdleVerdict,
} from "./conversation/check-conversation-idle.js";

/**
 * Idle timer: a debounce window per conversation over `response/ready`,
 * ordered by the reply's message id, that `inbound/arrived` cancels when the
 * inbound orders above the reply. A window left quiet for `idleTimeoutMs`
 * fires `idleTimerWorkflow`, which emits `conversation/idle` when
 * `checkConversationIdle` agrees. See design/transport/sessions.md for why
 * engagement is conversation-level and not encoded on
 * `channel_sessions.status`.
 */
export function idleTimerFunction(idleTimeoutMs: number): RegisteredFunction {
  return defineFunction({
    id: "idle-timer",
    trigger: "response/ready",
    workflowType: "idleTimerWorkflow",
    debounce: {
      key: (data) => data.conversationId,
      order: (data) => data.messageId,
      // A window needs a positive period; a zero timeout fires right after the reply.
      periodMs: Math.max(idleTimeoutMs, 1),
      timeoutMs: null,
    },
    cancelOn: {
      event: "inbound/arrived",
      key: (data) => data.conversationId,
      order: (data) => data.inboundMessageId,
    },
  });
}

export interface IdleTimerActivities {
  checkConversationIdle(args: { conversationId: string; messageId: string }): Promise<IdleVerdict>;
}

export function createIdleTimerActivities(deps: CheckConversationIdleDeps): IdleTimerActivities {
  return { checkConversationIdle: (args) => checkConversationIdle(deps, args) };
}
