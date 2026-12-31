import { ok, type Result } from "neverthrow";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import { fireEvent } from "../scheduling/fire-event.js";
import type { AgentStore } from "../store/index.js";
import type { Handover } from "./handover.js";
import { type OweInBatchesDeps, oweInBatches } from "./owe-again.js";

export interface RearmScheduledFiresDeps extends OweInBatchesDeps {
  agentStore: Pick<AgentStore, "listOwedFires">;
}

/**
 * The scheduled fires' re-arm: every task's or skill's fire still `owed` owes
 * its event again, under the slot's id. Admission, or the skill's claim, skips
 * one past its deadline. Resolves to the number of fires owed.
 */
export async function rearmScheduledFires(
  deps: RearmScheduledFiresDeps,
  handover: Handover,
): Promise<Result<number, DispatchError>> {
  const fires = await deps.runInTx((tx) =>
    deps.agentStore.listOwedFires(tx, { createdBefore: handover.createdAt }),
  );
  return ok(await oweInBatches(deps, "scheduled-task-fire", fires.map(fireEvent)));
}
