import type { Transactor } from "../../db/index.js";
import type { PipelineRunStore } from "./store/index.js";

export interface LoadGateInstructionsDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition">;
}

/**
 * A gate stage's instructions from the definition version the run pinned,
 * `""` for a gate with none, or null when the run or the stage is gone.
 */
export async function loadGateInstructions(
  deps: LoadGateInstructionsDeps,
  args: { runId: string; stageId: string },
): Promise<string | null> {
  const loaded = await deps.runInTx((tx) => deps.runStore.getRunWithDefinition(tx, args.runId));
  const stage = loaded?.definition.compiled.stages.find((s) => s.id === args.stageId);
  return stage === undefined ? null : (stage.instructions ?? "");
}
