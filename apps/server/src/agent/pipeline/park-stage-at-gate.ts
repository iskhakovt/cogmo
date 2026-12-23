import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { gatePendingEvent } from "./gate-functions.js";
import { oweFreshEvent } from "./owe-event.js";
import type { ParkStageVerdict } from "./stage-activities.js";
import { stageStandingOf } from "./stage-standing.js";
import type { PipelineRunStore, StageCursor } from "./store/index.js";
import type { StageRunStore } from "./store/stage-runs.js";

export interface ParkStageAtGateDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition" | "parkAtGate">;
  stageRuns: Pick<StageRunStore, "lockStageRun">;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

/**
 * `parkStageAtGate`: a run in phase `none` at a gate stage → `waiting_gate`
 * at waiter 0, that waiter's `pipeline/gate.pending` owed with it. A run
 * already parked there is this park, applied before.
 */
export async function parkStageAtGate(
  deps: ParkStageAtGateDeps,
  cursor: StageCursor,
): Promise<ParkStageVerdict> {
  const verdict = await deps.runInTx(async (tx) => {
    const run = await deps.stageRuns.lockStageRun(tx, cursor.runId);
    return match(stageStandingOf(run, cursor))
      .returnType<Promise<ParkStageVerdict>>()
      .with({ at: "none" }, async ({ run: { status, conversationId } }) => {
        const loaded = await deps.runStore.getRunWithDefinition(tx, cursor.runId);
        const stage = loaded?.definition.compiled.stages[cursor.stageIndex];
        if (stage?.kind !== "gate") return { kind: "stale", status };
        const { gate } = stage;
        // The compiler's validation requires `gate` on a gate stage.
        if (gate === undefined) {
          throw new Error(`run ${cursor.runId}: gate stage ${cursor.stageIndex} configures none`);
        }
        const parked = await deps.runStore.parkAtGate(tx, cursor);
        if (parked.kind !== "transitioned") {
          throw new Error(`run ${cursor.runId}: read ${parked.kind} under its lock`);
        }
        const { runId, stageIndex, iteration } = cursor;
        await oweFreshEvent(
          deps.owedEvents,
          tx,
          gatePendingEvent({ runId, conversationId, stageIndex, iteration, waiter: 0, gate }),
        );
        return { kind: "parked" };
      })
      .with({ at: "gate" }, async () => ({ kind: "parked" }))
      .with({ at: P.union("turn", "ended", "over", "elsewhere") }, async ({ run: moved }) => ({
        kind: "stale",
        status: moved.status,
      }))
      .with({ at: "unknown" }, async ({ status }) => ({ kind: "stale", status }))
      .exhaustive();
  });
  if (verdict.kind === "parked") void deps.relay.wake();
  return verdict;
}
