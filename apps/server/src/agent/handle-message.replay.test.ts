/**
 * Crash recovery / step replay tests for handle-message.
 *
 * These tests use `@inngest/test`'s `steps:` mechanism — Inngest's memoization
 * model exposed for tests. Providing a step in `steps:` simulates "this step
 * already completed in a prior attempt and Inngest is re-invoking the function
 * with cached state". The user's `step.run` body is NOT executed; the cached
 * value is returned instead.
 *
 * What these tests prove:
 *   1. Side effects inside `step.run("X", ...)` are NOT re-executed when X is
 *      cached on resume — i.e., user/assistant messages are inserted exactly
 *      once across an Inngest retry.
 *   2. The expensive summarization LLM call inside `compact-context` is cached.
 *   3. The streaming section's bare-body glue IS re-invoked on every replay,
 *      while the expensive work inside it — each `llm-iter<N>` model call,
 *      each durable tool handler, the `degraded-reply` off-ramp, and
 *      `auto-recall` — replays from the step cache without re-executing or
 *      re-emitting.
 *
 * See design/crash-recovery.md for the full contract.
 */

import { InngestTestEngine } from "@inngest/test";
import { err, ok } from "neverthrow";
import * as R from "remeda";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import type { Transaction } from "../db/index.js";
import { inngest } from "../inngest/client.js";
import { AnthropicProvider } from "../llm/anthropic.js";
import { openAICompatibleAttachmentLimits } from "../llm/attachment-limits.js";
import { MAX_REQUEST_BYTES } from "../llm/request-size.js";
import type {
  ChatParams,
  ChatStreamFrame,
  ContentFrame,
  InputTransformation,
  ToolDefinition,
  ToolResultClearing,
} from "../llm/types.js";
import { agentIterations, memoryRecallFailures, promptServerMismatches } from "../metrics.js";
import type { SkillRunner } from "../skills/runner.js";
import { expectDefined } from "../test/assertions.js";
import {
  doneFrame,
  fakeReplyDeliveries,
  fakeRunInTx,
  finishedLoop,
  MOCK_MESSAGE_CREATED_AT,
  mockAdapter,
  mockAgentStore,
  mockAttachmentStore,
  mockDeliveryHandle,
  mockDeliveryRouter,
  mockFileWorkspace,
  mockImages,
  mockMemoryProvider,
  mockProvider,
  mockResolver,
  mockStreamHandle,
  mockStreamingAdapter,
  mockToolRegistry,
  mockTransportStore,
  mockVoiceBundle,
  mockVoiceResolver,
  pendingInbound,
  scriptedStream,
  spyOnInngestSend,
  TEST_PREFIX_VIOLATION,
  turnContextSent,
} from "../test/factories.js";
import { type OtelHarness, setupOtelHarness } from "../test/otel-harness.js";
import { createWireRecorder } from "../test/wire-recorder.js";
import { type AdapterEntry, createDeliveryRouter } from "../transport/delivery-router.js";
import { canonicalKeyOrder } from "../util/canonical-key-order.js";
import { createAttachmentReader } from "./attachments/attachment-reader.js";
import type { CompactionPolicy } from "./context.js";
import type { HandleMessageDeps } from "./handle-message.js";
import { createHandleMessage } from "./handle-message.js";
import { runStreamingAgentLoop } from "./loop.js";
import type { AgentStore } from "./store/index.js";
import type { TurnInboundRow } from "./store/turns.js";
import { createDefaultTools, defineTool, ToolRegistry } from "./tools.js";
import { freezeToolTable } from "./turn-tools.js";

// Stub the singleton Inngest client's private `_send` so the emits of the
// function under test, which `deps.publisher` (the client) sends, don't try to
// reach a real Inngest dev server.
// @inngest/test mocks step.* on the ctx, but the engine internally invokes
// `inngest._send` (not the public `send`). Without this stub each test waits
// ~2s for an ECONNREFUSED retry. The cast that bridges Inngest's private
// `_send` to `vi.spyOn` lives in `spyOnInngestSend` (src/test/factories.ts).
//
// Failure modes:
//   - If Inngest renames or removes `_send`, `vi.spyOn` throws synchronously
//     in `beforeEach` ("property is not defined on the object") — Vitest
//     handles this loudly, no extra guard needed.
//   - The one residual risk: `_send` still exists but the engine stops calling
//     it (e.g., a future release moves to a different internal code path).
//     The first test below has an `expect(sendSpy).toHaveBeenCalled()` anchor
//     to catch this — it would otherwise reintroduce the ECONNREFUSED delay
//     silently.
let sendSpy: ReturnType<typeof spyOnInngestSend>;

beforeEach(() => {
  sendSpy = spyOnInngestSend(inngest);
  sendSpy.mockResolvedValue({ ids: [] });
});

afterEach(() => {
  // Restore the singleton spy so it doesn't leak into other test files that
  // share the worker process.
  vi.restoreAllMocks();
});

function mockDeps(overrides?: Partial<HandleMessageDeps>): HandleMessageDeps {
  return {
    runInTx: fakeRunInTx,
    publisher: inngest,
    agentStore: mockAgentStore(),
    transportStore: mockTransportStore(),
    resolveProvider: mockResolver(),
    tools: mockToolRegistry(),
    memory: mockMemoryProvider(),
    promptSource: {
      assemble: vi.fn().mockResolvedValue("system prompt"),
      configuration: vi.fn().mockResolvedValue("configuration"),
    },
    fileWorkspace: mockFileWorkspace(),
    attachments: mockAttachmentStore({
      upload: vi.fn().mockResolvedValue("inbound/test.jpg"),
      download: vi.fn().mockResolvedValue(Buffer.from("fake-image")),
    }),
    owedEvents: mock<HandleMessageDeps["owedEvents"]>(),
    relay: mock<HandleMessageDeps["relay"]>(),
    deliveryRouter: mockDeliveryRouter({
      prepare: vi.fn().mockResolvedValue(mockDeliveryHandle()),
    }),
    runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
      finishedLoop({
        text: "Hello from assistant",
        newMessages: [
          { role: "assistant", content: [{ type: "text", text: "Hello from assistant" }] },
        ],
      }),
    ),
    userTimezone: "UTC",
    attachmentReader: createAttachmentReader(mockAttachmentStore(), 24_000_000),
    images: mockImages(),
    prefixViolation: TEST_PREFIX_VIOLATION,
    ...overrides,
  };
}

const event = {
  name: "inbound/ready",
  data: { conversationId: "conv-1", triggerInboundId: "inbound-1" },
} as const;

/** The conversation's pending rows, which the run admits into `turn-1`. */
function inbound(rows: ReadonlyArray<TurnInboundRow>) {
  return pendingInbound(rows);
}

/** Pending rows, admitted into a turn an earlier attempt recorded `msg-1` on. */
function recorded(rows: ReadonlyArray<TurnInboundRow>) {
  return pendingInbound(rows, { recordedUserMessage: "msg-1" });
}

const TURN_INBOUND: ReadonlyArray<TurnInboundRow> = [
  { id: "inbound-1", content: "hello", source: "user" },
];

/** The turn's row as `load-turn-transcript` returns it: the history's `msg-1`, its time as a string. */
const TURN_ROW = { id: "msg-1", createdAt: MOCK_MESSAGE_CREATED_AT.toISOString() };

/** An epoch the turn's own row opened, as `open-system-prompt-epoch` returns it. */
const EPOCH = {
  openedBy: "msg-1",
  historyStart: "msg-1",
  rendered: "system prompt",
  configDigest: "digest",
};

/** A `load-system-prompt` result continuing `EPOCH`, with nothing to announce. */
const LOADED_SYSTEM_PROMPT = {
  rendered: "system prompt",
  configDigest: "digest",
  snapshot: EPOCH,
  channelTypes: [],
  coreMemoryChanges: [],
};

/** Eight alternating rows, the turn's own `msg-1` seventh: a prefix of two to summarize. */
const EIGHT_ROWS = [
  { id: "m1", role: "user", content: "m1" },
  { id: "m2", role: "assistant", content: "r1" },
  { id: "m3", role: "user", content: "m2" },
  { id: "m4", role: "assistant", content: "r2" },
  { id: "m5", role: "user", content: "m3" },
  { id: "m6", role: "assistant", content: "r3" },
  { id: "msg-1", role: "user", content: "m4" },
  { id: "m8", role: "assistant", content: "r4" },
];

/** A thinking block the provider reports dropping from a fork, and how it is counted. */
const DROPPED: InputTransformation = {
  type: "thinking_dropped",
  reason: "prefix_binding_mismatch",
  path: "messages.1.content.0",
};
const DROPPED_FORK = { type: "thinking_dropped", reason: "prefix_binding_mismatch", site: "fork" };

/** The system prompt the agent loop was given. */
function loopSystemPrompt(deps: HandleMessageDeps): string {
  return expectDefined(vi.mocked(deps.runStreamingAgentLoop).mock.calls[0], "agent loop call")[0]
    .transcript.system;
}

