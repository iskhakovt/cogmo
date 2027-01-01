/**
 * `pipeline-gate-prompt`: asks a parked gate's question in every active
 * session on the run's conversation, as a `post_question` action of the
 * session's channel (design/transport/adapters.md → Channel actions). A
 * channel whose adapter asks no questions answers `unsupported`.
 * Its names and instructions are read from the run's pinned definition, not
 * carried on the event, and only while the run is parked on the gate, whatever
 * its waiter: a prompt delayed past a resume still posts. Only the park's
 * event, waiter 0, posts: a later waiter posts none, even if the first post
 * was lost. Tried once: the gate's waiter owns the timeout, so a
 * post that fails or never happens cannot wedge the run, and a retry could
 * post it twice.
 */

import type { Question } from "../agent/question.js";
import type { PipelineGatePendingData } from "../temporal/events.js";
import { defineFunction, type RegisteredFunction } from "../temporal/flow/define.js";
import type { PerformOnSessionsDeps } from "./perform-on-sessions.js";
import { postQuestion, type QuestionPost } from "./post-question.js";

export const pipelineGatePromptFunction: RegisteredFunction = defineFunction({
  id: "pipeline-gate-prompt",
  trigger: "pipeline/gate.pending",
  where: (gate) => gate.waiter === 0,
  workflowType: "pipelineGatePromptWorkflow",
});

export interface PipelineGatePromptActivities {
  postPipelineGatePrompt(gate: PipelineGatePendingData): Promise<QuestionPost[]>;
}

export interface PipelineGatePromptDeps extends PerformOnSessionsDeps {
  /** What the gate asks, or null when the run isn't parked on it. */
  loadGateQuestion(args: { runId: string; gateKey: string }): Promise<Question | null>;
}

export function createPipelineGatePromptActivities(
  deps: PipelineGatePromptDeps,
): PipelineGatePromptActivities {
  return {
    async postPipelineGatePrompt({ conversationId, runId, gateKey }) {
      const question = await deps.loadGateQuestion({ runId, gateKey });
      if (question === null) return [];
      return postQuestion(deps, {
        conversationId,
        question,
        listed: true,
        ids: { runId, gateKey },
      });
    },
  };
}
