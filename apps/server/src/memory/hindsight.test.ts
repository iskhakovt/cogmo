import { SpanStatusCode, trace } from "@opentelemetry/api";
import { HindsightError } from "@vectorize-io/hindsight-client";
import { getEncoding } from "js-tiktoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { expectDefined } from "../test/assertions.js";
import { captureLogLines } from "../test/log-lines.js";
import { type OtelHarness, setupOtelHarness } from "../test/otel-harness.js";
import { HindsightMemoryProvider } from "./hindsight.js";

// Mock the hindsight client module — we don't want real HTTP calls.
// retain + retainBatch still go through the class wrapper; recall + reflect
// go through the sdk_gen functions (the class options object doesn't expose
// `tag_groups`).
const mockRetain = vi
  .fn()
  .mockResolvedValue({ success: true, bank_id: "test", items_count: 1, async: false });
const mockRetainBatch = vi
  .fn()
  .mockResolvedValue({ success: true, bank_id: "test", items_count: 2, async: true });
const mockRecallMemories = vi.fn();
const mockReflect = vi.fn();
const mockGetVersion = vi.fn();
const mockListOperations = vi.fn();
const fakeSdkClient = { __sdkClient: true };
const mockClientConstructor = vi.fn();
const mockCreateConfig = vi.fn();

vi.mock("@vectorize-io/hindsight-client", async (importOriginal) => {
  const { HindsightError } =
    await importOriginal<typeof import("@vectorize-io/hindsight-client")>();
  return {
    CLIENT_VERSION: "0.9.1",
    HindsightError,
    HindsightClient: class {
      retain = mockRetain;
      retainBatch = mockRetainBatch;
      constructor(options: unknown) {
        mockClientConstructor(options);
      }
    },
    createClient: () => fakeSdkClient,
    createConfig: (config: unknown) => {
      mockCreateConfig(config);
      return {};
    },
    sdk: {
      recallMemories: (...args: unknown[]) => mockRecallMemories(...args),
      reflect: (...args: unknown[]) => mockReflect(...args),
      listOperations: (...args: unknown[]) => mockListOperations(...args),
      getVersion: (...args: unknown[]) => mockGetVersion(...args),
    },
  };
});

function createProvider(opts?: { maxQueryTokens?: number }): HindsightMemoryProvider {
  mockRetain.mockClear();
  mockRetainBatch.mockClear();
  mockRecallMemories.mockClear();
  mockReflect.mockClear();
  return new HindsightMemoryProvider("http://localhost:8888", { apiKey: "test-api-key", ...opts });
}

function okRecall(results: Array<Record<string, unknown>>) {
  return { data: { results }, error: undefined, response: { status: 200 } };
}
function okReflect(text: string) {
  return { data: { text }, error: undefined, response: { status: 200 } };
}
function errResp(status: number, detail = "boom") {
  return { data: undefined, error: { detail }, response: { status } };
}

