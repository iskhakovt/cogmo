import type { PipelineActivationRequest } from "../agent/pipeline/activation-request.js";
import { type PerformOnSessionsDeps, performOnSessions } from "./perform-on-sessions.js";
import type { ChannelAction } from "./types.js";

type PostPipelineActivation = Extract<ChannelAction, { kind: "post_pipeline_activation" }>;

/**
 * Show every active session of the conversation a pipeline's preview with its
 * Activate button. `posted` once one chat has it.
 */
export async function postPipelineActivation(
  deps: PerformOnSessionsDeps,
  { conversationId, request }: { conversationId: string; request: PipelineActivationRequest },
): Promise<"posted" | "no_channel" | "post_failed"> {
  const posts = await performOnSessions(deps, {
    conversationId,
    actionFor: (platformAddress): PostPipelineActivation => ({
      kind: "post_pipeline_activation",
      platformAddress,
      ...request,
    }),
    ids: { definitionId: request.definitionId },
  });
  const outcomes = posts.flatMap(({ result }) =>
    result.kind === "performed" ? [result.outcome] : [],
  );
  if (outcomes.includes("posted")) return "posted";
  return outcomes.length === 0 ? "no_channel" : "post_failed";
}
