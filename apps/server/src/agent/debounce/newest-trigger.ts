import type { Transactor } from "../../db/index.js";
import type { Durable } from "../../inngest/durable.js";
import type { TransportStore } from "../../transport/store/index.js";

export interface NewestTriggerDeps {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "getNewestInboundId">;
}

/**
 * The inbound a debounce window fires with: the conversation's newest
 * committed inbound, or the event's own when that is newer or there is none.
 * An `inbound/arrived` can reach a window late, after newer inbounds (a relayed
 * owed event), and a window hands its run only the last event it received;
 * the newest row keeps that late arrival from standing in for a newer message
 * that admission would otherwise skip as `stale`.
 *
 * Step: `newest-inbound`, whose memo the emit reads on every invocation.
 */
export async function newestTrigger(
  step: Pick<Durable, "run">,
  deps: NewestTriggerDeps,
  args: { conversationId: string; inboundMessageId: string },
): Promise<string> {
  const newest = await step.run("newest-inbound", () =>
    deps.runInTx((tx) => deps.transportStore.getNewestInboundId(tx, args.conversationId)),
  );
  // UUIDv7 ids order by allocation, so string order is age order.
  return newest !== null && newest > args.inboundMessageId ? newest : args.inboundMessageId;
}
