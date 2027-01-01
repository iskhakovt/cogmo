import type { Result } from "neverthrow";
import type { Transaction } from "../../db/index.js";
import type { ConversationStore } from "../store/conversations.js";
import {
  type Conversation,
  findPrivateConversation,
  type PrivateConversationError,
} from "./find-private-conversation.js";

/**
 * The conversation whose page shows `userId` what waits for an answer, and
 * takes the answer: their own, and private. What is listed and what may be
 * answered from there both go by this.
 */
export function findPageConversation(
  deps: { agentStore: Pick<ConversationStore, "getConversation"> },
  tx: Transaction,
  args: { conversationId: string; userId: string },
): Promise<Result<Conversation, PrivateConversationError>> {
  return findPrivateConversation(deps, tx, {
    ...args,
    notPrivateReason: "questions of a non-private conversation are asked in its own thread",
  });
}
