import { err, ok, type Result } from "neverthrow";
import type { Transaction, Transactor } from "../../db/index.js";
import type { DispatchError, Dispatcher } from "../../temporal/flow/dispatcher.js";
import { responseReadyId } from "../handle-message/announce-reply.js";
import type { AgentStore } from "../store/index.js";
import { type Handover, rearmsAfter } from "./handover.js";

export interface RearmIdleTimersDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "listConversationsAnsweredSince">;
  /** The dispatcher on the Temporal client: the re-arm reaches Temporal alone. */
  dispatcher: Pick<Dispatcher, "emit">;
  idleTimeoutMs: number;
}

/** The newest reply of each conversation {@link rearmIdleTimers} re-arms. */
export async function listIdleReplies(
  tx: Transaction,
  { agentStore, idleTimeoutMs }: Pick<RearmIdleTimersDeps, "agentStore" | "idleTimeoutMs">,
  handover: Handover,
): Promise<ReadonlyArray<{ conversationId: string; messageId: string }>> {
  const after = rearmsAfter(handover, idleTimeoutMs);
  if (after === null) return [];
  return agentStore.listConversationsAnsweredSince(tx, { after, before: handover.createdAt });
}

/**
 * The idle timer's re-arm: `response/ready` for the newest reply of each
 * conversation answered within the handover's reach, whose window before the
 * stop is the idle timeout, and before the handover, every bound exclusive, as
 * `response-ready-<messageId>`, the id the turn announces it with. An open
 * window drops an arrival no newer than its newest, so a re-arm run twice
 * before the worker starts lands once. Resolves to the number of replies
 * re-armed.
 */
export async function rearmIdleTimers(
  deps: RearmIdleTimersDeps,
  handover: Handover,
): Promise<Result<number, DispatchError>> {
  const replies = await deps.runInTx((tx) => listIdleReplies(tx, deps, handover));
  for (const { conversationId, messageId } of replies) {
    const emitted = await deps.dispatcher.emit([
      {
        name: "response/ready",
        id: responseReadyId(messageId),
        data: { conversationId, messageId },
      },
    ]);
    if (emitted.isErr()) return err(emitted.error);
  }
  return ok(replies.length);
}