describe("handle-message — crash recovery / step replay", () => {
  it("does not re-insert the user message when create-user-message is cached", async () => {
    const deps = mockDeps({ agentStore: mockAgentStore(recorded(TURN_INBOUND)) });
    const fn = createHandleMessage(deps);

    const engine = new InngestTestEngine({
      function: fn,
      events: [event],
      // Simulate: a prior attempt completed `create-user-message` already.
      // The handler returns the cached value (void in this case — the step
      // body returns nothing).
      steps: [{ id: "create-user-message", handler: () => undefined }],
    });

    await engine.execute();

    // Anchor: confirm the singleton `_send` spy was actually invoked. If
    // Inngest ever moves to a different internal code path that bypasses
    // `_send`, this assertion catches it before the silent ECONNREFUSED
    // slowdown returns. (Vitest already throws if `_send` is removed, so
    // this only needs to live in one test.)
    expect(sendSpy).toHaveBeenCalled();

    // Assistant messages are still inserted (via insertMessages, not cached), but the
    // user message is NOT — that step's body never runs.
    const userInserts = vi
      .mocked(deps.agentStore.insertMessage)
      .mock.calls.filter(([, params]) => params.role === "user");
    expect(userInserts).toHaveLength(0);

    expect(deps.agentStore.insertMessages).toHaveBeenCalledTimes(1);
  });

  it("neither normalizes nor uploads a photo when create-user-message is cached", async () => {
    const deps = mockDeps({
      agentStore: mockAgentStore(
        recorded([
          {
            id: "inbound-1",
            content: [{ type: "image", path: "inbound/a.jpg", mediaType: "image/jpeg" }],
            source: "user",
          },
        ]),
      ),
    });
    const engine = new InngestTestEngine({
      function: createHandleMessage(deps),
      events: [event],
      steps: [{ id: "create-user-message", handler: () => undefined }],
    });

    await engine.execute();

    expect(deps.images.normalize).not.toHaveBeenCalled();
    expect(deps.attachments.put).not.toHaveBeenCalled();
    expect(deps.transportStore.claimAttachmentDecode).not.toHaveBeenCalled();
  });

  it("does not re-insert the assistant message when persist-new-messages is cached", async () => {
    const deps = mockDeps();
    const fn = createHandleMessage(deps);

    const engine = new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [
        {
          id: "persist-new-messages",
          handler: () => ({
            kind: "persisted",
            messageId: "cached-assistant-msg-id",
            clearedCooldownEpoch: null,
          }),
        },
      ],
    });

    await engine.execute();

    // insertMessages was not called — the persist step was cached
    expect(deps.agentStore.insertMessages).not.toHaveBeenCalled();
  });

  it("does not re-run the summarization LLM call when summarize-prefix-outcome is cached", async () => {
    // To exercise the summarize step, we need the compaction pipeline to
    // actually call its `summarize` callback. That requires:
    //   - getLastTokens past the fast-path threshold so countTokens runs
    //   - countTokens reporting > 80% of budget so the SUMMARIZE strategy fires
    //   - history with more than DEFAULT_KEEP_TURNS messages (6) so there's
    //     a prefix to summarize
    // Then we cache `summarize-prefix-outcome` and assert provider.chat is never
    // called for the summarization round trip.
    const countTokens = vi.fn().mockResolvedValue(800_000); // past 80% of the 450_000 compaction budget
    const chat = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "fresh summary" }],
      stopReason: "end_turn",
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    const deps = mockDeps({
      resolveProvider: mockResolver(mockProvider({ countTokens, chat })),
      agentStore: mockAgentStore({
        getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 800_000, outputTokens: 2_000 }),
        listMessages: vi.fn().mockResolvedValue([
          { id: "m1", role: "user", content: "m1" },
          { id: "m2", role: "assistant", content: "r1" },
          { id: "m3", role: "user", content: "m2" },
          { id: "m4", role: "assistant", content: "r2" },
          { id: "m5", role: "user", content: "m3" },
          { id: "m6", role: "assistant", content: "r3" },
          { id: "msg-1", role: "user", content: "m4" },
          { id: "m8", role: "assistant", content: "r4" },
        ]),
      }),
    });
    const fn = createHandleMessage(deps);

    const engine = new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [
        {
          id: "summarize-prefix-outcome",
          // Cached value: the summary text from a prior attempt.
          handler: () => ({
            text: "[cached summary from prior attempt]",
            stopReason: "end_turn",
          }),
        },
      ],
    });

    await engine.execute();

    // The summarization round trip lives inside the cached step. On replay,
    // the step body never runs, so provider.chat is never called for it.
    expect(chat).not.toHaveBeenCalled();

    // Non-vacuity check: prove summarize was actually invoked and the cached
    // value reached the agent loop. compactMessages threads the summary into
    // the message history as a synthetic user message ("[Previous conversation
    // summary]\n\n…"). If we see our cached marker in the history passed to
    // the agent loop, the cached step was hit.
    const loopCalls = vi.mocked(deps.runStreamingAgentLoop).mock.calls;
    expect(loopCalls.length).toBeGreaterThanOrEqual(1);
    const messages = expectDefined(loopCalls[0], "agent loop call")[0].transcript.messages;
    const summaryMessage = messages.find(
      (m) =>
        typeof m.content === "string" && m.content.includes("[cached summary from prior attempt]"),
    );
    expect(summaryMessage).toBeDefined();
  });

  it("counts the summarization fork's input transformations once under site fork, and not from a cached step", async () => {
    const add = vi.spyOn(promptServerMismatches, "add");
    const chat = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "fresh summary" }],
      stopReason: "end_turn",
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 5 },
      inputTransformations: [DROPPED],
    });
    const deps = mockDeps({
      resolveProvider: mockResolver(
        mockProvider({ countTokens: vi.fn().mockResolvedValue(800_000), chat }),
      ),
      agentStore: mockAgentStore({
        getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 800_000, outputTokens: 2_000 }),
        listMessages: vi.fn().mockResolvedValue(EIGHT_ROWS),
      }),
    });
    const fn = createHandleMessage(deps);

    // The engine re-invokes the function at every step boundary after the
    // fork's step, which replays from the step cache.
    await new InngestTestEngine({ function: fn, events: [event] }).execute();

    expect(chat).toHaveBeenCalledOnce();
    expect(add.mock.calls).toEqual([[1, DROPPED_FORK]]);

    add.mockClear();
    await new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [
        {
          id: "summarize-prefix-outcome",
          handler: () => ({ text: "[cached summary]", stopReason: "end_turn" }),
        },
      ],
    }).execute();

    expect(add).not.toHaveBeenCalled();
  });

  it("does not re-insert the summary when persist-summary is cached", async () => {
    // Same setup as the summarize-prefix-outcome replay above, plus the ids the
    // persist step needs to name a durable cutoff. Caching `persist-summary`
    // stands in for the crash-after-commit case: the row is already there, and
    // the replay must not write a second one.
    const deps = mockDeps({
      resolveProvider: mockResolver(
        mockProvider({
          countTokens: vi.fn().mockResolvedValue(800_000),
          chat: vi.fn().mockResolvedValue({
            content: [{ type: "text", text: "fresh summary" }],
            stopReason: "end_turn",
            model: "mock-model",
            usage: { inputTokens: 10, outputTokens: 5 },
          }),
        }),
      ),
      agentStore: mockAgentStore({
        getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 800_000, outputTokens: 2_000 }),
        listMessages: vi.fn().mockResolvedValue(
          Array.from({ length: 8 }, (_, i) => ({
            id: `m${i + 1}`,
            role: i % 2 === 0 ? "user" : "assistant",
            content: `turn ${i + 1}`,
          })),
        ),
        // The turn's row: the last user row above.
        findUserMessage: vi
          .fn()
          .mockResolvedValue({ id: "m7", createdAt: MOCK_MESSAGE_CREATED_AT }),
      }),
    });
    const fn = createHandleMessage(deps);

    await new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [
        // Mirrors what the step actually returns — the row is projected down to
        // its id so the summary text doesn't land in Inngest state twice.
        { id: "persist-summary", handler: () => ({ id: "cached-summary-id" }) },
      ],
    }).execute();

    expect(deps.agentStore.insertOrRecoverSummary).not.toHaveBeenCalled();

    // Non-vacuity: the identical run without the cached step does reach the
    // store, so the assertion above is about the cache and not about the
    // pipeline having skipped summarization altogether.
    await new InngestTestEngine({ function: fn, events: [event] }).execute();
    expect(deps.agentStore.insertOrRecoverSummary).toHaveBeenCalledTimes(1);
  });

  it("replays an oversized fast-path turn's summary, its persist and its one count from the cache", async () => {
    // The fast path skips counting, but the history is past the size trigger:
    // the turn plans `summarize-prefix-outcome`, `persist-summary` and, for
    // the summarized view, `count-tokens-1`, with no count before them.
    const huge = "x".repeat(Math.ceil(MAX_REQUEST_BYTES * 0.85));
    const countTokens = vi.fn().mockResolvedValue(50_000);
    const chat = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "fresh summary" }],
      stopReason: "end_turn",
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    const deps = mockDeps({
      // A 20 MB route, whose request cap `huge` is sized against.
      resolveProvider: mockResolver(
        mockProvider({ countTokens, chat, attachmentLimits: openAICompatibleAttachmentLimits }),
      ),
      agentStore: mockAgentStore({
        getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 1_000, outputTokens: 100 }),
        listMessages: vi.fn().mockResolvedValue([
          { id: "m1", role: "user", content: huge },
          ...Array.from({ length: 6 }, (_, i) => ({
            id: `m${i + 2}`,
            role: i % 2 === 0 ? "assistant" : "user",
            content: `turn ${i + 2}`,
          })),
          { id: "msg-1", role: "user", content: "m8" },
        ]),
      }),
    });
    const fn = createHandleMessage(deps);

    await new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [
        {
          id: "summarize-prefix-outcome",
          handler: () => ({ text: "[cached summary]", stopReason: "end_turn" }),
        },
        { id: "persist-summary", handler: () => ({ id: "cached-summary-id" }) },
        { id: "count-tokens-1", handler: () => 50_000 },
      ],
    }).execute();

    expect(chat).not.toHaveBeenCalled();
    expect(deps.agentStore.insertOrRecoverSummary).not.toHaveBeenCalled();
    expect(countTokens).not.toHaveBeenCalled();
    const loopMessages = expectDefined(
      vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
      "agent loop call",
    )[0].transcript.messages;
    expect(JSON.stringify(loopMessages)).toContain("[cached summary]");
    expect(JSON.stringify(loopMessages)).not.toContain(huge);

    // Non-vacuity: run live, the same turn summarizes, persists and counts once.
    await new InngestTestEngine({ function: fn, events: [event] }).execute();
    expect(chat).toHaveBeenCalledOnce();
    expect(deps.agentStore.insertOrRecoverSummary).toHaveBeenCalledOnce();
    expect(countTokens).toHaveBeenCalledOnce();
  });

  it("does not re-execute a durable tool step body when the iteration-keyed step is cached", async () => {
    // Verifies that when the agent loop emits a `tool-iter<N>-<P>` step,
    // Inngest's cache returns the stored value and skips the handler
    // body. The id format itself is asserted in `loop.test.ts`; this
    // test covers the handle-message ⇄ Inngest cache wire only.
    const handlerBody = vi.fn(async () => "fresh-result");
    const deps = mockDeps({
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>(async (params) => {
        const stepRun = expectDefined(params.stepRun, "stepRun");
        const cached = await stepRun("tool-iter1-0", handlerBody);
        return finishedLoop({
          text: cached,
          newMessages: [{ role: "assistant", content: [{ type: "text", text: cached }] }],
        });
      }),
    });
    const fn = createHandleMessage(deps);

    const engine = new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [{ id: "tool-iter1-0", handler: () => "cached-tool-output" }],
    });

    await engine.execute();

    // Cached step → body never runs.
    expect(handlerBody).not.toHaveBeenCalled();
    // The cached value flowed back through stepRun's return into the
    // loop. Persisting confirms the loop actually consumed it.
    const insertArgs = vi.mocked(deps.agentStore.insertMessages).mock.calls[0]?.[1];
    expect(insertArgs?.messages[0]?.content).toEqual([
      { type: "text", text: "cached-tool-output" },
    ]);
  });

  it("re-invokes the streaming agent loop on resume even when all durable steps are cached", async () => {
    // This test documents the design tradeoff: the streaming section is
    // intentionally non-durable. Even if every durable boundary is cached,
    // resume re-runs the agent loop (and its tool calls). See
    // design/crash-recovery.md → "Non-durable section".
    //
    // Note: @inngest/test re-invokes the function once per step boundary
    // (faithfully simulating Inngest's wire-level execution), so non-durable
    // code may be called more than once across the multi-pass run. We assert
    // ">= 1" — the point is that it runs even when no work is left for it.
    const deps = mockDeps();
    const fn = createHandleMessage(deps);

    const engine = new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [
        {
          id: "load-conversation",
          handler: () => ({
            id: "conv-1",
            userId: "user-1",
            profileId: "profile-1",
            isPrivate: true,
            cooldownState: null,
            voiceMode: null,
          }),
        },
        { id: "last-assistant", handler: () => null },
        {
          id: "load-inbound",
          handler: () => ({
            kind: "admitted",
            turn: {
              id: "turn-1",
              batchSource: "user",
              rows: [{ id: "inbound-1", content: "hi", source: "user" }],
              probedCooldownEpoch: null,
            },
          }),
        },
        { id: "create-user-message", handler: () => undefined },
        {
          id: "load-turn-transcript",
          handler: () => ({
            messages: [{ role: "user", content: "hi" }],
            messageIds: ["msg-1"],
            turnContexts: [null],
            turn: TURN_ROW,
          }),
        },
        {
          id: "load-system-prompt",
          handler: () => ({ ...LOADED_SYSTEM_PROMPT, snapshot: null }),
        },
        { id: "open-system-prompt-epoch", handler: () => EPOCH },
        // `summarize-prefix-outcome` is conditional — only created when compaction
        // decides to summarize. The default mock countTokens stays under
        // threshold, so the step is never invoked here and we don't list it.
        { id: "render-turn-context", handler: () => "<turn_context>cached</turn_context>\n\n" },
        {
          id: "persist-new-messages",
          handler: () => ({ kind: "persisted", messageId: "asst-1", clearedCooldownEpoch: null }),
        },
      ],
    });

    await engine.execute();

    // Streaming agent loop is outside any step → runs at least once even on
    // full-cache replay. (This is the canary: if a developer wraps the agent
    // loop in a step.run, this assertion stays true but the surrounding
    // streaming behavior breaks.)
    //
    // Lower bound: ≥1 proves the non-durable contract.
    // Upper bound: <10 catches a regression where the loop runs on every step
    // boundary (9 step.run calls currently → would explode if
    // someone added expensive setup to the function body). Currently 2.
    const loopCallCount = vi.mocked(deps.runStreamingAgentLoop).mock.calls.length;
    expect(loopCallCount).toBeGreaterThanOrEqual(1);
    expect(loopCallCount).toBeLessThan(10);
    // No DB writes happened — every persist step was cached.
    expect(deps.agentStore.insertMessage).not.toHaveBeenCalled();
    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).not.toHaveBeenCalled();
    expect(deps.agentStore.insertOrRecoverTurnContext).not.toHaveBeenCalled();
    expect(deps.agentStore.insertMessages).not.toHaveBeenCalled();
    // The loop sends the cached turn context.
    expect(turnContextSent(deps)).toBe("<turn_context>cached</turn_context>\n\n");
  });

  it("serves a turn whose create-user-message result is empty from the row it committed", async () => {
    // The turn records its user row, which `load-turn-transcript` reads, so
    // the turn needs nothing from `create-user-message`'s result: an empty one
    // replays into the same turn as a fresh run.
    const deps = mockDeps({ agentStore: mockAgentStore(recorded(TURN_INBOUND)) });

    const { result } = await new InngestTestEngine({
      function: createHandleMessage(deps),
      events: [event],
      steps: [{ id: "create-user-message", handler: () => null }],
    }).execute();

    expect(result).toMatchObject({ status: "processed" });
    expect(deps.agentStore.insertMessage).not.toHaveBeenCalled();
    expect(deps.agentStore.findUserMessage).toHaveBeenCalledWith(
      expect.anything(),
      "conv-1",
      "msg-1",
    );
    // The reply is persisted once, as on a fresh run.
    expect(deps.agentStore.insertMessages).toHaveBeenCalledTimes(1);
    const [, stored] = expectDefined(
      vi.mocked(deps.agentStore.insertOrRecoverTurnContext).mock.calls[0],
      "insertOrRecoverTurnContext call",
    );
    expect(stored.messageId).toBe("msg-1");
    // The row's `created_at`, as the turn context shows it.
    expect(turnContextSent(deps)).toContain(
      "Current time: Friday, September 25, 2026, 08:14 (UTC)",
    );
  });

  it("does not call the provider when the llm-iter1 step is cached", async () => {
    // Wire test for the durable-iteration contract with the REAL streaming
    // loop: a cached `llm-iter1` outcome must reproduce the turn without a
    // chatStream call (no re-billing) and without pushing any text to the
    // delivery layer (no duplicate preambles) — the exact replay that the
    // executor performs at every step boundary of a clean run.
    const chatStream = vi.fn(() => {
      throw new Error("provider must not be streamed on a cached iteration");
    });
    const provider = mockProvider({ chatStream });
    const handle = mockDeliveryHandle();
    const deps = mockDeps({
      resolveProvider: mockResolver(provider),
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop,
    });
    const fn = createHandleMessage(deps);

    const engine = new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [
        {
          id: "llm-iter1",
          handler: () => ({
            kind: "drained",
            content: [{ type: "text", text: "cached reply" }],
            stopReason: "end_turn",
            model: "mock-model",
            usage: { inputTokens: 10, outputTokens: 5 },
            repaired: null,
            emitted: { text: "cached reply", toolUseIds: [] },
          }),
        },
      ],
    });

    await engine.execute();

    expect(chatStream).not.toHaveBeenCalled();
    const textPushes = vi
      .mocked(handle.push)
      .mock.calls.flat()
      .filter((e) => e.type === "text_delta");
    expect(textPushes).toHaveLength(0);
    // The cached iteration's content still reaches persistence.
    const insertArgs = vi.mocked(deps.agentStore.insertMessages).mock.calls[0]?.[1];
    expect(insertArgs?.messages[0]?.content).toEqual([{ type: "text", text: "cached reply" }]);
  });

  describe("a stream that carried nothing", () => {
    const CACHED_ITERATION = {
      id: "llm-iter1",
      handler: () => ({
        kind: "drained",
        content: [{ type: "text", text: "cached reply" }],
        stopReason: "end_turn",
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
        repaired: null,
        emitted: { text: "cached reply", toolUseIds: [] },
      }),
    };

    /** The engine mints a run id per invocation; a run keeps one, which the router keys on. */
    const pinRunId: NonNullable<InngestTestEngine.Options["transformCtx"]> = (ctx) => ({
      ...ctx,
      runId: "run-1",
    });

    /** A real router over one Telegram-like session: it streams and has a batch `deliver`. */
    function realRouterDeps() {
      const session = {
        id: "session-1",
        channelId: "ch-1",
        platformAddress: "chat-1",
        conversationId: "conv-1",
        status: "active" as const,
        receive: "routed" as const,
      };
      const streamHandle = mockStreamHandle();
      const adapter = {
        ...mockStreamingAdapter({ openStream: vi.fn().mockResolvedValue(streamHandle) }),
        deliver: vi.fn().mockResolvedValue(undefined),
      };
      const deliveries = fakeReplyDeliveries();
      const transportStore = mockTransportStore({
        ...deliveries.store,
        getSourceSessions: vi.fn().mockResolvedValue([session]),
        getReceiveAllSessions: vi.fn().mockResolvedValue([]),
        getSession: vi.fn().mockResolvedValue(session),
      });
      const deliveryRouter = createDeliveryRouter({
        runInTx: fakeRunInTx,
        adapters: new Map([["ch-1", { adapter }]]),
        transportStore,
      });
      return { adapter, deliveries, streamHandle, transportStore, deliveryRouter };
    }

    it("owes the reply to a session whose fresh stream received nothing, and sends it", async () => {
      // The iteration streamed in an earlier process; this one's handle is new.
      const { adapter, deliveries, streamHandle, transportStore, deliveryRouter } =
        realRouterDeps();
      const deps = mockDeps({
        resolveProvider: mockResolver(mockProvider({ chatStream: vi.fn() })),
        transportStore,
        deliveryRouter,
        runStreamingAgentLoop,
      });

      await new InngestTestEngine({
        function: createHandleMessage(deps),
        events: [event],
        steps: [CACHED_ITERATION],
        transformCtx: pinRunId,
      }).execute();

      expect(streamHandle.push).not.toHaveBeenCalled();
      expect(deliveries.rows.map(({ part, status }) => [part, status])).toEqual([
        ["text", "delivered"],
      ]);
      expect(adapter.deliver).toHaveBeenCalledExactlyOnceWith("chat-1", "cached reply", {
        messageId: "msg-1",
      });
    });

    const BOTH = ["generated/a.png", "generated/b.png"];
    it.each([
      {
        finished: false,
        handleSent: ["generated/a.png"],
        resent: ["generated/b.png"],
        text: "pictures",
      },
      // The handle took `a.png`'s result but its send failed (Telegram logs and carries on).
      { finished: false, handleSent: [], resent: BOTH, text: "pictures" },
      // A clean finish covers the text, not the photo whose send failed.
      { finished: true, handleSent: [], resent: BOTH, text: "pictures" },
      // Append-only, where the final iteration has no text.
      { finished: true, handleSent: [], resent: BOTH, text: "" },
    ])(
      "resends a stream session the media its handle didn't report sent: finished $finished, sent $handleSent, text $text",
      async ({ finished, handleSent, resent, text }) => {
        // A stream session owes the media its handle didn't send mid-stream, and
        // the text unless a clean finish covered it; a batch session owes the text
        // and every image.
        const streamSession = {
          id: "session-tg",
          channelId: "ch-tg",
          platformAddress: "chat-tg",
          conversationId: "conv-1",
          status: "active" as const,
          receive: "routed" as const,
        };
        const batchSession = {
          ...streamSession,
          id: "session-cli",
          channelId: "ch-cli",
          platformAddress: "chat-cli",
        };
        const streaming = {
          ...mockStreamingAdapter({
            openStream: vi.fn().mockResolvedValue(
              mockStreamHandle({
                finish: vi.fn().mockResolvedValue(finished ? ok(undefined) : err("chat not found")),
                sentMedia: vi.fn().mockReturnValue(handleSent),
              }),
            ),
          }),
          deliver: vi.fn().mockResolvedValue(undefined),
        };
        const batch = mockAdapter();
        const deliveries = fakeReplyDeliveries();
        const transportStore = mockTransportStore({
          ...deliveries.store,
          getSourceSessions: vi.fn().mockResolvedValue([streamSession, batchSession]),
          getReceiveAllSessions: vi.fn().mockResolvedValue([]),
          getSession: vi.fn(async (_tx, id: string) =>
            [streamSession, batchSession].find((candidate) => candidate.id === id),
          ),
        });
        const IMAGE_A = JSON.stringify({ path: "generated/a.png", mediaType: "image/png" });
        const IMAGE_B = JSON.stringify({ path: "generated/b.png", mediaType: "image/png" });
        const png = (path: string) => ({ data: Buffer.from(path), mediaType: "image/png", path });
        const deps = mockDeps({
          transportStore,
          deliveryRouter: createDeliveryRouter({
            runInTx: fakeRunInTx,
            adapters: new Map<string, AdapterEntry>([
              ["ch-tg", { adapter: streaming }],
              ["ch-cli", { adapter: batch }],
            ]),
            transportStore,
          }),
          attachments: mockAttachmentStore({
            download: vi.fn(async (path: string) => Buffer.from(path)),
          }),
          // The loop streams `a.png`'s result; `b.png`'s never reaches the stream.
          runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>(async (params) => {
            await params.onEvent({
              type: "tool_result",
              name: "generate_image",
              output: IMAGE_A,
            });
            return finishedLoop({
              text,
              newMessages: [
                {
                  role: "assistant",
                  content: [
                    { type: "tool_use", id: "tu_a", name: "generate_image", input: {} },
                    { type: "tool_use", id: "tu_b", name: "generate_image", input: {} },
                  ],
                },
                {
                  role: "user",
                  content: [
                    { type: "tool_result", toolUseId: "tu_a", content: IMAGE_A },
                    { type: "tool_result", toolUseId: "tu_b", content: IMAGE_B },
                  ],
                },
                { role: "assistant", content: [{ type: "text", text }] },
              ],
            });
          }),
        });

        await new InngestTestEngine({
          function: createHandleMessage(deps),
          events: [event],
          transformCtx: pinRunId,
        }).execute();

        expect(streaming.deliver).toHaveBeenCalledExactlyOnceWith(
          "chat-tg",
          { text: finished ? "" : text, images: resent.map(png) },
          { messageId: "msg-1" },
        );
        expect(batch.deliver).toHaveBeenCalledExactlyOnceWith(
          "chat-cli",
          { text, images: BOTH.map(png) },
          { messageId: "msg-1" },
        );
      },
    );

    it("counts a stream that carried the reply as covered (non-vacuity)", async () => {
      const { adapter, deliveries, streamHandle, transportStore, deliveryRouter } =
        realRouterDeps();
      const chatStream = vi.fn(() =>
        scriptedStream(
          [{ type: "text_delta", text: "live reply" }],
          doneFrame("end_turn", { inputTokens: 10, outputTokens: 5 }),
        ),
      );
      const deps = mockDeps({
        resolveProvider: mockResolver(mockProvider({ chatStream })),
        transportStore,
        deliveryRouter,
        runStreamingAgentLoop,
      });

      await new InngestTestEngine({
        function: createHandleMessage(deps),
        events: [event],
        transformCtx: pinRunId,
      }).execute();

      expect(streamHandle.push).toHaveBeenCalledWith({ type: "text_delta", text: "live reply" });

      expect(deliveries.rows.map(({ part, status }) => [part, status])).toEqual([
        ["text", "streamed"],
      ]);
      expect(adapter.deliver).not.toHaveBeenCalled();
    });
  });

  it("sends nothing when list-owed-deliveries and deliver-reply-0 are cached", async () => {
    const deps = mockDeps();

    const { result } = await new InngestTestEngine({
      function: createHandleMessage(deps),
      events: [event],
      steps: [
        { id: "list-owed-deliveries", handler: () => ["delivery-1"] },
        { id: "deliver-reply-0", handler: () => ({ kind: "delivered" }) },
      ],
    }).execute();

    expect(result).toEqual({ status: "processed", conversationId: "conv-1" });
    expect(deps.deliveryRouter.sendToSession).not.toHaveBeenCalled();
  });

  it("records the turn's iteration count from inside the persist step", async () => {
    const record = vi.spyOn(agentIterations, "record");
    const deps = mockDeps();
    const fn = createHandleMessage(deps);

    await new InngestTestEngine({ function: fn, events: [event] }).execute();

    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(1, { model: "mock-model" });

    // After the write, not before it: a step body re-runs on every retry, so a
    // sample taken ahead of the transaction is repeated whenever the
    // transaction is what keeps failing.
    const insert = vi.mocked(deps.agentStore.insertMessages);
    expect(record.mock.invocationCallOrder[0]).toBeGreaterThan(
      expectDefined(insert.mock.invocationCallOrder[0], "insertMessages call order"),
    );
  });

  it("does not record the iteration count again when persist-new-messages is cached", async () => {
    // The anti-inflation contract, with the REAL loop so the assertion covers
    // the whole turn rather than a stubbed result. @inngest/test re-invokes
    // the function once per step boundary, so anything recording from the bare
    // body lands a sample on each pass — several per turn, all for the same
    // turn. Recording inside `persist-new-messages` means a cached step
    // contributes nothing.
    const record = vi.spyOn(agentIterations, "record");
    const deps = mockDeps({ runStreamingAgentLoop });
    const fn = createHandleMessage(deps);

    // `llm-iter1` is cached too, so the real loop completes a turn and reaches
    // its result builder without a provider call. Without it the loop dies on
    // the unimplemented `chatStream` before building a result, and the
    // assertion below passes for the wrong reason.
    const engine = new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [
        {
          id: "llm-iter1",
          handler: () => ({
            kind: "drained",
            content: [{ type: "text", text: "cached reply" }],
            stopReason: "end_turn",
            model: "mock-model",
            usage: { inputTokens: 10, outputTokens: 5 },
            repaired: null,
            emitted: { text: "cached reply", toolUseIds: [] },
          }),
        },
        {
          id: "persist-new-messages",
          handler: () => ({ kind: "persisted", messageId: "asst-1", clearedCooldownEpoch: null }),
        },
      ],
    });

    await engine.execute();

    expect(record).not.toHaveBeenCalled();
  });

  it("does not re-run synthesis or the apology pushes when degraded-reply is cached", async () => {
    // The degraded off-ramp (billable synthesis + retract/apology pushes)
    // runs inside the `degraded-reply` step. On replay the cached apology
    // must be persisted verbatim with no second LLM call and no duplicate
    // pushes onto the user's live message.
    const chat = vi.fn();
    const provider = mockProvider({ chat });
    const handle = mockDeliveryHandle();
    const deps = mockDeps({
      resolveProvider: mockResolver(provider),
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          streamed: { text: "dangling fragment", toolUseIds: [] },
          degraded: { reason: "model refused the request", subtype: "refusal" },
        }),
      ),
    });
    const fn = createHandleMessage(deps);

    const engine = new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [{ id: "degraded-reply", handler: () => "cached apology from prior attempt" }],
    });

    await engine.execute();

    // No synthesis round trip, no retraction, no apology delta — all of it
    // lives inside the cached step.
    expect(chat).not.toHaveBeenCalled();
    const pushes = vi.mocked(handle.push).mock.calls.flat();
    expect(pushes.filter((e) => e.type === "retract")).toHaveLength(0);
    expect(pushes.filter((e) => e.type === "text_delta")).toHaveLength(0);
    // The cached apology is what gets persisted.
    const insertArgs = vi.mocked(deps.agentStore.insertMessages).mock.calls[0]?.[1];
    expect(insertArgs?.messages.at(-1)?.content).toEqual([
      { type: "text", text: "cached apology from prior attempt" },
    ]);
  });

  it("does not re-run the recall round trip when auto-recall is cached", async () => {
    // Auto-recall costs an embedding round trip per execution and feeds the
    // turn context; the cached result must be reused on replay so the
    // context stays identical across invocations and Hindsight isn't
    // re-queried at every boundary.
    const recall = vi.fn();
    const deps = mockDeps({
      agentStore: mockAgentStore(
        inbound([{ id: "inbound-1", content: "tell me about my homelab setup", source: "user" }]),
      ),
      memory: mockMemoryProvider({ recall }),
    });
    const fn = createHandleMessage(deps);

    const engine = new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [
        {
          id: "auto-recall",
          handler: () => ({ memories: [{ type: "world", content: "cached homelab memory" }] }),
        },
      ],
    });

    await engine.execute();

    expect(recall).not.toHaveBeenCalled();
    // Non-vacuity: the cached memories reached the turn's context.
    expect(turnContextSent(deps)).toContain("- cached homelab memory");
  });

  it("counts the degraded synthesis's input transformations once under site fork, and not from a cached step", async () => {
    const add = vi.spyOn(promptServerMismatches, "add");
    const chat = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "The model kept refusing; try rephrasing." }],
      stopReason: "end_turn",
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 5 },
      inputTransformations: [DROPPED],
    });
    const deps = mockDeps({
      resolveProvider: mockResolver(mockProvider({ chat })),
      runStreamingAgentLoop: vi
        .fn<typeof runStreamingAgentLoop>()
        .mockResolvedValue(
          finishedLoop({ degraded: { reason: "model refused the request", subtype: "refusal" } }),
        ),
    });
    const fn = createHandleMessage(deps);

    await new InngestTestEngine({ function: fn, events: [event] }).execute();

    expect(chat).toHaveBeenCalledOnce();
    expect(add.mock.calls).toEqual([[1, DROPPED_FORK]]);

    add.mockClear();
    await new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [{ id: "degraded-reply", handler: () => "cached apology from prior attempt" }],
    }).execute();

    expect(add).not.toHaveBeenCalled();
  });

  it("counts a failed auto-recall once per turn, not once per re-invocation", async () => {
    // The engine re-invokes the function at every step boundary. The count is
    // taken in the `auto-recall` body's catch, which runs once and is then
    // replayed from the step cache, so the turn contributes one failure however
    // many passes the body makes.
    const add = vi.spyOn(memoryRecallFailures, "add");
    const recall = vi.fn().mockRejectedValue(new Error("recall 500: reranker unreachable"));
    const deps = mockDeps({
      agentStore: mockAgentStore(
        inbound([{ id: "inbound-1", content: "tell me about my homelab setup", source: "user" }]),
      ),
      memory: mockMemoryProvider({ recall }),
    });
    const fn = createHandleMessage(deps);

    await new InngestTestEngine({ function: fn, events: [event] }).execute();

    expect(recall).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(1, { bank_id: "user-1" });
    // Non-vacuity: the bare body reached the recall site on more than one
    // pass. `buildTurnService` reads the profile-class registry just above it.
    expect(vi.mocked(deps.agentStore.listProfileClasses).mock.calls.length).toBeGreaterThan(1);
  });

  it("sends the cached turn context and does not store another when render-turn-context is cached", async () => {
    const cached =
      "<turn_context>\nCurrent time: cached\n\nReply modality: text\n</turn_context>\n\n";
    const deps = mockDeps();
    const fn = createHandleMessage(deps);

    await new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [{ id: "render-turn-context", handler: () => cached }],
    }).execute();

    expect(deps.agentStore.insertOrRecoverTurnContext).not.toHaveBeenCalled();
    expect(turnContextSent(deps)).toBe(cached);

    // Non-vacuity: uncached, the same run stores the context it sends.
    await new InngestTestEngine({ function: fn, events: [event] }).execute();
    expect(deps.agentStore.insertOrRecoverTurnContext).toHaveBeenCalledTimes(1);
    const [, stored] = expectDefined(
      vi.mocked(deps.agentStore.insertOrRecoverTurnContext).mock.calls[0],
      "insertOrRecoverTurnContext call",
    );
    expect(stored.messageId).toBe("msg-1");
    expect(turnContextSent(deps, -1)).toBe(stored.rendered);
  });

  it("sends the text a retried render step recovers, not the text it rendered", async () => {
    // A crash after the insert commits re-runs the step body; the conflict arm
    // hands back the row the first attempt stored, and that is what goes out.
    const stored = "<turn_context>\nstored by the first attempt\n</turn_context>\n\n";
    const deps = mockDeps({
      agentStore: mockAgentStore({
        insertOrRecoverTurnContext: vi.fn().mockImplementation(async (_tx, params) => ({
          ...params,
          rendered: stored,
        })),
      }),
    });

    await new InngestTestEngine({ function: createHandleMessage(deps), events: [event] }).execute();

    expect(turnContextSent(deps)).toBe(stored);
  });
  it("does not open another epoch when open-system-prompt-epoch is cached", async () => {
    const cached = { ...EPOCH, rendered: "CACHED EPOCH PROMPT" };
    const deps = mockDeps();
    const fn = createHandleMessage(deps);

    await new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [{ id: "open-system-prompt-epoch", handler: () => cached }],
    }).execute();

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).not.toHaveBeenCalled();
    expect(loopSystemPrompt(deps)).toBe("CACHED EPOCH PROMPT");

    // Non-vacuity: uncached, the conversation's first turn opens its epoch.
    await new InngestTestEngine({ function: fn, events: [event] }).execute();
    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledTimes(1);
  });

  it("decides the epoch from a cached load-system-prompt, not this invocation's reads", async () => {
    // Live, the conversation has no epoch yet; the cached step found one this
    // turn continues.
    const deps = mockDeps();

    await new InngestTestEngine({
      function: createHandleMessage(deps),
      events: [event],
      steps: [
        {
          id: "load-system-prompt",
          handler: () => ({
            ...LOADED_SYSTEM_PROMPT,
            rendered: "RENDERED NOW",
            snapshot: { ...EPOCH, rendered: "CACHED EPOCH PROMPT" },
          }),
        },
      ],
    }).execute();

    expect(deps.promptSource.assemble).not.toHaveBeenCalled();
    expect(deps.agentStore.getLatestSystemPromptSnapshot).not.toHaveBeenCalled();
    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).not.toHaveBeenCalled();
    expect(loopSystemPrompt(deps)).toBe("CACHED EPOCH PROMPT");
  });
});

