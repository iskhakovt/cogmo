import {
  type AttachmentBudget,
  type AttachmentLimits,
  attachmentBudget,
} from "../../llm/attachment-limits.js";
import { computeBudget, type ResolvedLimits, resolveLimits } from "../../llm/models.js";
import type { LlmProvider } from "../../llm/provider.js";
import { viewBytesFor } from "../../llm/request-size.js";
import type { LlmProviderResolver } from "../../llm/resolver.js";
import { type CompactionPolicy, compactionPolicy } from "../context.js";

export interface TurnModel {
  model: string;
  provider: LlmProvider;
  limits: FrozenLimits;
  /** The input budget compaction sizes the view against. */
  budget: number;
  /** The turn's frozen compaction policy; its summarization fork carries its own clearing intent. */
  compaction: CompactionPolicy;
  /** What the view's attachments may weigh. */
  attachmentBudget: AttachmentBudget;
  /** The size trigger's cap: the route's request cap less the wire overhead. */
  maxViewBytes: number;
}

/** The model's limits, its route's attachment limits and the turn's compaction policy. */
export interface FrozenLimits extends ResolvedLimits {
  attachments: AttachmentLimits;
  compaction: CompactionPolicy;
}

/** Resolve `model`'s limits, its route's attachment limits and the compaction policy they give. */
export function freezeLimits(
  model: string,
  provider: Pick<LlmProvider, "attachmentLimits">,
  rowLimits: Parameters<typeof resolveLimits>[1],
): FrozenLimits {
  const limits = resolveLimits(model, rowLimits);
  return {
    ...limits,
    attachments: provider.attachmentLimits(limits.contextWindow),
    compaction: compactionPolicy(computeBudget(limits)),
  };
}

/** What a turn derives from its frozen limits. */
export function limitsPolicy(limits: FrozenLimits): {
  budget: number;
  compaction: CompactionPolicy;
  attachmentBudget: AttachmentBudget;
  maxViewBytes: number;
} {
  return {
    budget: computeBudget(limits),
    compaction: limits.compaction,
    attachmentBudget: attachmentBudget(limits.attachments),
    maxViewBytes: viewBytesFor(limits.attachments.requestBytes),
  };
}

/**
 * The turn's provider and its frozen limits. The snapshot's model picks the
 * adapter that streams and counts tokens; the resolver caches by model
 * (design/providers.md → Provider dispatch). Limits resolve in layers: row
 * override, LiteLLM catalog, conservative default.
 */
export async function resolveTurnModel(
  resolveProvider: LlmProviderResolver,
  model: string,
): Promise<TurnModel> {
  const { provider, limits: rowLimits } = await resolveProvider(model);
  const limits = freezeLimits(model, provider, rowLimits);
  return { model, provider, limits, ...limitsPolicy(limits) };
}