describe("HindsightMemoryProvider", () => {
  it("authenticates both the class client and the raw sdk client with the API key", () => {
    createProvider();

    expect(mockClientConstructor).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "http://localhost:8888", apiKey: "test-api-key" }),
    );
    // The raw client has no apiKey option.
    expect(mockCreateConfig).toHaveBeenCalledWith({
      baseUrl: "http://localhost:8888",
      headers: { Authorization: "Bearer test-api-key" },
    });
  });

  it("getServerVersion bounds the version request with the caller's signal", async () => {
    const provider = createProvider();
    mockGetVersion.mockResolvedValue({
      data: { api_version: "0.9.1" },
      error: undefined,
      response: { status: 200 },
    });
    const signal = new AbortController().signal;

    await expect(provider.getServerVersion(signal)).resolves.toBe("0.9.1");

    expect(mockGetVersion).toHaveBeenCalledWith({ client: fakeSdkClient, signal });
  });

  it("getServerVersion keeps the message of a failed or aborted request", async () => {
    const provider = createProvider();
    // The generated client returns fetch failures in `error` instead of throwing.
    mockGetVersion.mockResolvedValue({
      data: undefined,
      error: new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      response: undefined,
    });

    await expect(provider.getServerVersion()).rejects.toThrow(
      "hindsight /version failed: ? The operation was aborted due to timeout",
    );
  });

  it("recall keeps the message of a failed request instead of printing {}", async () => {
    vi.stubEnv("RETRY_DISABLED", "true");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const provider = createProvider();
    mockRecallMemories.mockResolvedValue({
      data: undefined,
      error: new TypeError("fetch failed"),
      response: undefined,
    });

    await expect(provider.recall("bank-1", "q")).rejects.toThrow("recall ?: fetch failed");
  });

  it("retain passes content and options to client", async () => {
    const provider = createProvider();

    await provider.retain("bank-1", "user likes coffee", {
      context: "morning chat",
      tags: ["preference"],
    });

    expect(mockRetain).toHaveBeenCalledWith("bank-1", "user likes coffee", {
      async: true,
      context: "morning chat",
      tags: ["preference"],
    });
  });

  it("retainBatch maps items to client with observation_scopes", async () => {
    const provider = createProvider();

    await provider.retainBatch("bank-1", [
      {
        content: "homelab IP is 10.0.10.10",
        tags: ["network:world"],
        observationScopes: "combined",
      },
      {
        content: "user prefers tables over prose",
        tags: ["network:bank"],
        context: "style preference",
        observationScopes: "combined",
      },
    ]);

    expect(mockRetainBatch).toHaveBeenCalledTimes(1);
    expect(mockRetainBatch).toHaveBeenCalledWith(
      "bank-1",
      [
        {
          content: "homelab IP is 10.0.10.10",
          document_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          tags: ["network:world"],
          observation_scopes: "combined",
        },
        {
          content: "user prefers tables over prose",
          document_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          tags: ["network:bank"],
          context: "style preference",
          observation_scopes: "combined",
        },
      ],
      { async: true },
    );
    const items = mockRetainBatch.mock.calls[0]?.[1] as Array<{ document_id: string }>;
    expect(items[0]?.document_id).not.toBe(items[1]?.document_id);
  });

  it("retainBatch dates an item by its timestamp, and leaves one without undated", async () => {
    const provider = createProvider();

    await provider.retainBatch("bank-1", [
      { content: "moved to Porto", timestamp: new Date("2026-02-03T10:00:00Z") },
      { content: "prefers tea" },
    ]);

    const items = mockRetainBatch.mock.calls[0]?.[1];
    expect(items[0]).toMatchObject({ timestamp: "2026-02-03T10:00:00.000Z" });
    expect(items[1]).not.toHaveProperty("timestamp");
  });

  it("retainBatch sends an item's documentId as its document_id and mints one for an item without", async () => {
    const provider = createProvider();

    await provider.retainBatch("bank-1", [
      { content: "prefers tea", documentId: "019e2900-0000-7000-8000-0000000000aa" },
      { content: "lives in Lisbon" },
    ]);

    expect(mockRetainBatch).toHaveBeenCalledWith(
      "bank-1",
      [
        { content: "prefers tea", document_id: "019e2900-0000-7000-8000-0000000000aa" },
        { content: "lives in Lisbon", document_id: expect.stringMatching(/^[0-9a-f-]{36}$/) },
      ],
      { async: true },
    );
  });

  it("recall maps response to Memory array", async () => {
    const provider = createProvider();
    mockRecallMemories.mockResolvedValueOnce(
      okRecall([
        { id: "1", text: "user likes coffee", type: "fact", metadata: { source: "chat" } },
        { id: "2", text: "user is a developer", type: "fact" },
      ]),
    );

    const result = await provider.recall("bank-1", "what does the user like?");

    expect(result.memories).toHaveLength(2);
    expect(result.memories[0]).toEqual({
      content: "user likes coffee",
      type: "fact",
      metadata: { source: "chat" },
    });
    expect(result.memories[1]).toEqual({
      content: "user is a developer",
      type: "fact",
      metadata: undefined,
    });
  });

  it("recall handles empty results", async () => {
    const provider = createProvider();
    mockRecallMemories.mockResolvedValueOnce(okRecall([]));

    const result = await provider.recall("bank-1", "unknown topic");

    expect(result.memories).toEqual([]);
  });

  it("recall sends a properly-shaped request body", async () => {
    const provider = createProvider();
    mockRecallMemories.mockResolvedValueOnce(okRecall([]));

    await provider.recall("bank-1", "query", {
      maxTokens: 1000,
      tags: ["network:world"],
      tagsMatch: "any_strict",
    });

    expect(mockRecallMemories).toHaveBeenCalledWith({
      client: fakeSdkClient,
      path: { bank_id: "bank-1" },
      body: {
        query: "query",
        // Adapter overrides Hindsight's default `["world", "experience"]` so
        // observation-type facts aren't silently filtered out.
        types: ["world", "experience", "observation"],
        max_tokens: 1000,
        tags: ["network:world"],
        tags_match: "any_strict",
      },
    });
  });

  it("recall and reflect send the caller's signal with the request, not in its body", async () => {
    const provider = createProvider();
    mockRecallMemories.mockResolvedValueOnce(okRecall([]));
    mockReflect.mockResolvedValueOnce(okReflect("answer"));
    const signal = new AbortController().signal;

    await provider.recall("bank-1", "query", { signal });
    await provider.reflect("bank-1", "query", { signal });

    expect(mockRecallMemories).toHaveBeenCalledWith(
      expect.objectContaining({ signal, body: expect.not.objectContaining({ signal }) }),
    );
    expect(mockReflect).toHaveBeenCalledWith(
      expect.objectContaining({ signal, body: { query: "query", exclude_mental_models: true } }),
    );
  });

  it("recall passes tagGroups through unchanged", async () => {
    const provider = createProvider();
    mockRecallMemories.mockResolvedValueOnce(okRecall([]));

    const tagGroups = [
      {
        and: [
          { tags: ["compartment:work"], match: "any_strict" as const },
          { tags: ["trust:first-party"], match: "any_strict" as const },
        ],
      },
    ];
    await provider.recall("bank-1", "query", { tagGroups });

    const call = mockRecallMemories.mock.calls[0]?.[0] as { body: { tag_groups: unknown } };
    expect(call.body.tag_groups).toEqual(tagGroups);
  });

  it("reflect returns answer from response text", async () => {
    const provider = createProvider();
    mockReflect.mockResolvedValueOnce(okReflect("The user prefers dark roast coffee."));

    const result = await provider.reflect("bank-1", "what coffee does the user like?");

    expect(result.answer).toBe("The user prefers dark roast coffee.");
  });

  it("reflect sends a properly-shaped request body", async () => {
    const provider = createProvider();
    mockReflect.mockResolvedValueOnce(okReflect("answer"));

    await provider.reflect("bank-1", "query", {
      tags: ["preference"],
      tagsMatch: "any",
      budget: "high",
    });

    expect(mockReflect).toHaveBeenCalledWith({
      client: fakeSdkClient,
      path: { bank_id: "bank-1" },
      body: {
        query: "query",
        exclude_mental_models: true,
        tags: ["preference"],
        tags_match: "any",
        budget: "high",
      },
    });
  });

  it("reflect leaves Hindsight's deprecated context field out of the request body", async () => {
    const provider = createProvider();
    mockReflect.mockResolvedValueOnce(okReflect("answer"));

    // Not a literal, so it may carry a field `ReflectOptions` doesn't name.
    const options = { budget: "low" as const, context: "conversation about food" };
    await provider.reflect("bank-1", "query", options);

    expect(mockReflect).toHaveBeenCalledWith({
      client: fakeSdkClient,
      path: { bank_id: "bank-1" },
      body: { query: "query", exclude_mental_models: true, budget: "low" },
    });
  });

  it("reflect passes tagGroups through unchanged", async () => {
    const provider = createProvider();
    mockReflect.mockResolvedValueOnce(okReflect("answer"));

    const tagGroups = [{ and: [{ tags: ["compartment:work"], match: "any_strict" as const }] }];
    await provider.reflect("bank-1", "query", { tagGroups });

    const call = mockReflect.mock.calls[0]?.[0] as { body: { tag_groups: unknown } };
    expect(call.body.tag_groups).toEqual(tagGroups);
  });

  it("recall truncates queries that exceed maxQueryTokens", async () => {
    const provider = createProvider({ maxQueryTokens: 10 });
    mockRecallMemories.mockResolvedValueOnce(okRecall([]));

    // 181 o200k_base tokens — well past the 10-token cap
    const longQuery = "the quick brown fox jumps over the lazy dog ".repeat(20);
    await provider.recall("bank-1", longQuery);

    expect(mockRecallMemories).toHaveBeenCalledTimes(1);
    const call = mockRecallMemories.mock.calls[0]?.[0] as { body: { query: string } };
    const sent = call.body.query;
    expect(sent.length).toBeLessThan(longQuery.length);
    expect(longQuery.startsWith(sent)).toBe(true);
  });

  it("recall truncates to the cap as Hindsight counts it, in o200k_base", async () => {
    const provider = createProvider({ maxQueryTokens: 500 });
    mockRecallMemories.mockResolvedValueOnce(okRecall([]));

    // 15 o200k_base tokens per sentence against 10 cl100k_base ones, so a
    // query cut to 500 tokens in the wrong vocabulary is far over the cap.
    const longQuery = "PostgreSQL deduplicates orthogonal hardcoded rows cleanly. ".repeat(100);
    await provider.recall("bank-1", longQuery);

    const call = mockRecallMemories.mock.calls[0]?.[0] as { body: { query: string } };
    const sentTokens = getEncoding("o200k_base").encode(call.body.query).length;
    expect(sentTokens).toBeLessThanOrEqual(500);
    expect(sentTokens).toBeGreaterThan(490);
    expect(longQuery.startsWith(call.body.query)).toBe(true);
  });

  it("recall counts special-token text as ordinary text, as Hindsight does", async () => {
    const provider = createProvider({ maxQueryTokens: 500 });
    mockRecallMemories.mockResolvedValueOnce(okRecall([]));

    await provider.recall("bank-1", "what did I say about <|endoftext|> and <|endofprompt|>?");

    const call = mockRecallMemories.mock.calls[0]?.[0] as { body: { query: string } };
    expect(call.body.query).toBe("what did I say about <|endoftext|> and <|endofprompt|>?");
  });

  it("recall truncates special-token text to the cap as Hindsight counts it", async () => {
    const provider = createProvider({ maxQueryTokens: 50 });
    mockRecallMemories.mockResolvedValueOnce(okRecall([]));

    // Several ordinary tokens each on the server, one each if counted as a
    // special token — which would cut far past the cap.
    const longQuery = "note <|endoftext|> ".repeat(40);
    await provider.recall("bank-1", longQuery);

    const call = mockRecallMemories.mock.calls[0]?.[0] as { body: { query: string } };
    const sentTokens = getEncoding("o200k_base").encode(call.body.query, [], []).length;
    expect(sentTokens).toBeLessThanOrEqual(50);
    expect(sentTokens).toBeGreaterThan(45);
    expect(longQuery.startsWith(call.body.query)).toBe(true);
  });

  it("recall passes short queries through unchanged", async () => {
    const provider = createProvider({ maxQueryTokens: 500 });
    mockRecallMemories.mockResolvedValueOnce(okRecall([]));

    await provider.recall("bank-1", "what does the user like?");

    const call = mockRecallMemories.mock.calls[0]?.[0] as { body: { query: string } };
    expect(call.body.query).toBe("what does the user like?");
  });

  it("recall does not retry on 4xx errors", async () => {
    const provider = createProvider();
    mockRecallMemories.mockResolvedValue(errResp(400, "Query too long"));

    await expect(provider.recall("bank-1", "q")).rejects.toThrow(/recall 400/);
    expect(mockRecallMemories).toHaveBeenCalledTimes(1);
  });

  it("recall returns no memories for a bank that has never been created", async () => {
    const provider = createProvider();
    mockRecallMemories.mockResolvedValue(errResp(404, "Bank 'bank-1' not found"));

    const result = await provider.recall("bank-1", "q");

    expect(result.memories).toEqual([]);
    expect(mockRecallMemories).toHaveBeenCalledTimes(1);
  });

  it("recall fails on a 404 that does not name the bank", async () => {
    const provider = createProvider();
    mockRecallMemories.mockResolvedValue(errResp(404, "Not Found"));

    await expect(provider.recall("bank-1", "q")).rejects.toThrow(/recall 404/);
    expect(mockRecallMemories).toHaveBeenCalledTimes(1);
  });

  it("recall fails on a 404 that mentions the bank without reporting it missing", async () => {
    const provider = createProvider();
    // A gateway that echoes the request path carries the bank id in its detail.
    mockRecallMemories.mockResolvedValue(
      errResp(404, "No route for POST /v1/default/banks/bank-1/memories/recall"),
    );

    await expect(provider.recall("bank-1", "q")).rejects.toThrow(/recall 404/);
  });

  it("recall fails on a 404 without a detail body", async () => {
    const provider = createProvider();
    mockRecallMemories.mockResolvedValue({
      data: undefined,
      error: "404 page not found",
      response: { status: 404 },
    });

    await expect(provider.recall("bank-1", "q")).rejects.toThrow(/recall 404/);
  });

  it("probeRecall makes one request and rejects when it fails", async () => {
    const provider = createProvider();
    const { signal } = new AbortController();
    mockRecallMemories.mockResolvedValue(errResp(500, "embeddings down"));

    await expect(provider.probeRecall("bank-1", signal)).rejects.toThrow(/recall 500/);

    expect(mockRecallMemories).toHaveBeenCalledTimes(1);
    expect(mockRecallMemories).toHaveBeenCalledWith({
      client: fakeSdkClient,
      path: { bank_id: "bank-1" },
      body: {
        query: "recall probe",
        types: ["world", "experience", "observation"],
        budget: "low",
      },
      signal,
    });
  });

  it.each([
    {},
    "<html>down for maintenance</html>",
    undefined,
    { results: [null] },
    { results: [{}] },
  ])(
    "fails recall and probeRecall alike on a 200 that is no list of memories: %j",
    async (data) => {
      vi.stubEnv("RETRY_DISABLED", "true");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const provider = createProvider();
      mockRecallMemories.mockResolvedValue({ data, error: undefined, response: { status: 200 } });
      const message = "recall: the reply is not a list of memories";
      await expect(provider.recall("bank-1", "q")).rejects.toThrow(message);
      await expect(provider.probeRecall("bank-1", new AbortController().signal)).rejects.toThrow(
        message,
      );
    },
  );

  it("probeRecall passes on a bank that has never been created", async () => {
    const provider = createProvider();
    mockRecallMemories.mockResolvedValue(errResp(404, "Bank 'bank-1' not found"));
    await expect(
      provider.probeRecall("bank-1", new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it("listProcessingOperations asks for what workers hold and dates each by its last move", async () => {
    const provider = createProvider();
    const { signal } = new AbortController();
    mockListOperations.mockResolvedValue({
      data: {
        operations: [
          {
            id: "op-1",
            task_type: "consolidation",
            created_at: "2026-12-01T10:00:00+00:00",
            updated_at: "2026-12-01T10:05:00.123456+00:00",
            status: "processing",
          },
          { id: "op-2", task_type: "retain", created_at: "2026-12-01T11:00:00+00:00" },
        ],
      },
      error: undefined,
    });

    await expect(provider.listProcessingOperations("bank-1", signal)).resolves.toEqual([
      { id: "op-1", type: "consolidation", movedAt: new Date("2026-12-01T10:05:00.123Z") },
      { id: "op-2", type: "retain", movedAt: new Date("2026-12-01T11:00:00.000Z") },
    ]);
    expect(mockListOperations).toHaveBeenCalledWith({
      client: fakeSdkClient,
      path: { bank_id: "bank-1" },
      query: { status: "processing", exclude_parents: true, limit: 100 },
      signal,
    });
  });

  it("listProcessingOperations finds none in a bank never created, and rejects any other failure", async () => {
    const provider = createProvider();
    const { signal } = new AbortController();
    mockListOperations.mockResolvedValueOnce(errResp(404, "Bank 'bank-1' not found"));
    await expect(provider.listProcessingOperations("bank-1", signal)).resolves.toEqual([]);
    mockListOperations.mockResolvedValueOnce(errResp(500, "boom"));
    await expect(provider.listProcessingOperations("bank-1", signal)).rejects.toThrow(
      /list operations 500/,
    );
  });

  it("recall retries on 5xx errors", async () => {
    const provider = createProvider();
    mockRecallMemories
      .mockResolvedValueOnce(errResp(503, "upstream down"))
      .mockResolvedValueOnce(okRecall([]));

    const result = await provider.recall("bank-1", "q");

    expect(result.memories).toEqual([]);
    expect(mockRecallMemories).toHaveBeenCalledTimes(2);
  });

  // 10s timeout because withRetry's 2-attempt 5s budget can land just past
  // vitest's default 5s under load.
  it("recall surfaces network-level failures (sdk_gen rejects with TypeError)", {
    timeout: 10_000,
  }, async () => {
    const provider = createProvider();
    // sdk_gen / native fetch rejects with TypeError("fetch failed") on
    // connection-level errors (refused, DNS, reset). withRetry must
    // propagate after the retry budget is exhausted, not swallow.
    mockRecallMemories.mockRejectedValue(new TypeError("fetch failed"));

    await expect(provider.recall("bank-1", "q")).rejects.toThrow(/fetch failed/);
  });

  it("recall retries on 429 (rate limiting is transient)", async () => {
    const provider = createProvider();
    mockRecallMemories
      .mockResolvedValueOnce(errResp(429, "Too Many Requests"))
      .mockResolvedValueOnce(okRecall([]));

    const result = await provider.recall("bank-1", "q");

    expect(result.memories).toEqual([]);
    expect(mockRecallMemories).toHaveBeenCalledTimes(2);
  });
});

describe("HindsightMemoryProvider spans and failure logs", () => {
  let harness: OtelHarness;
  beforeAll(() => {
    harness = setupOtelHarness({ activeContext: true });
  });
  afterAll(async () => {
    await harness.shutdown();
  });
  beforeEach(async () => {
    await harness.reset();
  });

  /** The one `memory.retain` span the call ended. */
  function retainSpan() {
    const spans = harness.getSpans().filter((s) => s.name === "memory.retain");
    expect(spans).toHaveLength(1);
    return expectDefined(spans[0], "memory.retain span");
  }

  /** Makes `client` record the span active when the provider calls it. */
  function recordActiveSpan(client: typeof mockRetain): () => string | undefined {
    let active: string | undefined;
    client.mockImplementationOnce(async () => {
      active = trace.getActiveSpan()?.spanContext().spanId;
      return { success: true, bank_id: "test", items_count: 1, async: true };
    });
    return () => active;
  }

  it("retain calls Hindsight inside an active memory.retain span", async () => {
    const provider = createProvider();
    const activeInCall = recordActiveSpan(mockRetain);

    await provider.retain("bank-1", "fact");

    const span = retainSpan();
    expect(span.attributes).toEqual({ "memory.provider": "hindsight" });
    expect(activeInCall()).toBe(span.spanContext().spanId);
  });

  it("retainBatch calls Hindsight inside an active memory.retain span", async () => {
    const provider = createProvider();
    const activeInCall = recordActiveSpan(mockRetainBatch);

    await provider.retainBatch("bank-1", [{ content: "fact one" }, { content: "fact two" }]);

    const span = retainSpan();
    expect(span.attributes).toEqual({ "memory.provider": "hindsight", "memory.count": 2 });
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
    expect(activeInCall()).toBe(span.spanContext().spanId);
  });

  it("retainBatch marks its span failed and rethrows when Hindsight refuses", async () => {
    vi.stubEnv("RETRY_DISABLED", "true");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const provider = createProvider();
    mockRetainBatch.mockRejectedValueOnce(new TypeError("fetch failed"));

    await expect(provider.retainBatch("bank-1", [{ content: "fact" }])).rejects.toThrow(
      "fetch failed",
    );

    const span = retainSpan();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes["error.type"]).toBe("TypeError");
  });

  it("keeps the content Hindsight quotes in a rejection out of the retain span", async () => {
    vi.stubEnv("RETRY_DISABLED", "true");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const provider = createProvider();
    const marker = "synthetic-rejected-fact-7f3a";
    const detail = [
      { type: "string_too_long", loc: ["body", "items", 0, "content"], input: marker },
    ];
    mockRetainBatch.mockRejectedValueOnce(
      new HindsightError(`retainBatch failed: ${JSON.stringify(detail)}`, 422, detail),
    );

    await expect(provider.retainBatch("bank-1", [{ content: marker }])).rejects.toThrow(marker);

    const span = retainSpan();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes["error.type"]).toBe("422");
    expect(JSON.stringify([span.attributes, span.events, span.status])).not.toContain(marker);
  });

  const MARKER = "synthetic-quoted-query-51c0";
  const REFUSED = {
    data: undefined,
    error: new TypeError(MARKER, {
      cause: Object.assign(new Error(MARKER), { code: "ECONNREFUSED" }),
    }),
    response: undefined,
  };

  it("logs each retried request by status or network code and leaves its text to the caller", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const warned = captureLogLines("warn");
    const provider = createProvider();
    mockRecallMemories
      .mockResolvedValueOnce(REFUSED)
      .mockResolvedValueOnce(errResp(503, MARKER))
      .mockResolvedValueOnce(errResp(422, MARKER));
    mockReflect
      .mockResolvedValueOnce(errResp(500, MARKER))
      .mockResolvedValueOnce(errResp(422, MARKER));
    mockRetain
      .mockRejectedValueOnce(new HindsightError(MARKER, 502, MARKER))
      .mockResolvedValueOnce({});

    const recalled = expect(provider.recall("bank-1", "q")).rejects.toThrow(
      `recall 422: {"detail":"${MARKER}"}`,
    );
    await vi.runAllTimersAsync();
    await recalled;
    const reflected = expect(provider.reflect("bank-1", "q")).rejects.toThrow(
      `reflect 422: {"detail":"${MARKER}"}`,
    );
    await vi.runAllTimersAsync();
    await reflected;
    const retained = provider.retain("bank-1", MARKER);
    await vi.runAllTimersAsync();
    await retained;

    expect(JSON.stringify(warned())).not.toContain(MARKER);
    expect(warned()).toMatchObject([
      {
        context: "hindsight.recall[bank-1]",
        attempt: 1,
        err: { name: "UpstreamError", code: "ECONNREFUSED" },
      },
      {
        context: "hindsight.recall[bank-1]",
        attempt: 2,
        err: { name: "UpstreamError", status: 503 },
      },
      { context: "hindsight.reflect[bank-1]", err: { name: "UpstreamError", status: 500 } },
      { context: "hindsight.retain[bank-1]", err: { name: "HindsightError", status: 502 } },
    ]);
  });

  it("records a failed recall's status and frames on its span, not the reply", async () => {
    const provider = createProvider();
    mockRecallMemories.mockResolvedValueOnce(errResp(422, MARKER));

    await expect(provider.recall("bank-1", "q")).rejects.toThrow(MARKER);

    const span = expectDefined(
      harness.getSpans().find((s) => s.name === "memory.recall"),
      "memory.recall span",
    );
    expect(JSON.stringify([span.attributes, span.events, span.status])).not.toContain(MARKER);
    expect(span.attributes).toEqual({ "memory.provider": "hindsight", "error.type": "422" });
    expect(span.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: "UpstreamError (HTTP 422)",
    });
    expect(span.events[0]?.attributes).toMatchObject({ "exception.type": "UpstreamError" });
  });
});
