import * as R from "remeda";
import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { AttachmentRejection } from "../../transport/store/schema.js";
import type { TranscriptStore } from "../store/index.js";
import type { TurnStore } from "../store/turns.js";
import { refOriginals } from "../stored-content.js";

/** A provider's refusal of a request that carried the turn's rows. */
export interface ProviderRefusal {
  status: number;
  /**
   * Whether the request was the first of its kind: the turn's first token
   * count, or its first iteration. A later one carried the rows after the
   * provider accepted them once.
   */
  first: boolean;
}

interface MarkTurnOriginalsDeps {
  agentStore: Pick<TranscriptStore, "getLastAssistantMessage" | "listUserRowsAfter"> &
    Pick<TurnStore, "findTurnByExecutionKey">;
  transportStore: Pick<TransportStore, "rejectAttachmentOriginals">;
}

/**
 * What a refusal says about the turn's attachments: a 413 is a request over
 * the size cap, which attachments reach, and a 400 a request the provider
 * can't read. Null when it marks nothing: another status, or a request after
 * one the provider accepted.
 */
export function rejectionOf(refusal: ProviderRefusal): AttachmentRejection | null {
  if (!refusal.first) return null;
  return match(refusal.status)
    .returnType<AttachmentRejection | null>()
    .with(400, () => "bad_request")
    .with(413, () => "too_large")
    .otherwise(() => null);
}

/**
 * Mark `rejection` on the originals the turn's rows carried, in `tx`
 * (design/transport/attachments.md → Rejected attachments), so the next turn
 * loads and re-batches them as the rejection placeholder. Its rows are the
 * user rows after the conversation's last reply up to the turn's own user
 * row (`turns.user_message_id`), by row id: its own and the failed batches it
 * re-sent. An original a later turn's row re-sent is left to that turn: its
 * reply shows the provider takes it, and its own refusal marks it. Returns
 * how many it marked; none for a turn with no user row, which sent nothing.
 */
export async function markTurnOriginals(
  tx: Transaction,
  deps: MarkTurnOriginalsDeps,
  args: { conversationId: string; executionKey: string; rejection: AttachmentRejection },
): Promise<number> {
  const { conversationId } = args;
  const turn = await deps.agentStore.findTurnByExecutionKey(tx, args.executionKey);
  const userRow = turn?.userMessageId ?? null;
  if (userRow === null) return 0;
  const lastReply = await deps.agentStore.getLastAssistantMessage(tx, conversationId);
  const rows = await deps.agentStore.listUserRowsAfter(tx, {
    conversationId,
    afterMessageId: lastReply?.id ?? null,
  });
  // UUIDv7 text compares in the order the rows were written.
  const [sent, later] = R.partition(rows, (row) => row.id <= userRow);
  const resent = new Set(later.flatMap(({ content }) => refOriginals(content)));
  const originals = sent
    .flatMap(({ content }) => refOriginals(content))
    .filter((path) => !resent.has(path));
  return deps.transportStore.rejectAttachmentOriginals(tx, originals, args.rejection);
}
