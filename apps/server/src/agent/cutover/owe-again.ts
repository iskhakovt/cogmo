import * as R from "remeda";
import type { Transaction, Transactor } from "../../db/index.js";
import type { OwedEvent } from "../../temporal/owed/events.js";
import {
  type OwedEventStore,
  type RecordedEvent,
  type RecordOutcome,
  refusedOf,
} from "../../temporal/store/index.js";
import { reportRefused } from "./report-refused.js";

export type OweAgainStore = Pick<OwedEventStore, "record" | "findRecorded">;

/**
 * Owe `events` under ids an earlier pass, build or emitter may have recorded.
 * A recorded one stays as it is, pending or refused, whatever its payload:
 * the relay or an operator settles it, and `record` throws on a payload that
 * differs. One outcome per event.
 */
export async function oweAgain(
  tx: Transaction,
  owedEvents: OweAgainStore,
  events: ReadonlyArray<OwedEvent>,
): Promise<ReadonlyArray<RecordedEvent | RecordOutcome>> {
  const recorded = await owedEvents.findRecorded(
    tx,
    events.map(({ id }) => id),
  );
  const fresh = events.filter(({ id }) => !recorded.has(id));
  return [...recorded.values(), ...(await owedEvents.record(tx, fresh))];
}

export interface OweInBatchesDeps {
  runInTx: Transactor;
  owedEvents: OweAgainStore;
  /** The events of one transaction, whose statements bind parameters for each. */
  owedBatch: number;
}

/**
 * {@link oweAgain} for all of a step's events, a transaction per batch. A pass
 * that stops between two is completed by the next. Resolves to the number
 * owed; the refused ones are logged for `step` and not counted.
 */
export async function oweInBatches(
  deps: OweInBatchesDeps,
  step: string,
  events: ReadonlyArray<OwedEvent>,
): Promise<number> {
  let owed = 0;
  for (const batch of R.chunk(events, deps.owedBatch)) {
    const refused = refusedOf(await deps.runInTx((tx) => oweAgain(tx, deps.owedEvents, batch)));
    reportRefused(step, refused);
    owed += batch.length - refused.length;
  }
  return owed;
}
