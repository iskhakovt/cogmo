import { randomUUID } from "node:crypto";
import { type Attributes, SpanStatusCode, trace } from "@opentelemetry/api";
import {
  CLIENT_VERSION,
  type Client,
  type HindsightClient,
  HindsightError,
  type MemoryItemInput,
  type RecallResponse,
  sdk,
} from "@vectorize-io/hindsight-client";
import { getEncoding, type Tiktoken } from "js-tiktoken";
import { z } from "zod";
import { logger } from "../logger.js";
import { failSpan } from "../util/fail-span.js";
import { loggableError } from "../util/loggable-error.js";
import { UpstreamError } from "../util/upstream-error.js";
import { AbortError, withRetry } from "../util/with-retry.js";
import { createHindsightClients, describeHindsightError } from "./hindsight-clients.js";
import type {
  Memory,
  MemoryProvider,
  RecallOptions,
  RecallResult,
  ReflectOptions,
  ReflectResult,
  RetainBatchItem,
  RetainOptions,
} from "./provider.js";

/**
 * Build-time version of the bundled Hindsight npm client, injected by the
 * client's own build. Re-exported here so the boot check can assert the
 * dependency and `cogmo.hindsightCompat` haven't drifted apart, keeping the
 * client SDK import confined to this module.
 */
export const HINDSIGHT_CLIENT_VERSION = CLIENT_VERSION;

/**
 * Hindsight fact_type values. The server defaults recall to
 * `["world", "experience"]`, which silently hides "observation"
 * memories — and the extraction LLM produces all three types
 * routinely. We override the default to include all three so
 * callers see every extracted fact unless they explicitly narrow.
 */
const ALL_FACT_TYPES = ["world", "experience", "observation"] as const;

const tracer = trace.getTracer("cogmo.memory");

/**
 * Default Hindsight server cap on recall query length, in tokens. Mirrors
 * the upstream default of `HINDSIGHT_API_RECALL_MAX_QUERY_TOKENS=500`. Bumping
 * the server cap requires bumping this provider option to match — otherwise
 * the client truncates first and the server-side budget goes unused.
 */
const DEFAULT_MAX_QUERY_TOKENS = 500;

// o200k_base is the vocabulary Hindsight counts recall queries with
// (`HINDSIGHT_API_TOKENIZER_ENCODING`, server default `o200k_base`), and the
// server cuts an over-cap query itself, logging a warning. Cutting here keeps
// the cut visible in our own log, and lands where the server's would only if
// both sides count in the same vocabulary: other encodings disagree with o200k
// by a few tokens either way on ordinary prose and code.
// A deployment that overrides the server encoding must change this one to
// match. Special-token text such as `<|endoftext|>` is counted as ordinary
// text, as the server counts it, rather than refused.
let queryEncoder: Tiktoken | null = null;
function getQueryEncoder(): Tiktoken {
  if (!queryEncoder) queryEncoder = getEncoding("o200k_base");
  return queryEncoder;
}

function truncateQuery(query: string, maxTokens: number): { query: string; truncated: boolean } {
  const enc = getQueryEncoder();
  const tokens = enc.encode(query, [], []);
  if (tokens.length <= maxTokens) return { query, truncated: false };
  return { query: enc.decode(tokens.slice(0, maxTokens)), truncated: true };
}

/** Hindsight's error body for a request it refused with a message. */
const DetailErrorSchema = z.object({ detail: z.string() });

/**
 * Whether a failed request is Hindsight's 404 for a bank that has never been
 * created, `{"detail": "Bank '<id>' not found"}`. Only that exact detail
 * qualifies: any other 404 — a wrong base path, a proxy prefix, a gateway
 * echoing the request path, which contains the bank id — stays an error rather
 * than a silently empty recall.
 */
/** A failed call's `error.type`: Hindsight's HTTP status, or the error's class. */
function errorType(err: unknown): string {
  if (err instanceof HindsightError && err.statusCode !== undefined) return String(err.statusCode);
  return err instanceof Error ? err.name : typeof err;
}

export function isMissingBank(
  statusCode: number | undefined,
  error: unknown,
  bankId: string,
): boolean {
  if (statusCode !== 404) return false;
  const parsed = DetailErrorSchema.safeParse(error);
  return parsed.success && parsed.data.detail === `Bank '${bankId}' not found`;
}