describe("handle-message — a turn that fails while its run lives", () => {
  /**
   * The admitted turn, which reads `failed` once `state.failed` is set: what
   * `recover-conversation`'s Fail leaves for the run that still holds it.
   */
  function failableTurn(state: { failed: boolean }): Partial<AgentStore> {
    const store = mockAgentStore();
    const getTurn = store.getTurn;
    return {
      ...store,
      getTurn: vi.fn(async (tx: Transaction, id: string) => {
        const turn = await getTurn(tx, id);
        // Failed after its user row: what a run that outlives its turn meets.
        if (turn === undefined || !state.failed || turn.userMessageId === null) return turn;
        return { ...turn, status: "failed" as const, failureKind: "internal" as const };
      }),
    };
  }

  /**
   * A turn that plans every post-persist step when it persists: it probes an
   * elapsed cooldown, its loop degraded, and the delivery has batch targets.
   * `failsDuringLoop` fails the turn while the loop runs.
   */
  function lateReplyDeps(opts: { failsDuringLoop: boolean; completedBefore?: boolean }) {
    const longAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const cooldownState = { lastErroredAt: longAgo, cooldownSeconds: 60, consecutiveFailures: 1 };
    const state = { failed: false };
    const base = failableTurn(state);
    const agentStore = mockAgentStore({
      ...base,
      getConversation: vi.fn().mockResolvedValue({
        id: "conv-1",
        userId: "user-1",
        profileId: "profile-1",
        isPrivate: true,
        cooldownState,
        voiceMode: null,
      }),
      lockConversationForTurn: vi.fn(async (_tx: Transaction, conversationId: string) => ({
        conversationId,
        cooldownState,
        now: new Date(),
      })),
      clearCooldownEpoch: vi.fn().mockResolvedValue(true),
    });
    if (opts.completedBefore === true) {
      // `persist-new-messages` committed, then failed before Inngest recorded it.
      const getTurn = agentStore.getTurn;
      agentStore.getTurn = vi.fn(async (tx: Transaction, id: string) => {
        const turn = await getTurn(tx, id);
        return turn === undefined
          ? undefined
          : {
              ...turn,
              status: "completed" as const,
              userMessageId: "msg-1",
              replyMessageId: "asst-committed",
            };
      });
    }
    return mockDeps({
      agentStore,
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>(async () => {
        state.failed = opts.failsDuringLoop;
        return finishedLoop({
          text: "late reply",
          newMessages: [{ role: "assistant", content: [{ type: "text", text: "late reply" }] }],
          streamed: { text: "late reply", toolUseIds: [] },
          degraded: { reason: "model returned an empty turn", subtype: "empty_end_turn" },
        });
      }),
    });
  }

  const POST_PERSIST_STEPS = [
    "emit-cooldown-cleared",
    "emit-conversation-degraded",
    "list-owed-deliveries",
    "send-response",
  ];

  type EngineCtx = Awaited<ReturnType<InngestTestEngine["execute"]>>["ctx"];

  /** The ids of the steps the run planned; an emit is a `run` step too. */
  function plannedSteps(ctx: EngineCtx): string[] {
    return R.map(ctx.step.run.mock.calls, ([id]) => String(id));
  }

  const ResponseReadySend = z.object({
    payload: z.object({ name: z.literal("response/ready"), data: z.unknown() }),
  });

  /** The `response/ready` event the run published. */
  function announced(): unknown {
    const sent = sendSpy.mock.calls.flatMap(([arg]) => {
      const parsed = ResponseReadySend.safeParse(arg);
      return parsed.success ? [parsed.data.payload] : [];
    });
    return expectDefined(sent[0], "response/ready");
  }

  it("writes nothing and announces nothing for a turn that failed while its loop ran", async () => {
    const deps = lateReplyDeps({ failsDuringLoop: true });

    const { result, ctx } = await new InngestTestEngine({
      function: createHandleMessage(deps),
      events: [event],
    }).execute();

    expect(result).toEqual({ status: "skipped", reason: "turn_failed" });
    expect(deps.agentStore.insertMessages).not.toHaveBeenCalled();
    expect(deps.agentStore.completeTurn).not.toHaveBeenCalled();
    expect(deps.agentStore.clearCooldownEpoch).not.toHaveBeenCalled();
    const planned = plannedSteps(ctx);
    expect(planned).toContain("persist-new-messages");
    // The degraded apology streamed, so the degradation is still reported.
    expect(R.intersection(planned, POST_PERSIST_STEPS)).toEqual(["emit-conversation-degraded"]);
  });

  it("plans every post-persist step for a turn still open at persist", async () => {
    // Non-vacuity check for the test above: the same turn, persisted.
    const deps = lateReplyDeps({ failsDuringLoop: false });

    const { result, ctx } = await new InngestTestEngine({
      function: createHandleMessage(deps),
      events: [event],
    }).execute();

    expect(result).toEqual({ status: "processed", conversationId: "conv-1" });
    expect(deps.agentStore.insertMessages).toHaveBeenCalledTimes(1);
    expect(deps.agentStore.completeTurn).toHaveBeenCalledTimes(1);
    expect(R.intersection(POST_PERSIST_STEPS, plannedSteps(ctx))).toEqual(POST_PERSIST_STEPS);
  });

  it("settles a re-run after the commit as persisted, with the stored reply", async () => {
    const deps = lateReplyDeps({ failsDuringLoop: false, completedBefore: true });

    const { result, ctx } = await new InngestTestEngine({
      function: createHandleMessage(deps),
      events: [event],
    }).execute();

    expect(result).toEqual({ status: "processed", conversationId: "conv-1" });
    expect(deps.agentStore.insertMessages).not.toHaveBeenCalled();
    expect(deps.agentStore.clearCooldownEpoch).not.toHaveBeenCalled();
    expect(R.intersection(plannedSteps(ctx), POST_PERSIST_STEPS)).toEqual([
      "emit-conversation-degraded",
      "list-owed-deliveries",
      "send-response",
    ]);
    expect(announced()).toMatchObject({
      data: { conversationId: "conv-1", messageId: "asst-committed" },
    });
  });

  describe("before an iteration streams", () => {
    /** The REAL loop over a provider that would stream a late reply. */
    function preStreamDeps(state: { failed: boolean }) {
      const chatStream = vi.fn(() =>
        scriptedStream(
          [{ type: "text_delta", text: "late reply" }],
          doneFrame("end_turn", { inputTokens: 10, outputTokens: 5 }),
        ),
      );
      const handle = mockDeliveryHandle();
      const deps = mockDeps({
        agentStore: mockAgentStore(failableTurn(state)),
        resolveProvider: mockResolver(mockProvider({ chatStream })),
        deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
        runStreamingAgentLoop,
      });
      return { deps, chatStream, handle };
    }

    it("stops a failed turn, so nothing streams", async () => {
      const { deps, chatStream, handle } = preStreamDeps({ failed: true });

      const { result, ctx } = await new InngestTestEngine({
        function: createHandleMessage(deps),
        events: [event],
      }).execute();

      expect(result).toEqual({ status: "skipped", reason: "turn_failed" });
      expect(chatStream).not.toHaveBeenCalled();
      expect(handle.push).not.toHaveBeenCalled();
      // The stream closes as finished: nothing went wrong for the user to see.
      expect(handle.finish).toHaveBeenCalled();
      expect(handle.abort).not.toHaveBeenCalled();
      const planned = plannedSteps(ctx);
      expect(planned).toContain("llm-iter1");
      expect(planned).toContain("close-stream");
      expect(planned).not.toContain("degraded-reply");
      expect(planned).not.toContain("persist-new-messages");
      expect(R.intersection(planned, POST_PERSIST_STEPS)).toEqual([]);
      expect(deps.agentStore.insertMessages).not.toHaveBeenCalled();
    });

    it("stops at a later iteration, after the tool iteration before it", async () => {
      // The first iteration ran before the turn failed.
      const { deps, chatStream, handle } = preStreamDeps({ failed: true });

      const { result, ctx } = await new InngestTestEngine({
        function: createHandleMessage(deps),
        events: [event],
        steps: [
          {
            // A tool the turn's table doesn't hold, answered with an error
            // result, so the loop goes on to a second iteration.
            id: "llm-iter1",
            handler: () => ({
              kind: "drained",
              content: [{ type: "tool_use", id: "t1", name: "ghost", input: {} }],
              stopReason: "tool_use",
              model: "mock-model",
              usage: { inputTokens: 10, outputTokens: 5 },
              repaired: null,
              emitted: { text: "", toolUseIds: ["t1"] },
            }),
          },
        ],
      }).execute();

      expect(result).toEqual({ status: "skipped", reason: "turn_failed" });
      expect(chatStream).not.toHaveBeenCalled();
      const textPushes = vi
        .mocked(handle.push)
        .mock.calls.flat()
        .filter((e) => e.type === "text_delta");
      expect(textPushes).toEqual([]);
      const planned = plannedSteps(ctx);
      expect(planned).toContain("llm-iter2");
      expect(planned).toContain("close-stream");
      expect(planned).not.toContain("persist-new-messages");
      expect(deps.agentStore.insertMessages).not.toHaveBeenCalled();
    });

    it("streams and persists the reply while the turn is open", async () => {
      // Non-vacuity check for the tests above: the same turn, unstopped.
      const { deps, chatStream, handle } = preStreamDeps({ failed: false });

      const { result } = await new InngestTestEngine({
        function: createHandleMessage(deps),
        events: [event],
      }).execute();

      expect(result).toEqual({ status: "processed", conversationId: "conv-1" });
      expect(chatStream).toHaveBeenCalledTimes(1);
      expect(handle.push).toHaveBeenCalledWith({ type: "text_delta", text: "late reply" });
      expect(deps.agentStore.insertMessages).toHaveBeenCalledTimes(1);
    });

    it("replays a stored turn_failed verdict without asking again", async () => {
      // The check would now let the turn through; the stored verdict holds.
      const { deps, chatStream } = preStreamDeps({ failed: false });

      const { result } = await new InngestTestEngine({
        function: createHandleMessage(deps),
        events: [event],
        steps: [{ id: "llm-iter1", handler: () => ({ kind: "turn_failed" }) }],
      }).execute();

      expect(result).toEqual({ status: "skipped", reason: "turn_failed" });
      expect(chatStream).not.toHaveBeenCalled();
      expect(deps.agentStore.insertMessages).not.toHaveBeenCalled();
    });
  });
});

