import { err, ok, type Result } from "neverthrow";
import type { Transaction } from "../../db/index.js";
import type { ConversationStore } from "../store/conversations.js";

export type Conversation = NonNullable<Awaited<ReturnType<ConversationStore["getConversation"]>>>;

export type PrivateConversationError =
  { code: "conversation_not_found" } | { code: "access_denied"; reason: string };

/**
 * The guard on whatever takes a conversation out of the chat it is in: its
 * history, its alias, a resume elsewhere. It must be the user's own and
 * private, since others have spoken in one that isn't. `notPrivateReason` is
 * the caller's wording for that refusal.
 */
export async function findPrivateConversation(
  deps: { agentStore: Pick<ConversationStore, "getConversation"> },
  tx: Transaction,
  args: { conversationId: string; userId: string; notPrivateReason: string },
): Promise<Result<Conversation, PrivateConversationError>> {
  const conversation = await deps.agentStore.getConversation(tx, args.conversationId);
  if (!conversation) return err({ code: "conversation_not_found" });
  if (conversation.userId !== args.userId) {
    return err({ code: "access_denied", reason: "conversation not owned by caller" });
  }
  if (!conversation.isPrivate) {
    return err({ code: "access_denied", reason: args.notPrivateReason });
  }
  return ok(conversation);
}