function isClientError(statusCode: number | undefined): boolean {
  // 429 is transient (rate limiting) — let withRetry's backoff handle it
  // rather than treating it as a deterministic 4xx that aborts immediately.
  return statusCode !== undefined && statusCode >= 400 && statusCode < 500 && statusCode !== 429;
}

/** A failed request's error: its text for the caller, its status and network code for a log line. */
export function requestError(
  operation: string,
  httpStatus: number | undefined,
  error: unknown,
): UpstreamError {
  return new UpstreamError(`${operation} ${httpStatus ?? "?"}: ${describeHindsightError(error)}`, {
    httpStatus,
    code: loggableError(error).code,
  });
}

export interface HindsightMemoryProviderOptions {
  /**
   * Bearer token for a server running `ApiKeyTenantExtension`. Sent on every
   * request, including the version probe.
   */
  apiKey: string;
  /**
   * Truncation budget for recall queries, in tokens. Must match the server's
   * `HINDSIGHT_API_RECALL_MAX_QUERY_TOKENS`. Defaults to the upstream default
   * of 500. Bump on both sides simultaneously when long multi-turn context
   * needs to flow into the recall query.
   */
  maxQueryTokens?: number;
}

/**
 * Hindsight memory provider — talks to a self-hosted Hindsight server via HTTP.
 *
 * Retry budgets are split by user-visibility:
 * - retain is async (fire-and-forget) — uses the default 3 retries with
 *   no time cap, since the user never waits for it.
 * - recall and reflect are on the interactive path — the agent can't
 *   respond until they return — so they cap at 2 retries / 5s total
 *   wall-clock to bound user-visible latency on a flaky Hindsight.
 */
export class HindsightMemoryProvider implements MemoryProvider {
  readonly name = "hindsight";
  #client: HindsightClient;
  // sdk client mirrors the HindsightClient connection. Used directly for
  // recall + reflect because the class wrapper's option object doesn't
  // expose `tag_groups` (only the raw RecallRequest body does).
  #sdkClient: Client;
  #maxQueryTokens: number;

  constructor(baseUrl: string, options: HindsightMemoryProviderOptions) {
    const { client, sdkClient } = createHindsightClients(baseUrl, options.apiKey);
    this.#client = client;
    this.#sdkClient = sdkClient;
    this.#maxQueryTokens = options.maxQueryTokens ?? DEFAULT_MAX_QUERY_TOKENS;
  }

  /**
   * Read the running server's reported version (`GET /version` →
   * `api_version`). Used at boot to enforce the `cogmo.hindsightCompat`
   * range from package.json. Makes exactly one request: the boot check owns
   * retries and the deadline, and passes `signal` to bound each attempt.
   */
  async getServerVersion(signal?: AbortSignal): Promise<string> {
    const res = await sdk.getVersion({
      client: this.#sdkClient,
      ...(signal !== undefined && { signal }),
    });
    if (res.error !== undefined || !res.data) {
      const status = res.response?.status ?? "?";
      const detail = res.error !== undefined ? describeHindsightError(res.error) : "no body";
      throw new Error(`hindsight /version failed: ${status} ${detail}`);
    }
    return res.data.api_version;
  }