describe("handle-message — replay equality", () => {
  const EPOCH_OPENED_AT = new Date("2026-09-25T08:00:00.000Z");

  type SseBlock = { text: string } | { toolUse: { id: string; name: string; input: string } };

  /**
   * Anthropic's streaming response for one iteration, as the SDK parses it. A
   * tool input is the JSON text the model streams, so its key order is the
   * model's.
   */
  function anthropicStream(id: string, blocks: ReadonlyArray<SseBlock>, stopReason: string) {
    const events = [
      {
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
      ...blocks.flatMap((block, index) => [
        "text" in block
          ? { type: "content_block_start", index, content_block: { type: "text", text: "" } }
          : {
              type: "content_block_start",
              index,
              content_block: {
                type: "tool_use",
                id: block.toolUse.id,
                name: block.toolUse.name,
                input: {},
              },
            },
        "text" in block
          ? { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }
          : {
              type: "content_block_delta",
              index,
              delta: { type: "input_json_delta", partial_json: block.toolUse.input },
            },
        { type: "content_block_stop", index },
      ]),
      {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: 5 },
      },
      { type: "message_stop" },
    ];
    return new Response(
      events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  }

  /**
   * A turn with an earlier turn context in its history, recalled memories one
   * of which that context already shows, and a tool call whose input the model
   * emits in non-canonical key order — on a real `AnthropicProvider` behind the
   * wire recorder, so requests compare as the bytes sent.
   */
  function replayDeps(epoch: { configDigest: string } | null) {
    const recorder = createWireRecorder(async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname === "/v1/messages/count_tokens") {
        return new Response(JSON.stringify({ input_tokens: 100 }), {
          headers: { "content-type": "application/json" },
        });
      }
      const body = z.object({ messages: z.array(z.unknown()) }).parse(await req.json());
      // The follow-up carries the tool result: two more messages than the first request.
      return body.messages.length === 3
        ? anthropicStream(
            "msg_iter1",
            [{ toolUse: { id: "toolu_1", name: "echo", input: '{"zeta": 1, "alpha": "x"}' } }],
            "tool_use",
          )
        : anthropicStream("msg_iter2", [{ text: "done" }], "end_turn");
    });
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "Echo the input",
        schema: z.object({ zeta: z.number(), alpha: z.string() }),
        durable: true,
        handler: async ({ alpha }) => ok(`echoed ${alpha}`),
      }),
    );
    const earlierContext =
      "<turn_context>\nCurrent time: earlier\n\n<recalled_memories>\n- old fact\n</recalled_memories>\n\nReply modality: text\n</turn_context>\n\n";
    const deps = mockDeps({
      tools,
      resolveProvider: mockResolver(
        new AnthropicProvider("test-key", "http://anthropic.test", { fetch: recorder.fetch }),
      ),
      memory: mockMemoryProvider({
        recall: vi.fn().mockResolvedValue({
          memories: [
            { type: "world", content: "old fact" },
            { type: "world", content: "new fact" },
          ],
        }),
      }),
      agentStore: mockAgentStore({
        ...inbound([
          { id: "inbound-1", content: "tell me about my homelab setup", source: "user" },
        ]),
        getProfile: vi.fn().mockResolvedValue({
          id: "profile-1",
          userId: null,
          name: "assistant",
          basePrompt: "test",
          model: "claude-sonnet-4-6",
          summarizationModel: null,
          extractionModel: null,
          autoRecall: "always",
          voiceMode: "auto",
          toolSet: ["*"],
          memoryScope: null,
          profileClass: null,
          streamChunkChars: 4000,
          streamEdits: true,
          codingAutoapproveMode: "off",
        }),
        listMessages: vi.fn().mockResolvedValue([
          { id: "m1", role: "user", content: "earlier question" },
          {
            id: "m2",
            role: "assistant",
            content: [
              { type: "thinking", thinking: "", signature: "earlier-signature" },
              { type: "text", text: "earlier answer" },
            ],
          },
          { id: "msg-1", role: "user", content: "tell me about my homelab setup" },
        ]),
        // A continuing epoch opened by m1, and a core-memory block changed since.
        ...(epoch !== null && {
          getLatestSystemPromptSnapshot: vi.fn().mockResolvedValue({
            id: "snapshot-0",
            conversationId: "conv-1",
            openedBy: "m1",
            historyStart: "m1",
            rendered: "EPOCH PROMPT",
            configDigest: epoch.configDigest,
            createdAt: EPOCH_OPENED_AT,
          }),
          getCoreMemoryBlocks: vi
            .fn()
            .mockResolvedValue([{ profileClass: null, key: "identity", content: "Home: Lisbon" }]),
          getCoreMemoryUpdateTimes: vi.fn().mockResolvedValue([
            {
              profileClass: null,
              key: "identity",
              updatedAt: new Date(EPOCH_OPENED_AT.getTime() + 60_000),
            },
          ]),
        }),
        listTurnContexts: vi.fn().mockResolvedValue([
          {
            messageId: "m1",
            rendered: earlierContext,
            context: {
              recalledMemories: ["old fact"],
              voiceMode: false,
              channelTypes: [],
              announcedCoreMemoryBlocks: [],
            },
          },
        ]),
      }),
      runStreamingAgentLoop: vi.fn(runStreamingAgentLoop),
    });
    const requestsTo = (pathname: string) =>
      recorder.exchanges.filter((e) => new URL(e.request.url).pathname === pathname);
    return {
      deps,
      messageRequests: () => requestsTo("/v1/messages"),
      countRequests: () => requestsTo("/v1/messages/count_tokens"),
    };
  }

  /** Every step the turn plans before its second model call, in plan order. */
  const STEPS_BEFORE_ITER2 = [
    "load-conversation",
    "last-assistant",
    "load-turn-snapshot",
    "load-inbound",
    "create-user-message",
    "load-turn-transcript",
    "freeze-core-memory-scope",
    "freeze-turn-inputs",
    "load-system-prompt",
    "freeze-model-limits",
    "auto-recall",
    "load-last-tokens",
    "count-tokens-1",
    "open-system-prompt-epoch",
    "render-turn-context",
    "llm-iter1",
    "tool-iter1-0",
    "emit-tool-results-iter1",
  ];

  /**
   * A run that replays `stepIds` as the server returns them, each result
   * after `asMemoized`: keys sorted at every depth, strings untouched.
   */
  async function replayRun(
    epoch: { configDigest: string } | null,
    stepIds: ReadonlyArray<string>,
    asMemoized: (id: string, result: unknown) => unknown,
  ): Promise<ReturnType<typeof replayDeps> & { result: unknown }> {
    const source = replayDeps(epoch);
    const steps = [];
    for (const id of stepIds) {
      const { result } = await new InngestTestEngine({
        function: createHandleMessage(source.deps),
        events: [event],
      }).executeStep(id);
      steps.push({ id, handler: () => canonicalKeyOrder(asMemoized(id, result)) });
    }

    const replayed = replayDeps(epoch);
    const { result } = await new InngestTestEngine({
      function: createHandleMessage(replayed.deps),
      events: [event],
      steps,
    }).execute();
    return { ...replayed, result };
  }

  /**
   * `llm-iter2`'s request body from a fresh run, after asserting a run that
   * replays `stepIds` as the server returns them sends the same bytes.
   */
  async function replayedIter2(
    epoch: { configDigest: string } | null,
    stepIds: ReadonlyArray<string>,
    asMemoized: (id: string, result: unknown) => unknown = (_id, result) => result,
  ): Promise<string> {
    const fresh = replayDeps(epoch);
    await new InngestTestEngine({
      function: createHandleMessage(fresh.deps),
      events: [event],
    }).execute();
    const freshRequests = fresh.messageRequests();
    expect(freshRequests).toHaveLength(2);

    const replayed = await replayRun(epoch, stepIds, asMemoized);
    const replayedRequests = replayed.messageRequests();

    // Only llm-iter2 ran: nothing before it re-executed.
    expect(replayedRequests).toHaveLength(1);
    expect(replayed.deps.memory.recall).not.toHaveBeenCalled();
    expect(replayed.deps.agentStore.insertOrRecoverTurnContext).not.toHaveBeenCalled();
    const sent = JSON.stringify(
      expectDefined(replayedRequests[0], "replayed llm-iter2").request.body,
    );
    expect(sent).toBe(
      JSON.stringify(expectDefined(freshRequests[1], "fresh llm-iter2").request.body),
    );
    return sent;
  }

  it("sends llm-iter2 the same bytes whether the earlier steps ran or were replayed", async () => {
    const sent = await replayedIter2(null, STEPS_BEFORE_ITER2);

    // Non-vacuity: the request carries what the replay had to reproduce — the
    // earlier turn's stored context, this turn's deduplicated memories, and
    // the tool input in canonical key order — on the epoch the turn opened,
    // which strips the earlier turn's thinking.
    expect(sent).toContain("Current time: earlier");
    expect(sent).toContain("- new fact");
    expect(sent.match(/- old fact/g)).toHaveLength(1);
    expect(sent).toContain('"input":{"alpha":"x","zeta":1}');
    expect(sent).not.toContain("earlier-signature");
  });

  it("replays memos from before attachment limits and cutoffs: no cutoff, the same bytes", async () => {
    await replayedIter2(null, STEPS_BEFORE_ITER2, (id, result) => {
      if (id !== "freeze-model-limits") return result;
      const { attachments: _, ...limits } = z.record(z.string(), z.unknown()).parse(result);
      return limits;
    });
  });

  /**
   * The clearing intent of a turn replayed up to `llm-iter2` without a count:
   * `freeze-model-limits` memoized `compaction` (none, as an older memo) and
   * `load-last-tokens` memoized `lastInputTokens`.
   */
  async function replayedWithoutCount(
    compaction: CompactionPolicy | null,
    lastInputTokens: number,
  ): Promise<ToolResultClearing | undefined> {
    const replayed = await replayRun(
      null,
      STEPS_BEFORE_ITER2.filter((id) => id !== "count-tokens-1"),
      (id, result) => {
        if (id === "load-last-tokens") return { inputTokens: lastInputTokens, outputTokens: 1_000 };
        if (id !== "freeze-model-limits") return result;
        const { compaction: _, ...limits } = z.record(z.string(), z.unknown()).parse(result);
        return compaction === null ? limits : { ...limits, compaction };
      },
    );

    expect(replayed.result).toMatchObject({ status: "processed" });
    expect(replayed.countRequests()).toHaveLength(0);
    expect(replayed.messageRequests()).toHaveLength(1);
    return expectDefined(
      vi.mocked(replayed.deps.runStreamingAgentLoop).mock.calls[0],
      "loop call",
    )[0].clearToolResults;
  }

  it("replays the compaction policy its memo froze, not the one this build computes", async () => {
    // claude-sonnet-4-6's budget is 926,000: at 501,000 tokens this build
    // counts, past both its skip cutoffs (225,000, and 463,000 uncapped).
    const frozen: CompactionPolicy = {
      clearToolResults: { triggerTokens: 400_000, keep: 3, clearAtLeastTokens: 50_000 },
      summarizeAboveTokens: 700_000,
      truncateAboveTokens: 850_000,
      skipCountingBelowTokens: 600_000,
    };
    expect(await replayedWithoutCount(frozen, 500_000)).toEqual(frozen.clearToolResults);
  });

  it("replays a memo from before the compaction policy on the uncapped policy it planned with", async () => {
    // 301,000 tokens: under the full budget's skip cutoff (463,000), so the
    // turn planned no count, and past the ceiling's (225,000).
    expect(await replayedWithoutCount(null, 300_000)).toEqual({
      triggerTokens: 555_600,
      keep: 5,
      clearAtLeastTokens: 92_600,
    });
  });

  it("sends llm-iter2 the same bytes on a continuing epoch, announcing a core-memory change", async () => {
    // The digest this turn renders, so the stored epoch continues.
    const opening = replayDeps(null);
    await new InngestTestEngine({
      function: createHandleMessage(opening.deps),
      events: [event],
    }).execute();
    const [, opened] = expectDefined(
      vi.mocked(opening.deps.agentStore.insertOrRecoverSystemPromptSnapshot).mock.calls[0],
      "snapshot insert",
    );

    const sent = await replayedIter2(
      { configDigest: opened.configDigest },
      STEPS_BEFORE_ITER2.filter((id) => id !== "open-system-prompt-epoch"),
    );

    expect(sent).toContain('"text":"EPOCH PROMPT"');
    expect(sent).toContain("<core_memory_updates");
    expect(sent).toContain("earlier-signature");
  });
});

