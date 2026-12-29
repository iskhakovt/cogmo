import { match } from "ts-pattern";
import type { TransportStore } from "../../transport/store/index.js";
import { type PersistTurnRowsDeps, persistTurnRows } from "./persist-turn-rows.js";
import type { PersistTurnArgs, PersistTurnVerdict } from "./turn-activities.js";

export interface PersistTurnDeps extends PersistTurnRowsDeps {
  transportStore: PersistTurnRowsDeps["transportStore"] &
    Pick<TransportStore, "listOwedReplyDeliveries">;
  /** Tells the Web UI's tabs that the turn's reply is in history: `WebStreamRegistry.replyStored`. */
  replyStored: (reply: { conversationId: string; streamKey: string }) => void;
}

/**
 * `persistTurn` (design/turn-workflow.md → Activities): Complete through
 * {@link persistTurnRows}, then the reply's delivery rows still `owed`, in
 * the order the workflow delivers them, read on a replay of a committed
 * Complete too, so a retry after a lost result still delivers what the
 * first attempt owed. The Web UI is told of the stored reply each time.
 */
export async function persistTurn(
  deps: PersistTurnDeps,
  args: PersistTurnArgs,
): Promise<PersistTurnVerdict> {
  const persisted = await persistTurnRows(deps, args);
  return match(persisted)
    .returnType<Promise<PersistTurnVerdict>>()
    .with({ kind: "persisted" }, async ({ replyMessageId, stage }) => {
      const { owed, turn } = await deps.runInTx(async (tx) => ({
        owed: await deps.transportStore.listOwedReplyDeliveries(tx, replyMessageId),
        turn: await deps.agentStore.getTurn(tx, args.turnId),
      }));
      if (turn === undefined) throw new Error(`persistTurn: no turn ${args.turnId}`);
      deps.replyStored({ conversationId: turn.conversationId, streamKey: turn.executionKey });
      return {
        kind: "persisted",
        replyMessageId,
        owedDeliveryIds: owed.map(({ id }) => id),
        stage,
      };
    })
    .with({ kind: "turn_failed" }, async () => ({ kind: "turn_failed" }))
    .exhaustive();
}
