import type { Transaction } from "../../db/index.js";
import type { RoutingContext } from "../../transport/delivery-router.js";
import type { AgentStore } from "../store/index.js";
import type { Turn } from "../store/turns.js";
import { turnRouting } from "./inbound-batch.js";

/**
 * The routing a turn activity streams under: the turn's `execution_key` as
 * the stream key, its batch's routing, and the profile's presentation knobs,
 * read when the activity runs (design/turn-workflow.md → Streaming and
 * delivery).
 */
export async function turnStreamContext(
  tx: Transaction,
  agentStore: Pick<AgentStore, "getConversation" | "getProfile">,
  turn: Turn,
  profileId: string,
): Promise<RoutingContext> {
  const conversation = await agentStore.getConversation(tx, turn.conversationId);
  if (conversation === undefined) throw new Error(`no conversation ${turn.conversationId}`);
  const profile = await agentStore.getProfile(tx, profileId);
  return {
    conversationId: turn.conversationId,
    streamKey: turn.executionKey,
    isPrivate: conversation.isPrivate,
    routing: turnRouting(turn.batchSource, turn.inboundIds),
    ...(profile !== undefined && {
      streamOpts: { chunkChars: profile.streamChunkChars, allowEdits: profile.streamEdits },
    }),
  };
}
