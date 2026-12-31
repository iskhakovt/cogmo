import { err, ok, type Result } from "neverthrow";
import {
  findPrivateConversation,
  type PrivateConversationError,
} from "../../agent/conversation/find-private-conversation.js";
import type { AgentStore } from "../../agent/store/index.js";
import type { Transaction } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { Session, TransportStore } from "../store/index.js";
import type { ChannelSessionReceive } from "../store/schema.js";

export interface ResumeSessionDeps {
  transportStore: Pick<TransportStore, "swapSession">;
  agentStore: Pick<AgentStore, "getConversation">;
}

export interface ResumeSessionArgs {
  channelId: string;
  platformAddress: string;
  /** The caller; the conversation must be theirs. */
  userId: string;
  conversationId: string;
  receive: ChannelSessionReceive;
}

/**
 * The `resume` transition (design/transport/sessions.md → Lifecycle): swap
 * the address onto an existing private conversation of the caller's,
 * closing whatever was active there — `/resume`, the Web UI's stream open,
 * and a boundary hold resolved as resume.
 */
export async function resumeSession(
  deps: ResumeSessionDeps,
  tx: Transaction,
  args: ResumeSessionArgs,
): Promise<Result<Session, PrivateConversationError>> {
  const conv = await findPrivateConversation(deps, tx, {
    conversationId: args.conversationId,
    userId: args.userId,
    notPrivateReason: "cannot resume non-private conversation",
  });
  if (conv.isErr()) return err(conv.error);
  const swapped = await deps.transportStore.swapSession(tx, args.channelId, args.platformAddress, {
    conversationId: conv.value.id,
    receive: args.receive,
  });
  if (swapped.closedIds.length > 0) {
    logger.info(
      {
        platformAddress: args.platformAddress,
        sessionId: swapped.session.id,
        closedSessionIds: swapped.closedIds,
      },
      "resume closed the address's active session",
    );
  }
  return ok(swapped.session);
}
