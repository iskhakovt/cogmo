/**
 * `pipeline-gate-prompt`: posts a parked gate's Approve / Cancel keyboard to
 * every active session on the run's conversation, as a `post_pipeline_gate`
 * action of the session's channel (design/transport/adapters.md → Channel
 * actions). A channel whose adapter doesn't post gates answers `unsupported`.
 * Its names and instructions are read from the run's pinned definition, not
 * carried on the event, and only while the run is parked on the gate, whatever
 * its waiter: a prompt delayed past a resume still posts. Only the park's
 * event, waiter 0, posts: a later waiter's gate has its keyboard, or did not
 * need one to resolve. Tried once: the gate's waiter owns the timeout, so a
 * post that fails or never happens cannot wedge the run, and a retry could
 * post it twice.
 */

import type { GatePrompt } from "../agent/pipeline/load-gate-prompt.js";
import type { Transactor } from "../db/index.js";
import type { PipelineGatePendingData } from "../inngest/events.js";
import { defineFunction, type RegisteredFunction } from "../temporal/flow/define.js";
import type { ChannelActionResult, ChannelActions } from "./channel-actions.js";
import type { TransportStore } from "./store/index.js";

export const pipelineGatePromptFunction: RegisteredFunction = defineFunction({
  id: "pipeline-gate-prompt",
  trigger: "pipeline/gate.pending",
  where: (gate) => gate.waiter === 0,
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
  /** What the gate's message says, or null when the run isn't parked on it. */
  loadGatePrompt(args: { runId: string; gateKey: string }): Promise<GatePrompt | null>;
}

export function createPipelineGatePromptActivities(
  deps: PipelineGatePromptDeps,
): PipelineGatePromptActivities {
  return {
    async postPipelineGatePrompt(gate) {
      const prompt = await deps.loadGatePrompt({ runId: gate.runId, gateKey: gate.gateKey });
      if (prompt === null) return [];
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
          ...prompt,
          timeoutMs: gate.timeoutMs,
        });
        posts.push({ channelId, result });
      }
      return posts;
    },
  };
}
