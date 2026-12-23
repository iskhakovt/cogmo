import type { Transactor } from "../../db/index.js";
import { pipelineGateKey } from "../../temporal/events.js";
import type { PipelineRunStore } from "./store/index.js";

export interface LoadGatePromptDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition">;
}

/** What a gate's keyboard message says: its names, and its instructions, `""` for a gate with none. */
export interface GatePrompt {
  pipelineName: string;
  stageId: string;
  prompt: string;
}

/**
 * A gate's prompt from the definition version its run pinned, while the run is
 * parked at `gateKey`, whatever its waiter; null once it isn't.
 */
export async function loadGatePrompt(
  deps: LoadGatePromptDeps,
  args: { runId: string; gateKey: string },
): Promise<GatePrompt | null> {
  const loaded = await deps.runInTx((tx) => deps.runStore.getRunWithDefinition(tx, args.runId));
  if (!loaded) return null;
  const { run, definition } = loaded;
  const parked =
    run.status === "waiting_gate" &&
    pipelineGateKey(run.id, run.stageIndex, run.iteration) === args.gateKey;
  const stage = definition.compiled.stages[run.stageIndex];
  if (!parked || stage === undefined) return null;
  return {
    pipelineName: definition.name,
    stageId: stage.id,
    prompt: stage.instructions ?? "",
  };
}
