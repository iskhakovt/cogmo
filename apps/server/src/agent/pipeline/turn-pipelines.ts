import { match } from "ts-pattern";
import type { LlmProviderResolver } from "../../llm/resolver.js";
import type { FeatureTurn } from "../turn-service.js";
import type { PipelineActivationRequest } from "./activation-request.js";
import {
  createPipelinesService,
  type PipelinesService,
  type PostActivation,
} from "./pipelines-service.js";
import { stageToolsOf } from "./stage-tools.js";
import type { StartPipelineRunDeps } from "./start-run.js";
import type { PipelineStore } from "./store/index.js";

export interface TurnPipelinesDeps extends StartPipelineRunDeps {
  pipelineStore: PipelineStore;
  resolveProvider: LlmProviderResolver;
  /** Shows a conversation's chats the preview `activate_pipeline` asks about. */
  postActivation: (args: {
    conversationId: string;
    request: PipelineActivationRequest;
  }) => ReturnType<PostActivation>;
}

/**
 * The pipelines a turn's tools reach. A pipeline stage's turn gets none: it
 * defines, activates and starts no pipeline (design/pipelines.md → Safety).
 */
export function turnPipelines(
  deps: TurnPipelinesDeps,
  turn: FeatureTurn,
): PipelinesService | undefined {
  return match(turn.batchSource)
    .with("user", "scheduled", () =>
      createPipelinesService({
        runInTx: deps.runInTx,
        store: deps.pipelineStore,
        userId: turn.userId,
        resolveProvider: deps.resolveProvider,
        model: turn.model,
        // A definition can't name a tool the profile can't see or a stage would be refused.
        validation: {
          availableTools: stageToolsOf(turn.tools, turn.liveTools),
          knownEventSources: [],
        },
        postActivation: (request) =>
          deps.postActivation({ conversationId: turn.conversationId, request }),
        run: { deps, profileId: turn.profileId },
      }),
    )
    .with("pipeline", () => undefined)
    .exhaustive();
}
