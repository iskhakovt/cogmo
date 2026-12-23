/**
 * Move a run parked at `waiting_gate` to its next gate waiter, owing that
 * waiter's `pipeline/gate.pending` in the same transaction
 * (design/stage-workflow.md → Ids and events). The new waiter runs the gate's
 * full timeout and reminders; the one it replaces stops at its next check. No
 * keyboard is posted: `pipeline-gate-prompt` takes waiter 0 alone.
 *
 * The caller names the waiter to replace from a read of its own, ahead of this
 * transaction: a serialization retry re-reads the run, which may have passed
 * to another gate, and must not move that one.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { gatePendingEvent } from "./gate-functions.js";
import { oweFreshEvent } from "./owe-event.js";
import type { GateWaiterCursor, NextGateWaiter, PipelineRunStore } from "./store/index.js";

export interface StartNextGateWaiterDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition" | "nextGateWaiter">;
  owedEvents: Pick<OwedEventStore, "record">;
}

export async function startNextGateWaiter(
  deps: StartNextGateWaiterDeps,
  from: GateWaiterCursor,
): Promise<NextGateWaiter> {
  return deps.runInTx(async (tx): Promise<NextGateWaiter> => {
    const loaded = await deps.runStore.getRunWithDefinition(tx, from.runId);
    if (!loaded) return { kind: "not_found" };
    const { run, definition } = loaded;
    const next = await deps.runStore.nextGateWaiter(tx, from);
    return match(next)
      .with({ kind: "moved" }, async (moved) => {
        const gate = definition.compiled.stages[from.stageIndex]?.gate;
        // A run parks only on a gate stage with its configuration, and the
        // boot guard refuses an earlier release's run parked elsewhere.
        if (gate === undefined) {
          throw new Error(`run ${run.id} is parked at stage ${from.stageIndex}, which has no gate`);
        }
        await oweFreshEvent(
          deps.owedEvents,
          tx,
          gatePendingEvent({
            runId: run.id,
            conversationId: run.conversationId,
            stageIndex: from.stageIndex,
            iteration: from.iteration,
            waiter: moved.waiter,
            gate,
          }),
        );
        return moved;
      })
      .with(
        { kind: "superseded" },
        { kind: "gate_moved" },
        { kind: "not_parked" },
        { kind: "not_found" },
        async (left) => left,
      )
      .exhaustive();
  });
}
