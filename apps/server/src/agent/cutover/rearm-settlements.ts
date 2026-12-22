import { ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { buildTurnSettledEvent } from "../../inngest/events.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import type { AgentStore } from "../store/index.js";
import type { Handover } from "./handover.js";
import { reportRefused } from "./report-refused.js";

export interface RearmSettlementsDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "listUnconsumedSettlements">;
  owedEvents: Pick<OwedEventStore, "record">;
}

/**
 * The settlement wakes' re-arm: `inbound/ready` owed under
 * `turn-settled-<turnId>` for every turn whose wake reads `owed` or
 * `redriven`, those abandoned just before included. The turn's status stays:
 * Consume takes either. Resolves to the number of wakes owed.
 */
export async function rearmSettlements(
  deps: RearmSettlementsDeps,
  handover: Handover,
): Promise<Result<number, DispatchError>> {
  const { owed, refused } = await deps.runInTx(async (tx) => {
    const unconsumed = await deps.agentStore.listUnconsumedSettlements(tx, {
      createdBefore: handover.createdAt,
    });
    const outcomes = await deps.owedEvents.record(tx, unconsumed.map(buildTurnSettledEvent));
    return { owed: unconsumed.length, refused: refusedOf(outcomes) };
  });
  reportRefused("turn-settlement", refused);
  return ok(owed - refused.length);
}
