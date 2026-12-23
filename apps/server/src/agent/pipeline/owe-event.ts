import type { Transaction } from "../../db/index.js";
import type { OwedEvent } from "../../temporal/owed/events.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";

/**
 * Record a run's event whose id this transaction is the first to reach: a run
 * reaches each cursor and each waiter generation once, and settles each gate
 * once. A row already refused under it is a bug.
 */
export async function oweFreshEvent(
  owedEvents: Pick<OwedEventStore, "record">,
  tx: Transaction,
  event: OwedEvent,
): Promise<void> {
  const [refused] = refusedOf(await owedEvents.record(tx, [event]));
  if (refused !== undefined) {
    throw new Error(`${refused.eventId} was recorded before and refused (${refused.reason})`);
  }
}
