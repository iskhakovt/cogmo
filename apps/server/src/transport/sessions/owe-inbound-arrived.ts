import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { buildInboundArrivedEvent } from "../../temporal/events.js";
import type { OwedEventStore } from "../../temporal/store/index.js";

/**
 * Owe the `inbound/arrived` of an inbound row this transaction inserted
 * (design/owed-events.md). Its id derives from that row, so nothing recorded
 * it before: a refusal is an invariant violation.
 */
export async function oweInboundArrived(
  owedEvents: Pick<OwedEventStore, "record">,
  tx: Transaction,
  args: { conversationId: string; inboundMessageId: string },
): Promise<void> {
  const recorded = await owedEvents.record(tx, [buildInboundArrivedEvent(args)]);
  for (const owed of recorded) {
    match(owed)
      .with({ kind: "owed" }, () => undefined)
      .with({ kind: "refused" }, ({ eventId }) => {
        throw new Error(`owed event ${eventId} refused before its inbound existed`);
      })
      .exhaustive();
  }
}