describe("handle-message — turn inputs frozen across re-invocations", () => {
  function profile(overrides: Record<string, unknown> = {}) {
    return {
      id: "profile-1",
      userId: null,
      name: "assistant",
      basePrompt: "test",
      model: "claude-sonnet-4-6",
      summarizationModel: null,
      extractionModel: null,
      autoRecall: "heuristic",
      voiceMode: "auto",
      toolSet: ["*"],
      memoryScope: null,
      profileClass: null,
      streamChunkChars: 4000,
      streamEdits: true,
      codingAutoapproveMode: "off",
      ...overrides,
    };
  }

  function stream(
    events: ContentFrame[],
    stopReason: "tool_use" | "end_turn",
  ): AsyncGenerator<ChatStreamFrame> {
    return scriptedStream(events, doneFrame(stopReason, { inputTokens: 10, outputTokens: 5 }));
  }

  /**
   * A provider that calls `call` as `t1`, then answers. `requests` snapshots
   * each request as sent: the loop keeps appending to `messages`.
   */
  function callThenAnswer(call: { name: string; input: Record<string, unknown> }) {
    const requests: ChatParams[] = [];
    const chatStream = vi.fn((params: ChatParams) => {
      requests.push(structuredClone(params));
      return requests.length === 1
        ? stream([{ type: "tool_start", id: "t1", ...call }], "tool_use")
        : stream([{ type: "text_delta", text: "done" }], "end_turn");
    });
    return { resolveProvider: mockResolver(mockProvider({ chatStream })), requests };
  }

  it("sends the same tools on every iteration when a skill stops loading mid-turn", async () => {
    // The skill's source becomes unreadable once it has run, so every later
    // invocation's live catalog drops it — as `listToolDefs` does for a skill
    // it can't read.
    let skillLoads = true;
    const skillRunner = mock<SkillRunner>();
    skillRunner.listToolDefs.mockImplementation(async () =>
      skillLoads
        ? [
            {
              name: "echo",
              description: "echo a number",
              inputs: { type: "object", properties: { n: { type: "number" } } },
              tier: "wasm",
              riskTier: "notify",
              gitSha: "abc1234",
            },
          ]
        : [],
    );
    skillRunner.invoke.mockImplementation(async () => {
      skillLoads = false;
      return ok({ runId: "skill-run-1", status: "success", output: 42 });
    });
    const { resolveProvider, requests } = callThenAnswer({ name: "echo", input: { n: 42 } });
    const deps = mockDeps({
      resolveProvider,
      agentStore: mockAgentStore({ getProfile: vi.fn().mockResolvedValue(profile()) }),
      skillRunner,
      runStreamingAgentLoop,
    });

    await new InngestTestEngine({ function: createHandleMessage(deps), events: [event] }).execute();

    expect(requests).toHaveLength(2);
    const [first, second] = requests;
    expect(first?.tools?.map((t) => t.name)).toEqual(["echo"]);
    // Byte-identical, key order included: the cached prefix starts here.
    expect(JSON.stringify(second?.tools)).toBe(JSON.stringify(first?.tools));
    // The skill ran once, and the follow-up carries its result rather than
    // an error for a tool the model was just offered.
    expect(skillRunner.invoke).toHaveBeenCalledTimes(1);
    expect(second?.messages.at(-1)?.content).toEqual([
      {
        type: "tool_result",
        toolUseId: "t1",
        content: JSON.stringify({ ok: true, runId: "skill-run-1", output: 42 }),
      },
    ]);
  });

  it("sends byte-identical tools when replayed from the server's copy of freeze-turn-inputs", async () => {
    // The server returns memoized step output with object keys sorted at every
    // depth (as `canonicalKeyOrder` does) and strings unchanged. A table
    // returned as an object fails this; one returned as JSON text passes.
    const builtIns = new ToolRegistry();
    builtIns.register(
      defineTool({
        retry: "safe",
        name: "draw",
        description: "Draw a picture",
        schema: z.object({
          prompt: z.string().describe("What to draw"),
          model: z.string().optional(),
        }),
        handler: async () => ok("ok"),
      }),
    );
    const sentTools: ToolDefinition[][] = [];
    const chatStream = vi.fn((params: ChatParams) => {
      sentTools.push(structuredClone(params.tools ?? []));
      return stream([{ type: "text_delta", text: "done" }], "end_turn");
    });
    const deps = mockDeps({
      tools: builtIns,
      resolveProvider: mockResolver(mockProvider({ chatStream })),
      agentStore: mockAgentStore({ getProfile: vi.fn().mockResolvedValue(profile()) }),
      runStreamingAgentLoop,
    });
    const fn = createHandleMessage(deps);

    await new InngestTestEngine({ function: fn, events: [event] }).execute();
    const { result: frozen } = await new InngestTestEngine({
      function: fn,
      events: [event],
    }).executeStep("freeze-turn-inputs");
    await new InngestTestEngine({
      function: fn,
      events: [event],
      steps: [{ id: "freeze-turn-inputs", handler: () => canonicalKeyOrder(frozen) }],
    }).execute();

    expect(sentTools).toHaveLength(2);
    const [first, second] = sentTools;
    // Non-vacuous: the schemas are not already in the server's key order.
    const schemas = expectDefined(first, "first run's tools").map((d) => d.parameters);
    expect(JSON.stringify(canonicalKeyOrder(schemas))).not.toBe(JSON.stringify(schemas));
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  describe("durable reads", () => {
    const getCurrentTime = expectDefined(
      createDefaultTools([], "UTC").get("get_current_time"),
      "get_current_time",
    );

    /** A turn calling `get_current_time` once, a spy on its handler, and the tool results sent. */
    function timeCallingTurn() {
      const handler = vi.fn(getCurrentTime.handler);
      const tools = new ToolRegistry();
      tools.register({ ...getCurrentTime, handler });
      const { resolveProvider, requests } = callThenAnswer({ name: "get_current_time", input: {} });
      const deps = mockDeps({
        tools,
        resolveProvider,
        agentStore: mockAgentStore({ getProfile: vi.fn().mockResolvedValue(profile()) }),
        runStreamingAgentLoop,
      });
      const toolResults = () =>
        requests.slice(1).map((r) => {
          const last = r.messages.at(-1)?.content;
          return Array.isArray(last) ? last.find((b) => b.type === "tool_result") : undefined;
        });
      return { deps, handler, toolResults };
    }

    const CACHED_TIME = '{"iso":"2026-01-01T00:00:00.000Z"}';

    it("sends a read's memoized output when its step is cached, without re-executing it", async () => {
      const { deps, handler, toolResults } = timeCallingTurn();

      await new InngestTestEngine({
        function: createHandleMessage(deps),
        events: [event],
        steps: [{ id: "tool-iter1-0", handler: () => CACHED_TIME }],
      }).execute();

      expect(handler).not.toHaveBeenCalled();
      expect(toolResults()).toEqual([
        { type: "tool_result", toolUseId: "t1", content: CACHED_TIME },
      ]);
    });

    it("sends a memoized success in the step's object form as the tool's output", async () => {
      const { deps, handler, toolResults } = timeCallingTurn();

      await new InngestTestEngine({
        function: createHandleMessage(deps),
        events: [event],
        steps: [{ id: "tool-iter1-0", handler: () => ({ ok: true, content: CACHED_TIME }) }],
      }).execute();

      expect(handler).not.toHaveBeenCalled();
      expect(toolResults()).toEqual([
        { type: "tool_result", toolUseId: "t1", content: CACHED_TIME },
      ]);
    });

    it("sends a memoized rejection as an is_error result, without re-executing the handler", async () => {
      const { deps, handler, toolResults } = timeCallingTurn();

      await new InngestTestEngine({
        function: createHandleMessage(deps),
        events: [event],
        steps: [
          { id: "tool-iter1-0", handler: () => ({ ok: false, message: "clock unavailable" }) },
        ],
      }).execute();

      expect(handler).not.toHaveBeenCalled();
      expect(toolResults()).toEqual([
        {
          type: "tool_result",
          toolUseId: "t1",
          content: "Error: clock unavailable",
          isError: true,
        },
      ]);
    });

    it("dispatches on the durability its run froze: a non-durable read runs in the bare body", async () => {
      // A memoized `freeze-turn-inputs` whose table offers the tool without `durable`.
      const nonDurable = new ToolRegistry();
      nonDurable.register(R.omit(getCurrentTime, ["durable"]));
      const frozenNonDurable = freezeToolTable(nonDurable);
      const { deps, handler, toolResults } = timeCallingTurn();
      expect(frozenNonDurable).not.toBe(freezeToolTable(deps.tools));
      const LIVE_TIME = '{"iso":"2026-06-01T12:00:00.000Z"}';
      handler.mockResolvedValue(ok(LIVE_TIME));

      await new InngestTestEngine({
        function: createHandleMessage(deps),
        events: [event],
        steps: [
          {
            id: "freeze-turn-inputs",
            handler: () => ({ voiceMode: false, tools: frozenNonDurable }),
          },
          // Never consulted: a non-durable call plans no step.
          { id: "tool-iter1-0", handler: () => CACHED_TIME },
        ],
      }).execute();

      expect(handler).toHaveBeenCalled();
      expect(toolResults()).toEqual([{ type: "tool_result", toolUseId: "t1", content: LIVE_TIME }]);
    });
  });

  it("turns on the cached freeze-turn-inputs, not on this invocation's reads", async () => {
    // Live, this turn has no tools and a profile that never voices; the cached
    // step offers `echo` and voices the reply. The prompt, the turn context,
    // the loop and the voice delivery all follow the cached step.
    const tts = {
      name: "openai",
      tts: vi.fn().mockResolvedValue({ audio: Buffer.from([1]), mediaType: "audio/ogg" }),
    };
    const router = mockDeliveryRouter({
      prepare: vi
        .fn()
        .mockResolvedValue(mockDeliveryHandle({ canDeliverVoice: vi.fn().mockReturnValue(true) })),
      resolveReplyTargets: vi
        .fn()
        .mockResolvedValue([{ sessionId: "session-1", voice: true, batch: true }]),
    });
    const echo = {
      name: "echo",
      description: "echo a number",
      inputSchema: { type: "object", properties: {} },
      durable: true,
    };
    const deps = mockDeps({
      agentStore: mockAgentStore({
        getProfile: vi.fn().mockResolvedValue(profile({ voiceMode: "never" })),
      }),
      voiceResolver: mockVoiceResolver(mockVoiceBundle({ tts })),
      deliveryRouter: router,
    });

    await new InngestTestEngine({
      function: createHandleMessage(deps),
      events: [event],
      steps: [
        {
          id: "freeze-turn-inputs",
          handler: () => ({ voiceMode: true, tools: JSON.stringify([echo]) }),
        },
      ],
    }).execute();

    const definitions = [
      { name: "echo", description: "echo a number", parameters: echo.inputSchema },
    ];
    expect(deps.promptSource.assemble).toHaveBeenCalledWith(
      expect.objectContaining({ toolDefinitions: definitions }),
    );
    expect(turnContextSent(deps)).toContain("Reply modality: voice");
    const [loopParams] = expectDefined(
      vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
      "runStreamingAgentLoop call",
    );
    expect(loopParams.tools.definitions()).toEqual(definitions);
    expect(tts.tts).toHaveBeenCalledTimes(1);
    expect(router.sendToSession).toHaveBeenCalledWith(
      "session-1",
      { kind: "voice", audio: { audio: Buffer.from([1]), mediaType: "audio/ogg" } },
      { messageId: "msg-1" },
    );
  });

  it("delivers the voice reply its turn context announced when the profile changes mid-turn", async () => {
    // A `/settings` change turns voice off right after the prompt is
    // assembled; the turn keeps the decision it made.
    let voiceMode = "always";
    const tts = {
      name: "openai",
      tts: vi.fn().mockResolvedValue({ audio: Buffer.from([1]), mediaType: "audio/ogg" }),
    };
    const router = mockDeliveryRouter({
      prepare: vi
        .fn()
        .mockResolvedValue(mockDeliveryHandle({ canDeliverVoice: vi.fn().mockReturnValue(true) })),
      resolveReplyTargets: vi
        .fn()
        .mockResolvedValue([{ sessionId: "session-1", voice: true, batch: true }]),
    });
    const deps = mockDeps({
      agentStore: mockAgentStore({
        getProfile: vi.fn().mockImplementation(async () => profile({ voiceMode })),
      }),
      promptSource: {
        assemble: vi.fn().mockImplementation(async () => {
          voiceMode = "never";
          return "system prompt";
        }),
        configuration: vi.fn().mockResolvedValue("configuration"),
      },
      voiceResolver: mockVoiceResolver(mockVoiceBundle({ tts })),
      deliveryRouter: router,
      transportStore: mockTransportStore({
        getVoiceMaxReplyChars: vi.fn().mockResolvedValue(700),
      }),
    });

    await new InngestTestEngine({ function: createHandleMessage(deps), events: [event] }).execute();

    expect(deps.promptSource.assemble).toHaveBeenCalled();
    expect(turnContextSent(deps)).toContain("Reply modality: voice");
    expect(tts.tts).toHaveBeenCalledTimes(1);
    expect(router.sendToSession).toHaveBeenCalledWith(
      "session-1",
      { kind: "voice", audio: { audio: Buffer.from([1]), mediaType: "audio/ogg" } },
      { messageId: "msg-1" },
    );
  });
});

describe("handle-message — core-memory scope frozen across re-invocations", () => {
  function gameProfile(profileClass: string | null) {
    return {
      id: "profile-1",
      userId: "user-1",
      name: "game",
      basePrompt: "test",
      model: "claude-sonnet-4-6",
      summarizationModel: null,
      extractionModel: null,
      autoRecall: "off",
      voiceMode: "auto",
      toolSet: ["*"],
      memoryScope: null,
      profileClass,
      streamChunkChars: 4000,
      streamEdits: true,
      codingAutoapproveMode: "off",
    };
  }

  /** A turn whose loop saves `identity`, for a profile of `profileClass`; the user's `game` class is restricted. */
  function scopeDeps(profileClass: string | null) {
    return mockDeps({
      agentStore: mockAgentStore({
        getProfile: vi.fn().mockResolvedValue(gameProfile(profileClass)),
        listProfileClasses: vi.fn().mockResolvedValue([{ name: "game", restricted: true }]),
      }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>(async ({ service }) => {
        await service.coreMemory.update("identity", "Name: Thorin");
        return finishedLoop({
          text: "Saved.",
          newMessages: [{ role: "assistant", content: [{ type: "text", text: "Saved." }] }],
        });
      }),
    });
  }

  /** The steps a turn of `scopeDeps` plans before its agent loop, in plan order. */
  const STEPS_BEFORE_LOOP = [
    "load-conversation",
    "last-assistant",
    "load-turn-snapshot",
    "load-inbound",
    "create-user-message",
    "load-turn-transcript",
    "freeze-core-memory-scope",
    "freeze-turn-inputs",
    "load-system-prompt",
    "freeze-model-limits",
    "load-last-tokens",
    "open-system-prompt-epoch",
    "render-turn-context",
  ];

  it("completes a run whose earlier memos predate freeze-core-memory-scope", async () => {
    // An older build ran every step before the loop; its memos, as the server
    // returns them, carry no scope step.
    const source = scopeDeps("game");
    const steps = [];
    for (const id of STEPS_BEFORE_LOOP.filter((id) => id !== "freeze-core-memory-scope")) {
      const { result } = await new InngestTestEngine({
        function: createHandleMessage(source),
        events: [event],
      }).executeStep(id);
      steps.push({ id, handler: () => canonicalKeyOrder(result) });
    }

    const resumed = scopeDeps("game");
    const { error } = await new InngestTestEngine({
      function: createHandleMessage(resumed),
      events: [event],
      steps,
    }).execute();

    expect(error).toBeUndefined();
    // The memoized steps stood: nothing before the loop re-ran.
    expect(resumed.promptSource.assemble).not.toHaveBeenCalled();
    expect(resumed.agentStore.insertOrRecoverTurnContext).not.toHaveBeenCalled();
    // The new step ran, and the turn's write followed it.
    expect(resumed.agentStore.upsertCoreMemoryBlock).toHaveBeenCalledWith(expect.anything(), {
      userId: "user-1",
      profileClass: "game",
      key: "identity",
      content: "Name: Thorin",
    });
    expect(resumed.agentStore.insertMessages).toHaveBeenCalledTimes(1);
  });

  it("completes a run whose earlier memos predate the system prompt snapshot", async () => {
    // An older build assembled the prompt in `assemble-prompt` and ran the rest
    // of the steps before the loop; neither snapshot step ran.
    const source = scopeDeps("game");
    const steps: Array<{ id: string; handler: () => unknown }> = [
      { id: "assemble-prompt", handler: () => "prompt from the older build" },
    ];
    const snapshotSteps = ["load-system-prompt", "open-system-prompt-epoch"];
    for (const id of STEPS_BEFORE_LOOP.filter((id) => !snapshotSteps.includes(id))) {
      const { result } = await new InngestTestEngine({
        function: createHandleMessage(source),
        events: [event],
      }).executeStep(id);
      steps.push({ id, handler: () => canonicalKeyOrder(result) });
    }

    const resumed = scopeDeps("game");
    const { error } = await new InngestTestEngine({
      function: createHandleMessage(resumed),
      events: [event],
      steps,
    }).execute();

    expect(error).toBeUndefined();
    // The memoized steps stood, and the new ones ran once: the turn opens the
    // conversation's first epoch and sends it.
    expect(resumed.agentStore.insertOrRecoverTurnContext).not.toHaveBeenCalled();
    expect(resumed.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledTimes(1);
    expect(loopSystemPrompt(resumed)).toBe("system prompt");
    expect(resumed.agentStore.insertMessages).toHaveBeenCalledTimes(1);
  });

  it("reads and writes the cached scope, not this invocation's profile", async () => {
    // The profile lost its class after the scope was frozen.
    const deps = scopeDeps(null);

    await new InngestTestEngine({
      function: createHandleMessage(deps),
      events: [event],
      steps: [
        {
          id: "freeze-core-memory-scope",
          handler: () => ({ kind: "classed", profileClass: "game", restricted: true }),
        },
      ],
    }).execute();

    expect(deps.agentStore.getCoreMemoryBlocks).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
      "game",
    );
    expect(deps.agentStore.upsertCoreMemoryBlock).toHaveBeenCalledWith(expect.anything(), {
      userId: "user-1",
      profileClass: "game",
      key: "identity",
      content: "Name: Thorin",
    });
    // Non-vacuity: live, the same profile writes the shared block.
    const live = scopeDeps(null);
    await new InngestTestEngine({ function: createHandleMessage(live), events: [event] }).execute();
    expect(live.agentStore.upsertCoreMemoryBlock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ profileClass: null, key: "identity" }),
    );
  });
});

describe("handle-message — trace join keys", () => {
  let harness: OtelHarness;
  beforeAll(() => {
    harness = setupOtelHarness({ activeContext: true });
  });
  afterAll(async () => {
    await harness.shutdown();
  });

  it("puts the conversation and run ids on every invocation's inngest.execution span", async () => {
    const { ctx } = await new InngestTestEngine({
      function: createHandleMessage(mockDeps()),
      events: [event],
    }).execute();

    // One per invocation: the body re-runs at every step boundary. The test
    // engine mints a run id per invocation; Inngest keeps one for the run.
    const executions = harness.getSpans().filter((s) => s.name === "inngest.execution");
    expect(executions.length).toBeGreaterThan(1);
    expect(executions.map((s) => s.attributes["gen_ai.conversation.id"])).toEqual(
      executions.map(() => "conv-1"),
    );
    expect(executions.map((s) => typeof s.attributes["cogmo.run_id"])).toEqual(
      executions.map(() => "string"),
    );
    expect(executions.map((s) => s.attributes["cogmo.run_id"])).toContain(ctx.runId);
  });
});
