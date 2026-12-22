import { ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { buildScheduledTaskFireEvent } from "../../inngest/events.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import type { AgentStore } from "../store/index.js";
import type { Handover } from "./handover.js";
import { reportRefused } from "./report-refused.js";

export interface RearmScheduledFiresDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "listOwedFires">;
  owedEvents: Pick<OwedEventStore, "record">;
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
  const { owed, refused } = await deps.runInTx(async (tx) => {
    const fires = await deps.agentStore.listOwedFires(tx, { createdBefore: handover.createdAt });
    const events = fires.map(({ taskId, scheduledFor }) =>
      buildScheduledTaskFireEvent({ taskId, scheduledFor: scheduledFor.toISOString() }),
    );
    const outcomes = await deps.owedEvents.record(tx, events);
    return { owed: events.length, refused: refusedOf(outcomes) };
  });
  reportRefused("scheduled-task-fire", refused);
  return ok(owed - refused.length);
}
