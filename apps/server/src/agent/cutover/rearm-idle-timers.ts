import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import type { DispatchError, Dispatcher } from "../../temporal/flow/dispatcher.js";
import { responseReadyId } from "../handle-message/announce-reply.js";
import type { AgentStore } from "../store/index.js";
import type { CutoverBounds } from "./run-cutover.js";

/** How far before the cutover row a re-armed reply may be (design/orchestration-temporal.md → Cutover → Boot). */
const CUTOVER_REARM_CAP_MS = 24 * 60 * 60 * 1000;

export interface RearmIdleTimersDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "listConversationsAnsweredSince">;
  /** The dispatcher on the Temporal client: the re-arm reaches Temporal alone. */
  dispatcher: Pick<Dispatcher, "emit">;
  idleTimeoutMs: number;
}

/**
 * The idle timer's re-arm: `response/ready` for the newest reply of each
 * conversation answered within the idle timeout before the stop and within
 * `CUTOVER_REARM_CAP_MS` before the cutover row, among replies before the row,
 * every bound exclusive, as `response-ready-<messageId>`, the id the turn
 * announces it with. An open window drops an arrival no newer than its newest,
 * so a re-arm run twice before the worker starts lands once.
 * Resolves to the number of replies re-armed.
 */
export async function rearmIdleTimers(
  deps: RearmIdleTimersDeps,
  bounds: CutoverBounds,
): Promise<Result<number, DispatchError>> {
  if (bounds.stop === null) return ok(0);
  const after = new Date(
    Math.max(
      bounds.stop.getTime() - deps.idleTimeoutMs,
      bounds.cutoverAt.getTime() - CUTOVER_REARM_CAP_MS,
    ),
  );
  const replies = await deps.runInTx((tx) =>
    deps.agentStore.listConversationsAnsweredSince(tx, { after, before: bounds.cutoverAt }),
  );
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
