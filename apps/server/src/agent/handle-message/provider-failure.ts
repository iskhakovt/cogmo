/**
 * What a turn activity's provider calls fail with, as a kind the workflow
 * pauses or fails on (design/turn-workflow.md → Activities): the classifying
 * wrappers tag a failure at the provider call, and the use case converts the
 * tag to a `Result` at its edge, once.
 */

import { extractStatus, isRetriableProviderError } from "../../llm/fallback.js";
import type { LlmProvider } from "../../llm/provider.js";
import { type LlmProviderResolver, ProviderConfigError } from "../../llm/resolver.js";
import type { ChatOptions, ChatParams, CountTokensParams } from "../../llm/types.js";
import type { VoiceBundle } from "../../voice/resolver.js";

/**
 * `provider_unavailable`: no answer, a timeout, 408, 425, 429 or a 5xx, which
 * a retry may clear. `auth`: the provider refused the credentials (401, 403),
 * or the route has none to send. `billing`: 402. `bad_request`: any other
 * refusal of the request, which repeats on every retry.
 */
export type ProviderFailureKind = "provider_unavailable" | "auth" | "billing" | "bad_request";

/** A provider call's failure, tagged with its kind. Carries the call's error as its cause. */
export class ProviderFailure extends Error {
  readonly kind: ProviderFailureKind;

  constructor(kind: ProviderFailureKind, cause: unknown) {
    super(`provider call failed: ${kind}`, { cause });
    this.name = "ProviderFailure";
    this.kind = kind;
  }
}

/** The kind of a provider call's error. */
export function providerFailureKind(err: unknown): ProviderFailureKind {
  if (err instanceof ProviderConfigError) return "auth";
  const status = err instanceof Error ? extractStatus(err) : undefined;
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "billing";
  return isRetriableProviderError(err) ? "provider_unavailable" : "bad_request";
}

async function classified<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof ProviderFailure) throw err;
    throw new ProviderFailure(providerFailureKind(err), err);
  }
}

/**
 * `resolve`, whose providers' `chat` and `countTokens` fail with
 * {@link ProviderFailure}. A route with no usable configuration
 * (`ProviderConfigError`) is `auth`; any other resolution error, a database
 * read's, passes unchanged.
 */
export function classifyingResolver(resolve: LlmProviderResolver): LlmProviderResolver {
  return async (model) => {
    try {
      const resolved = await resolve(model);
      return { ...resolved, provider: classifyingProvider(resolved.provider) };
    } catch (err) {
      if (err instanceof ProviderConfigError) throw new ProviderFailure("auth", err);
      throw err;
    }
  };
}

function classifyingProvider(provider: LlmProvider): LlmProvider {
  return {
    name: provider.name,
    chat: (params: ChatParams, options?: ChatOptions) =>
      classified(() => provider.chat(params, options)),
    // Passed through: a stream's failures are the iteration's to classify.
    chatStream: (params: ChatParams, options?: ChatOptions) => provider.chatStream(params, options),
    countTokens: (params: CountTokensParams) => classified(() => provider.countTokens(params)),
    attachmentLimits: (contextWindow: number) => provider.attachmentLimits(contextWindow),
  };
}

/** `bundle`, whose speech-to-text calls fail with {@link ProviderFailure}. */
export function classifyingVoice(bundle: VoiceBundle | undefined): VoiceBundle | undefined {
  if (bundle === undefined) return undefined;
  const { provider, model } = bundle.stt;
  return {
    ...bundle,
    stt: {
      model,
      provider: { name: provider.name, stt: (params) => classified(() => provider.stt(params)) },
    },
  };
}
