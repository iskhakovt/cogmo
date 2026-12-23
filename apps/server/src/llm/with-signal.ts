import type { LlmProvider } from "./provider.js";
import type { ChatOptions } from "./types.js";

/** `provider` with every call it makes cancelled by `signal`, besides any signal a caller passes. */
export function withSignal(provider: LlmProvider, signal: AbortSignal): LlmProvider {
  const options = (given: ChatOptions | undefined): ChatOptions => ({
    ...given,
    signal: given?.signal === undefined ? signal : AbortSignal.any([signal, given.signal]),
  });
  return {
    name: provider.name,
    chat: (params, given) => provider.chat(params, options(given)),
    chatStream: (params, given) => provider.chatStream(params, options(given)),
    countTokens: (params) => provider.countTokens(params),
    attachmentLimits: (contextWindow) => provider.attachmentLimits(contextWindow),
  };
}
