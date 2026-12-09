/** `pipeline-gate-prompt`'s run: one post per gate, through each session's channel. */

import { proxyActivities } from "@temporalio/workflow";
import type { FlowEventOf } from "../temporal/flow/types.js";
import type { GatePromptPost, PipelineGatePromptActivities } from "./pipeline-gate-prompt.js";

const { postPipelineGatePrompt } = proxyActivities<PipelineGatePromptActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

export async function pipelineGatePromptWorkflow(
  event: FlowEventOf<"pipeline/gate.pending">,
): Promise<GatePromptPost[]> {
  return postPipelineGatePrompt(event.data);
}
