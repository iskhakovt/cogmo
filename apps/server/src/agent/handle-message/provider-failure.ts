/**
 * What a turn activity's provider calls fail with, as a kind the workflow
 * pauses or fails on (design/turn-workflow.md → Activities). A recorder wraps
 * the calls: it records each failure as its kind and HTTP status and
 * whether it was the turn's first count of its view, and the call rethrows a plain error naming only the
 * kind and status, so a catch that swallows it, or a line that logs it,
 * carries nothing the provider said. The use case reads the record and
 * returns it as a value, once.
 */

import { extractStatus, isRetriableProviderError } from "../../llm/fallback.js";
import type { LlmProvider } from "../../llm/provider.js";
import { type LlmProviderResolver, ProviderConfigError } from "../../llm/resolver.js";
import type { ChatOptions, ChatParams, CountTokensParams } from "../../llm/types.js";
import type { MemoryProvider } from "../../memory/provider.js";
import { ClassifiedError } from "../../util/loggable-error.js";
import type { VoiceBundle } from "../../voice/resolver.js";

/**
 * `provider_unavailable`: no answer, a timeout, 408, 425, 429 or a 5xx, which
 * a retry may clear. `auth`: the provider refused the credentials (401, 403),
 * or the route has none to send. `billing`: 402. `bad_request`: any other
 * refusal of the request, which repeats on every retry.
 */
export type ProviderFailureKind = "provider_unavailable" | "auth" | "billing" | "bad_request";

/** A provider call's failure: its kind, its HTTP status, and whether it counted the turn's view first. */
export interface ProviderFailure {
  kind: ProviderFailureKind;
  status: number | null;
  /** The failed request was the turn's first count of its view. */
  firstCount: boolean;
}

export interface ProviderFailures {
  /**
   * `resolve`, whose counts and unusable routes (`ProviderConfigError`, as
   * `auth`) are recorded; any other resolution error passes unchanged. Its `chat`
   * is the summarization fork, whose failure falls through to truncation:
   * not recorded, only rethrown plain. Its streams pass through.
   */
  resolver(resolve: LlmProviderResolver): LlmProviderResolver;
  /** `bundle`, whose speech-to-text failures are recorded. */
  voice(bundle: VoiceBundle | undefined): VoiceBundle | undefined;
  /** `memory`, whose failures are rethrown plain and not recorded: recall degrades to none. */
  memory(memory: MemoryProvider): MemoryProvider;
  /** Run the turn's `n`th count of its view, from 1; a failure of the first records as one. */
  viewCount(n: number, count: () => Promise<number>): Promise<number>;
  /** The first failure recorded, if any. */
  first(): ProviderFailure | null;
  /** Whether `error` is one the recorder threw for a failure it recorded. */
  owns(error: unknown): boolean;
}

/** A recorder of one build's provider failures. */
export function recordProviderFailures(): ProviderFailures {
  /** Whether the call running now is the turn's first count of its view. */
  let firstCount = false;
  let first: ProviderFailure | null = null;
  const recorded = new WeakSet<Error>();

  const fail = (err: unknown, record: boolean): Error => {
    const failure = { ...classifyProviderFailure(err), firstCount };
    const thrown = plain(failure);
    if (record) {
      if (first === null) first = failure;
      recorded.add(thrown);
    }
    return thrown;
  };
  async function call<T>(body: () => Promise<T>, record: boolean): Promise<T> {
    try {
      return await body();
    } catch (err) {
      throw fail(err, record);
    }
  }

  return {
    resolver: (resolve) => async (model) => {
      const resolved = await resolve(model).catch((err: unknown) => {
        // Any other resolution error, a database read's, is no provider's.
        throw err instanceof ProviderConfigError ? fail(err, true) : err;
      });
      return { ...resolved, provider: wrapProvider(resolved.provider, call) };
    },
    voice: (bundle) => {
      if (bundle === undefined) return undefined;
      const { provider, model } = bundle.stt;
      return {
        ...bundle,
        stt: {
          model,
          provider: {
            name: provider.name,
            stt: (params) => call(() => provider.stt(params), true),
          },
        },
      };
    },
    memory: (memory) => ({
      name: memory.name,
      retain: (...args) => call(() => memory.retain(...args), false),
      retainBatch: (...args) => call(() => memory.retainBatch(...args), false),
      recall: (...args) => call(() => memory.recall(...args), false),
      reflect: (...args) => call(() => memory.reflect(...args), false),
    }),
    viewCount: async (n, count) => {
      firstCount = n === 1;
      try {
        return await count();
      } finally {
        firstCount = false;
      }
    },
    first: () => first,
    owns: (error) => error instanceof Error && recorded.has(error),
  };
}

/**
 * `provider`, whose `chat` and `countTokens` failures rethrow plain, as their
 * kind and status, and are not recorded: for a call whose failure only reaches
 * a log, while its resolution's errors keep their type.
 */
export function withPlainFailures(provider: LlmProvider): LlmProvider {
  return wrapProvider(provider, async (body) => {
    try {
      return await body();
    } catch (err) {
      throw plain(classifyProviderFailure(err));
    }
  });
}

/** The error a wrapped call rethrows: its kind and status, nothing the provider said. */
function plain({ kind, status }: Omit<ProviderFailure, "firstCount">): Error {
  return new ClassifiedError(
    `provider call failed: ${kind}${status === null ? "" : ` (HTTP ${status})`}`,
    kind,
    status,
  );
}

function wrapProvider(
  provider: LlmProvider,
  call: <T>(body: () => Promise<T>, record: boolean) => Promise<T>,
): LlmProvider {
  return {
    name: provider.name,
    chat: (params: ChatParams, options?: ChatOptions) =>
      call(() => provider.chat(params, options), false),
    // Passed through: a stream's failures are the iteration's to classify.
    chatStream: (params: ChatParams, options?: ChatOptions) => provider.chatStream(params, options),
    countTokens: (params: CountTokensParams) => call(() => provider.countTokens(params), true),
    attachmentLimits: (contextWindow: number) => provider.attachmentLimits(contextWindow),
  };
}

/** The kind and status of a provider call's error. */
export function classifyProviderFailure(err: unknown): Omit<ProviderFailure, "firstCount"> {
  if (err instanceof ProviderConfigError) return { kind: "auth", status: null };
  const status = err instanceof Error ? (extractStatus(err) ?? null) : null;
  if (status === 401 || status === 403) return { kind: "auth", status };
  if (status === 402) return { kind: "billing", status };
  return {
    kind: isRetriableProviderError(err) ? "provider_unavailable" : "bad_request",
    status,
  };
}
