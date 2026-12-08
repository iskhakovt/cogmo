import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { DispatchError, Dispatcher } from "../../temporal/flow/dispatcher.js";
import { gatePendingEvent } from "../pipeline/gate-functions.js";
import type { PipelineRunStore } from "../pipeline/store/index.js";
import type { CutoverBounds } from "./run-cutover.js";

export interface RearmGateWaitersDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "listRunsAt">;
  /** The dispatcher on the Temporal client: the re-arm reaches Temporal alone. */
  dispatcher: Pick<Dispatcher, "startRun">;
}

/**
 * The gate waiter's re-arm: for every run parked at `waiting_gate` before the
 * cutover row, the waiter of the gate it is parked on, with the gate's full
 * timeout and reminder count from its pinned definition. Started directly as
 * `pipeline-gate-waiter:<gateKey>` with the event the stage runner emits:
 * emitting it would post the gate's keyboard again. A rerun lands on the same
 * run id, which the server refuses as a duplicate.
 * Resolves to the number of waiters started.
 */
export async function rearmGateWaiters(
  deps: RearmGateWaitersDeps,
  bounds: CutoverBounds,
): Promise<Result<number, DispatchError>> {
  const parked = await deps.runInTx((tx) =>
    deps.runStore.listRunsAt(tx, { status: "waiting_gate", createdBefore: bounds.cutoverAt }),
  );
  let started = 0;
  for (const { run, definition } of parked) {
    const stage = definition.compiled.stages.find((s) => s.id === run.currentStage);
    if (stage?.kind !== "gate" || stage.gate === undefined) {
      // The stage runner parks only on a gate stage with its configuration.
      logger.error(
        { runId: run.id, stageId: run.currentStage },
        "cutover: a run parked at waiting_gate is not on a gate stage of its definition",
      );
      continue;
    }
    const { name, id, data } = gatePendingEvent({
      runId: run.id,
      conversationId: run.conversationId,
      pipelineName: definition.name,
      stageId: stage.id,
      prompt: stage.instructions ?? "",
      iteration: run.iteration,
      gate: stage.gate,
    });
    const result = await deps.dispatcher.startRun("pipeline-gate-waiter", { name, id, data });
    if (result.isErr()) return err(result.error);
    started++;
  }
  return ok(started);
}
