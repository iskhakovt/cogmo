import type { Transactor } from "../../db/index.js";
import type { TransportStore } from "../../transport/store/index.js";

export interface NewestTriggerDeps {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "getNewestInboundId">;
}

/**
 * The inbound a debounce window's run fires with: the conversation's newest
 * committed chat inbound, or the handed event's own when that is newer or
 * there is none. An `inbound/arrived` can open a window late, after newer
 * inbounds whose own window already fired (a relayed owed event); the newest
 * row keeps that late arrival from standing in for a newer message, whose
 * trigger the cooldown notice reads.
 */
export async function newestTrigger(
  deps: NewestTriggerDeps,
  args: { conversationId: string; inboundMessageId: string },
): Promise<string> {
  const newest = await deps.runInTx((tx) =>
    deps.transportStore.getNewestInboundId(tx, args.conversationId),
  );
  // UUIDv7 ids order by allocation, so string order is age order.
  return newest !== null && newest > args.inboundMessageId ? newest : args.inboundMessageId;
}
