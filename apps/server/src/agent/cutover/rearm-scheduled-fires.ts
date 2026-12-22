import { ok, type Result } from "neverthrow";
import { buildScheduledTaskFireEvent } from "../../temporal/events.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import type { AgentStore } from "../store/index.js";
import type { Handover } from "./handover.js";
import { type OweInBatchesDeps, oweInBatches } from "./owe-again.js";

export interface RearmScheduledFiresDeps extends OweInBatchesDeps {
  agentStore: Pick<AgentStore, "listOwedFires">;
}

/**
 * The scheduled fires' re-arm: every fire still `owed` owes its
 * `agent/scheduled-task.fire` again, under the slot's id. Admission skips one
 * past its deadline. Resolves to the number of fires owed.
 */
export async function rearmScheduledFires(
  deps: RearmScheduledFiresDeps,
  handover: Handover,
): Promise<Result<number, DispatchError>> {
  const fires = await deps.runInTx((tx) =>
    deps.agentStore.listOwedFires(tx, { createdBefore: handover.createdAt }),
  );
  const events = fires.map(({ taskId, scheduledFor }) =>
    buildScheduledTaskFireEvent({ taskId, scheduledFor: scheduledFor.toISOString() }),
  );
  return ok(await oweInBatches(deps, "scheduled-task-fire", events));
}
