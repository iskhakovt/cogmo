/**
 * `pipeline-gate-prompt`: posts a parked gate's Approve / Cancel keyboard to
 * every active session on the run's conversation, as a `post_pipeline_gate`
 * action of the session's channel (design/transport/adapters.md → Channel
 * actions). A channel whose adapter doesn't post gates answers `unsupported`.
 * Tried once: the gate's waiter owns the timeout, so a post that fails or
 * never happens cannot wedge the run, and a retry could post it twice.
 */

import type { Transactor } from "../db/index.js";
import type { PipelineGatePendingData } from "../inngest/events.js";
import { defineFunction, type RegisteredFunction } from "../temporal/flow/define.js";
import type { ChannelActionResult, ChannelActions } from "./channel-actions.js";
import type { TransportStore } from "./store/index.js";

export const pipelineGatePromptFunction: RegisteredFunction = defineFunction({
  id: "pipeline-gate-prompt",
  trigger: "pipeline/gate.pending",
  workflowType: "pipelineGatePromptWorkflow",
});

/** One session's post: its channel, and that channel's verdict. */
export interface GatePromptPost {
  channelId: string;
  result: ChannelActionResult<"post_pipeline_gate">;
}

export interface PipelineGatePromptActivities {
  postPipelineGatePrompt(gate: PipelineGatePendingData): Promise<GatePromptPost[]>;
}

export interface PipelineGatePromptDeps {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "getActiveSessionsForConversation">;
  channelActions: ChannelActions;
}

export function createPipelineGatePromptActivities(
  deps: PipelineGatePromptDeps,
): PipelineGatePromptActivities {
  return {
    async postPipelineGatePrompt(gate) {
      const sessions = await deps.runInTx((tx) =>
        deps.transportStore.getActiveSessionsForConversation(tx, gate.conversationId),
      );
      const posts: GatePromptPost[] = [];
      for (const { channelId, platformAddress } of sessions) {
        const result = await deps.channelActions.perform(channelId, {
          kind: "post_pipeline_gate",
          platformAddress,
          runId: gate.runId,
          gateKey: gate.gateKey,
          pipelineName: gate.pipelineName,
          stageId: gate.stageId,
          prompt: gate.prompt,
          timeoutMs: gate.timeoutMs,
        });
        posts.push({ channelId, result });
      }
      return posts;
    },
  };
}
