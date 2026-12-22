import { match } from "ts-pattern";
import type { TransportStore } from "../../transport/store/index.js";
import { type PersistTurnRowsDeps, persistTurnRows } from "./persist-turn-rows.js";
import type { PersistTurnArgs, PersistTurnVerdict } from "./turn-activities.js";

export interface PersistTurnDeps extends PersistTurnRowsDeps {
  transportStore: PersistTurnRowsDeps["transportStore"] &
    Pick<TransportStore, "listOwedReplyDeliveries">;
}

/**
 * `persistTurn` (design/turn-workflow.md → Activities): Complete through
 * {@link persistTurnRows}, then the reply's delivery rows still `owed`, in
 * the order the workflow delivers them, read on a replay of a committed
 * Complete too, so a retry after a lost result still delivers what the
 * first attempt owed.
 */
export async function persistTurn(
  deps: PersistTurnDeps,
  args: PersistTurnArgs,
): Promise<PersistTurnVerdict> {
  const persisted = await persistTurnRows(deps, args);
  return match(persisted)
    .returnType<Promise<PersistTurnVerdict>>()
    .with({ kind: "persisted" }, async ({ replyMessageId, clearedCooldownEpoch, stage }) => {
      const owed = await deps.runInTx((tx) =>
        deps.transportStore.listOwedReplyDeliveries(tx, replyMessageId),
      );
      return {
        kind: "persisted",
        replyMessageId,
        clearedCooldownEpoch,
        owedDeliveryIds: owed.map(({ id }) => id),
        stage,
      };
    })
    .with({ kind: "turn_failed" }, async () => ({ kind: "turn_failed" }))
    .exhaustive();
}