  async retain(bankId: string, content: string, options?: RetainOptions): Promise<void> {
    // async: true returns immediately; Hindsight processes the 3-phase pipeline
    // (chunk → extract → consolidate) in the background. Memories become
    // searchable when processing completes — typically 5-15 seconds depending
    // on LLM latency. Callers must tolerate eventual consistency: there is no
    // read-after-write guarantee within the same turn.
    const opts: Parameters<HindsightClient["retain"]>[2] = { async: true };
    if (options?.context !== undefined) opts.context = options.context;
    if (options?.metadata !== undefined) opts.metadata = options.metadata;
    if (options?.tags !== undefined) opts.tags = options.tags;
    await this.#retainSpan({}, () =>
      withRetry(() => this.#client.retain(bankId, content, opts), {
        context: `hindsight.retain[${bankId}]`,
      }),
    );
  }

  async retainBatch(bankId: string, items: RetainBatchItem[]): Promise<void> {
    // Hindsight upserts on `document_id`. Ids are minted once, outside the
    // retry, so a resend after a lost acknowledgement names the same documents.
    const mapped: MemoryItemInput[] = items.map((item) => ({
      content: item.content,
      document_id: item.documentId ?? randomUUID(),
      ...(item.context !== undefined && { context: item.context }),
      ...(item.metadata !== undefined && { metadata: item.metadata }),
      ...(item.tags !== undefined && { tags: item.tags }),
      ...(item.observationScopes !== undefined && {
        observation_scopes: item.observationScopes,
      }),
      ...(item.timestamp !== undefined && { timestamp: item.timestamp.toISOString() }),
    }));
    await this.#retainSpan({ "memory.count": items.length }, () =>
      withRetry(() => this.#client.retainBatch(bankId, mapped, { async: true }), {
        context: `hindsight.retainBatch[${bankId}]`,
      }),
    );
  }

  /**
   * Run a retain under an active `memory.retain` span, so its requests to
   * Hindsight, retries included, are the span's children. A failure marks
   * the span with its `error.type` alone: Hindsight's error message can quote
   * the content it rejected.
   */
  #retainSpan(attributes: Attributes, retain: () => Promise<unknown>): Promise<void> {
    return tracer.startActiveSpan(
      "memory.retain",
      { attributes: { "memory.provider": this.name, ...attributes } },
      async (span) => {
        try {
          await retain();
        } catch (err) {
          span.setAttribute("error.type", errorType(err));
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw err;
        } finally {
          span.end();
        }
      },
    );
  }

  async recall(bankId: string, query: string, options?: RecallOptions): Promise<RecallResult> {
    const { query: bounded, truncated } = truncateQuery(query, this.#maxQueryTokens);
    if (truncated) {
      logger.warn(
        { bankId, maxQueryTokens: this.#maxQueryTokens, originalLength: query.length },
        "hindsight.recall query truncated to max query tokens",
      );
    }

    return tracer.startActiveSpan(
      "memory.recall",
      { attributes: { "memory.provider": this.name } },
      async (span) => {
        try {
          const response = await withRetry(
            () => this.#requestRecall(bankId, buildRecallBody(bounded, options), options?.signal),
            {
              retries: 2,
              maxRetryTimeMs: 5000,
              context: `hindsight.recall[${bankId}]`,
              // Hindsight 4xx is deterministic — bad request, malformed bank,
              // etc. Retrying just burns latency before failing the same way.
              // The caller decides whether to fail-soft (auto-recall) or
              // propagate (LLM tool, skill).
              shouldRetry: (err) =>
                !(err instanceof UpstreamError && isClientError(err.httpStatus)),
              ...(options?.signal !== undefined && { signal: options.signal }),
            },
          );

          const memories: Memory[] = response.results.map((r) => {
            const memory: Memory = { content: r.text, type: r.type ?? "unknown" };
            if (r.metadata) memory.metadata = r.metadata;
            return memory;
          });

          span.setAttributes({
            "memory.hit": memories.length > 0,
            "memory.count": memories.length,
          });

          return { memories };
        } catch (err) {
          failSpan(span, err);
          throw err;
        } finally {
          span.end();
        }
      },
    );
  }

  /**
   * Whether recall works at all: one recall of a fixed query, through the
   * embeddings and the reranker a turn's recall needs. Rejects as `recall`
   * does. Makes exactly one request: the liveness check owns the interval and
   * the deadline (design/liveness.md → Recall).
   */
  async probeRecall(bankId: string, signal: AbortSignal): Promise<void> {
    const body: RecallBody = { query: "recall probe", types: [...ALL_FACT_TYPES], budget: "low" };
    await this.#requestRecall(bankId, body, signal);
  }

  /**
   * The bank's operations a worker holds, the newest 100 of them; none for a
   * bank that was never created. Parent batches are left out: no worker runs
   * one, so theirs shows no progress.
   */
  async listProcessingOperations(
    bankId: string,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<ProcessingOperation>> {
    const res = await sdk.listOperations({
      client: this.#sdkClient,
      path: { bank_id: bankId },
      query: { status: "processing", exclude_parents: true, limit: 100 },
      signal,
    });
    if (res.error !== undefined) {
      const status = res.response?.status;
      if (isMissingBank(status, res.error, bankId)) return [];
      throw requestError("list operations", status, res.error);
    }
    return ProcessingOperationsSchema.parse(res.data).operations;
  }

  /** One recall request. A bank that was never created recalls nothing. */
  async #requestRecall(
    bankId: string,
    body: RecallBody,
    signal: AbortSignal | undefined,
  ): Promise<Pick<RecallResponse, "results">> {
    const res = await sdk.recallMemories({
      client: this.#sdkClient,
      path: { bank_id: bankId },
      body,
      ...(signal !== undefined && { signal }),
    });
    if (res.error !== undefined) {
      const status = res.response?.status;
      // A bank comes into being with its first retain, so a user who
      // has nothing retained yet has no bank to recall from. That is
      // an empty memory, not a failure.
      if (isMissingBank(status, res.error, bankId)) return { results: [] };
      throw requestError("recall", status, res.error);
    }
    // A proxy's 200 with another body, such as a maintenance page, is no recall.
    if (res.data === undefined || !RecallReplySchema.safeParse(res.data).success) {
      throw new UpstreamError("recall: the reply is not a list of memories", {
        httpStatus: res.response?.status,
      });
    }
    return res.data;
  }

  async reflect(bankId: string, query: string, options?: ReflectOptions): Promise<ReflectResult> {
    const response = await withRetry(
      async () => {
        const res = await sdk.reflect({
          client: this.#sdkClient,
          path: { bank_id: bankId },
          body: buildReflectBody(query, options),
          ...(options?.signal !== undefined && { signal: options.signal }),
        });
        if (res.error !== undefined) {
          const status = res.response?.status;
          const failure = requestError("reflect", status, res.error);
          if (isClientError(status)) throw new AbortError(failure);
          throw failure;
        }
        return res.data;
      },
      {
        retries: 2,
        maxRetryTimeMs: 5000,
        context: `hindsight.reflect[${bankId}]`,
        ...(options?.signal !== undefined && { signal: options.signal }),
      },
    );
    return { answer: response?.text ?? "" };
  }
}

/** An operation a Hindsight worker holds. */
export interface ProcessingOperation {
  id: string;
  type: string;
  /** When the worker last claimed it or finished a batch of it. */
  movedAt: Date;
}

/** What a turn renders of a recall's reply. */
const RecallReplySchema = z.object({ results: z.array(z.object({ text: z.string() })) });

/** The fields of the operations list that every version in `hindsightCompat` returns. */
const ProcessingOperationsSchema = z.object({
  operations: z.array(
    z
      .object({
        id: z.string(),
        task_type: z.string(),
        created_at: z.iso.datetime({ offset: true }),
        updated_at: z.iso.datetime({ offset: true }).nullish(),
      })
      .transform(
        (op): ProcessingOperation => ({
          id: op.id,
          type: op.task_type,
          movedAt: new Date(op.updated_at ?? op.created_at),
        }),
      ),
  ),
});

type RecallBody = Parameters<typeof sdk.recallMemories>[0]["body"];
type ReflectBody = Parameters<typeof sdk.reflect>[0]["body"];

function buildRecallBody(query: string, options?: RecallOptions): RecallBody {
  const body: RecallBody = {
    query,
    // Override Hindsight's default ["world", "experience"] so the
    // observation-type facts the extraction LLM produces are visible.
    types: [...ALL_FACT_TYPES],
  };
  if (options?.maxTokens !== undefined) body.max_tokens = options.maxTokens;
  if (options?.tags !== undefined) body.tags = options.tags;
  if (options?.tagsMatch !== undefined) body.tags_match = options.tagsMatch;
  if (options?.tagGroups !== undefined) body.tag_groups = options.tagGroups;
  return body;
}

function buildReflectBody(query: string, options?: ReflectOptions): ReflectBody {
  const body: ReflectBody = {
    query,
    // Hindsight filters its mental model search by tag but not its read of a
    // model by id, and a model's text can draw on any fact in the bank.
    exclude_mental_models: true,
  };
  if (options?.tags !== undefined) body.tags = options.tags;
  if (options?.tagsMatch !== undefined) body.tags_match = options.tagsMatch;
  if (options?.tagGroups !== undefined) body.tag_groups = options.tagGroups;
  if (options?.budget !== undefined) body.budget = options.budget;
  return body;
}
