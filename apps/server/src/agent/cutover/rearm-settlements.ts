import { ok, type Result } from "neverthrow";
import { buildTurnSettledEvent } from "../../temporal/events.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import type { AgentStore } from "../store/index.js";
import type { Handover } from "./handover.js";
import { type OweInBatchesDeps, oweInBatches } from "./owe-again.js";

export interface RearmSettlementsDeps extends OweInBatchesDeps {
  agentStore: Pick<AgentStore, "listUnconsumedSettlements">;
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
  const unconsumed = await deps.runInTx((tx) =>
    deps.agentStore.listUnconsumedSettlements(tx, { createdBefore: handover.createdAt }),
  );
  return ok(await oweInBatches(deps, "turn-settlement", unconsumed.map(buildTurnSettledEvent)));
}
