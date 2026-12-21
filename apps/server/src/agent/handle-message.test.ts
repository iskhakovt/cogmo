import { NonRetriableError, StepError } from "inngest";
import { err, ok } from "neverthrow";
import * as R from "remeda";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { z } from "zod";
import { conversationTurnConcurrency } from "../inngest/concurrency.js";
import type { EventPublisher } from "../inngest/durable.js";
import type { inboundReady } from "../inngest/events.js";
import { openAICompatibleAttachmentLimits } from "../llm/attachment-limits.js";
import { MAX_REQUEST_BYTES, MAX_VIEW_BYTES } from "../llm/request-size.js";
import { ProviderConfigError } from "../llm/resolver.js";
import type { ChatParams, ChatStreamFrame, Message, StopReason } from "../llm/types.js";
import { logger } from "../logger.js";
import type { McpRegistry } from "../mcp/registry.js";
import { memoryRecallFailures, promptPrefixViolations, replyAnnounceFailures } from "../metrics.js";
import type { SkillRunner } from "../skills/runner.js";
import type { Dispatcher } from "../temporal/flow/dispatcher.js";
import { createDualPublisher } from "../temporal/publisher.js";
import { assertInstanceOf, expectDefined } from "../test/assertions.js";
import {
  directStep,
  doneFrame,
  FAKE_TX,
  fakeReplyDeliveries,
  fakeRunInTx,
  finishedLoop,
  invokeInngestFn,
  invokeInngestOnFailure,
  MOCK_MESSAGE_CREATED_AT,
  MOCK_SNAPSHOT_CREATED_AT,
  type MockStep,
  mockAgentStore,
  mockAttachmentStore,
  mockDeliveryHandle,
  mockDeliveryRouter,
  mockFileWorkspace,
  mockImages,
  mockMemoryProvider,
  mockProvider,
  mockResolver,
  mockStep,
  mockToolRegistry,
  mockTransportStore,
  mockVoiceBundle,
  mockVoiceResolver,
  pendingInbound,
  scriptedStream,
  TEST_PREFIX_VIOLATION,
  turnContextSent,
  turnFixture,
} from "../test/factories.js";
import { liveRegisterResult } from "../test/skills-fixtures.js";
import type { StreamDeliveryError } from "../transport/delivery-router.js";
import { createAttachmentReader } from "./attachments/attachment-reader.js";
import { compactionPolicy } from "./context.js";
import type { InboundContent } from "./conversation/inbound-content.js";
import { loadTurnHistory } from "./conversation/load-turn-history.js";
import { coreMemoryTools } from "./core-memory-tools.js";
import { readFile } from "./file-tools.js";
import type { HandleMessageDeps } from "./handle-message.js";
import { createHandleMessage } from "./handle-message.js";
import type { ImageToolsLoader } from "./image-tools-loader.js";
import { runStreamingAgentLoop, type StepRunner } from "./loop.js";
import { memoryTools } from "./memory-tools.js";
import { DefaultPromptSource } from "./prompt.js";
import type {
  AgentStore,
  StoredTurnContext,
  SystemPromptSnapshot,
  TranscriptRow,
} from "./store/index.js";
import type { CooldownState } from "./store/schema.js";
import type { TurnBatchSource } from "./store/turns.js";
import type { StoredContent, StoredMessage } from "./stored-content.js";
import { ToolRegistry, type ToolSpec } from "./tools.js";
import { baseDigest, PrefixViolationError, type TranscriptHead } from "./transcript-head.js";
import { asNonRetriable, failureCause } from "./turn-step-runner.js";

type InboundReadyData = z.infer<typeof inboundReady.schema>;

interface HandleMessageCtx {
  event: { data: InboundReadyData };
  step: MockStep;
  runId: string;
}

// Shape Inngest passes to `onFailure`: `data` wraps the original event
// alongside `run_id`. `step` here is a partial — onFailure only calls
// `run` (its emit is a `run` step that sends through the publisher), so we
// keep the minimal surface our handler touches rather than reach for the
// full Inngest step type.
interface HandleMessageFailureCtx {
  event: {
    data: {
      run_id: string;
      event: { data: InboundReadyData };
    };
  };
  error: Error;
  step: {
    run: ReturnType<typeof vi.fn>;
  };
}

function mockDeps(overrides?: Partial<HandleMessageDeps>): HandleMessageDeps {
  return {
    runInTx: fakeRunInTx,
    publisher: mock<EventPublisher>(),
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
    deliveryRouter: mockDeliveryRouter(),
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

const testEvent: { data: InboundReadyData } = {
  data: { conversationId: "conv-1", triggerInboundId: "inbound-1" },
};

const testRunId = "run-123";

/**
 * A conversation in `cooldownState`, read alike by `load-conversation` and by
 * the admission's conversation write, whose clock is the test's.
 */
function coolingConversation(cooldownState: CooldownState): Partial<AgentStore> {
  return {
    getConversation: vi.fn().mockResolvedValue({
      id: "conv-1",
      userId: "user-1",
      profileId: "profile-1",
      isPrivate: true,
      cooldownState,
      voiceMode: null,
    }),
    lockConversationForTurn: vi.fn(async (_tx, conversationId: string) => ({
      conversationId,
      cooldownState,
      now: new Date(),
    })),
  };
}

/** The conversation's pending rows, which the run admits into `turn-1`; a row is `user` unless it says. */
function inbound(
  rows: ReadonlyArray<{ id: string; content: InboundContent; source?: TurnBatchSource }>,
) {
  return pendingInbound(rows.map((row) => ({ source: "user" as const, ...row })));
}

describe("createHandleMessage", () => {
  it("shares the conversation-turn concurrency with pipeline stage turns", () => {
    expect(createHandleMessage(mockDeps()).opts.concurrency).toBe(conversationTurnConcurrency);
  });

  it("admits the conversation's pending rows into a turn keyed on the run", async () => {
    const deps = mockDeps();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.agentStore.admitTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ conversationId: "conv-1" }),
      {
        executionKey: `inngest:${testRunId}`,
        batchSource: "user",
        inboundIds: ["inbound-1"],
        deferredIds: [],
        probedCooldownEpoch: null,
      },
    );
    expect(deps.agentStore.completeTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ conversationId: "conv-1" }),
      "turn-1",
      "msg-1",
    );
  });

  it("calls promptSource.assemble with the loaded conversation context", async () => {
    const deps = mockDeps();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // assemble receives pre-loaded data (profile, rules, core memory, the
    // per-turn tool catalog), not a store reference. The use case
    // `loadConversationContext` does the loading inside one transaction;
    // the prompt source is a pure formatter.
    expect(deps.promptSource.assemble).toHaveBeenCalledWith({
      profile: expect.objectContaining({ id: "profile-1" }),
      rules: [],
      coreMemory: { scope: { kind: "unclassed" }, blocks: [] },
      toolDefinitions: expect.any(Array),
    });
  });

  it("renders the core memory of the conversation's user", async () => {
    const blocksByUser = new Map([
      ["user-1", [{ key: "user_profile", content: "Name: Ana" }]],
      ["user-2", [{ key: "user_profile", content: "Name: Ben" }]],
    ]);
    const deps = mockDeps({
      agentStore: mockAgentStore({
        getConversation: vi.fn().mockResolvedValue({
          id: "conv-1",
          userId: "user-2",
          profileId: "profile-1",
          isPrivate: true,
          cooldownState: null,
          voiceMode: null,
        }),
        getCoreMemoryBlocks: vi
          .fn()
          .mockImplementation(
            async (_tx: unknown, userId: string) => blocksByUser.get(userId) ?? [],
          ),
      }),
    });
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.promptSource.assemble).toHaveBeenCalledWith(
      expect.objectContaining({
        coreMemory: {
          scope: { kind: "unclassed" },
          blocks: [{ key: "user_profile", content: "Name: Ben" }],
        },
      }),
    );
  });

  it("uses model from profile", async () => {
    const deps = mockDeps();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.runStreamingAgentLoop).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-sonnet-4-6" }),
    );
  });

  it("creates service with memory recall and retain", async () => {
    const deps = mockDeps();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.runStreamingAgentLoop).toHaveBeenCalledWith(
      expect.objectContaining({
        service: expect.objectContaining({
          memory: expect.objectContaining({
            recall: expect.any(Function),
            retain: expect.any(Function),
          }),
        }),
      }),
    );
  });

  it("freezes profile+model snapshot at turn start — survives mid-turn profile switch", async () => {
    // Simulate getProfile being called once at snapshot time (returning snapshot model),
    // then a second getProfile call later (e.g. for auto-recall) returning a different model
    // — the stamps on messages must still reflect the snapshot, not the later value.
    const getProfile = vi
      .fn()
      .mockResolvedValueOnce({
        id: "profile-1",
        userId: null,
        name: "assistant",
        basePrompt: "a",
        model: "claude-sonnet-4-6",
        summarizationModel: null,
        extractionModel: null,
        autoRecall: "heuristic" as const,
        toolSet: [],
        memoryScope: null,
      })
      .mockResolvedValue({
        id: "profile-1",
        userId: null,
        name: "assistant",
        basePrompt: "b",
        model: "claude-opus-4-6",
        summarizationModel: null,
        extractionModel: null,
        autoRecall: "heuristic" as const,
        toolSet: [],
        memoryScope: null,
      });
    const deps = mockDeps({
      agentStore: mockAgentStore({ getProfile }),
    });
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // Pin that the mid-turn reload actually happened — the test would false-pass if
    // the second getProfile call were removed (e.g., someone caches the snapshot globally).
    expect(getProfile.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Both inserts stamped with the first (snapshot) profile+model, not the later change
    expect(deps.agentStore.insertMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ profileId: "profile-1", model: "claude-sonnet-4-6" }),
    );
    expect(deps.agentStore.insertMessages).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ profileId: "profile-1", model: "claude-sonnet-4-6" }),
    );
  });

  it("inserts user and assistant messages via agentStore", async () => {
    const deps = mockDeps();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // User message via insertMessage — stamped with the turn snapshot
    expect(deps.agentStore.insertMessage).toHaveBeenCalledTimes(1);
    expect(deps.agentStore.insertMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        role: "user",
        lastInboundMessageId: "inbound-1",
        profileId: "profile-1",
        model: "claude-sonnet-4-6",
      }),
    );
    // Assistant + tool turns via insertMessages (atomic batch) — same snapshot
    expect(deps.agentStore.insertMessages).toHaveBeenCalledTimes(1);
    expect(deps.agentStore.insertMessages).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        conversationId: "conv-1",
        lastInboundMessageId: "inbound-1",
        profileId: "profile-1",
        model: "claude-sonnet-4-6",
      }),
    );
  });

  it("writes the batch's last inbound on the user row and records the row on the turn", async () => {
    const deps = mockDeps({
      agentStore: mockAgentStore(
        inbound([
          { id: "inbound-1", content: "first" },
          { id: "inbound-2", content: "second" },
        ]),
      ),
    });
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.agentStore.insertMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        role: "user",
        firstInboundMessageId: null,
        lastInboundMessageId: "inbound-2",
      }),
    );
    expect(deps.agentStore.setTurnUserMessage).toHaveBeenCalledWith(
      expect.anything(),
      "turn-1",
      "msg-1",
    );
  });

  it("publishes response/ready in a step, keyed on the reply", async () => {
    const publisher = mock<EventPublisher>();
    const deps = mockDeps({ publisher });
    const step = mockStep();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step,
      runId: testRunId,
    });

    expect(step.run).toHaveBeenCalledWith("send-response", expect.any(Function));
    expect(publisher.send).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "response/ready",
        id: "response-ready-msg-1",
        data: { conversationId: "conv-1", messageId: "msg-1" },
      }),
    );
  });

  // Per-invocation child logger threads runId + conversationId through the
  // agent loop so future Class C/D telemetry inside the loop can be joined
  // to `conversation/degraded` / `conversation/errored` events by those two
  // fields without per-emission ceremony. See design/agent-resilience.md →
  // Telemetry.
  it("passes a child turnLogger bound to runId + conversationId into the agent loop", async () => {
    // Module-level `const log = logger.child(...)` calls elsewhere in `src/`
    // execute at import time — before this spy is installed — so they don't
    // route through it. The spy reliably catches only the orchestrator's
    // per-turn child creation, which is what we want to assert against.
    const childLogger = mock<ReturnType<typeof logger.child>>();
    const childSpy = vi.spyOn(logger, "child").mockReturnValue(childLogger);

    try {
      const deps = mockDeps();
      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(childSpy).toHaveBeenCalledTimes(1);
      expect(childSpy).toHaveBeenCalledWith({
        runId: testRunId,
        conversationId: "conv-1",
      });
      expect(deps.runStreamingAgentLoop).toHaveBeenCalledWith(
        expect.objectContaining({ turnLogger: childLogger }),
      );
    } finally {
      childSpy.mockRestore();
    }
  });

  it("warns on the turn logger when the history it sends needs a repair", async () => {
    const childLogger = mock<ReturnType<typeof logger.child>>();
    const childSpy = vi.spyOn(logger, "child").mockReturnValue(childLogger);

    try {
      // A stray tool_result, as an earlier bug could have stored: the turn's
      // transcript drops it when it opens.
      const deps = mockDeps({
        agentStore: mockAgentStore({
          listMessages: vi.fn().mockResolvedValue([
            {
              id: "m1",
              role: "user",
              content: [
                { type: "tool_result", toolUseId: "ghost", content: "stray" },
                { type: "text", text: "hi" },
              ],
              transcriptHead: null,
            },
            { id: "m2", role: "assistant", content: "hello", transcriptHead: null },
            { id: "msg-1", role: "user", content: "hello", transcriptHead: null },
          ]),
        }),
      });
      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(childLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ repairCount: 1 }),
        "transcript history invariants repaired",
      );
    } finally {
      childSpy.mockRestore();
    }
  });

  it("calls deliveryRouter.prepare with full routing context", async () => {
    const deps = mockDeps();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.deliveryRouter.prepare).toHaveBeenCalledWith({
      conversationId: "conv-1",
      streamKey: "run-123",
      isPrivate: true,
      routing: { kind: "reply", inboundIds: ["inbound-1"] },
      streamOpts: { chunkChars: 4000, allowEdits: true },
    });
  });

  it("passes onEvent that calls delivery.push", async () => {
    const handle = mockDeliveryHandle();
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>(async (params) => {
        await params.onEvent({ type: "text_delta", text: "hi" });
        return finishedLoop({
          text: "hi",
          newMessages: [{ role: "assistant", content: [{ type: "text", text: "hi" }] }],
        });
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(handle.push).toHaveBeenCalledWith({ type: "text_delta", text: "hi" });
  });

  it("calls delivery.finish on success", async () => {
    const handle = mockDeliveryHandle();
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(handle.finish).toHaveBeenCalled();
  });

  it("calls delivery.abort on error and re-throws", async () => {
    const handle = mockDeliveryHandle();
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop: vi
        .fn<typeof runStreamingAgentLoop>()
        .mockRejectedValue(new Error("LLM failed")),
    });

    await expect(
      invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      }),
    ).rejects.toThrow("LLM failed");

    expect(handle.abort).toHaveBeenCalledWith("LLM failed");
    expect(handle.finish).not.toHaveBeenCalled();
  });

  it("aborts the stream when the degraded apology can't be pushed", async () => {
    // The failure comes after the loop returned, from the step that streams
    // the apology, and still closes the stream as aborted.
    const handle = mockDeliveryHandle({
      push: vi
        .fn()
        .mockResolvedValue(
          err({ failures: [{ sessionId: "session-tg", reason: "telegram: chat not found" }] }),
        ),
    });
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          degraded: { reason: "model returned an empty turn", subtype: "empty_end_turn" },
        }),
      ),
    });

    await expect(
      invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      }),
    ).rejects.toThrow("stream delivery failed: telegram: chat not found");

    expect(handle.abort).toHaveBeenCalledWith("stream delivery failed: telegram: chat not found");
    expect(handle.finish).not.toHaveBeenCalled();
    expect(deps.agentStore.insertMessages).not.toHaveBeenCalled();
  });

  // Provider-error → Inngest retry policy translation. A 400 (or any 4xx
  // except 408/425/429) is deterministic — same request, same failure.
  // Wrapping in NonRetriableError stops Inngest from burning retries.
  it("wraps non-retriable provider errors in NonRetriableError", async () => {
    const handle = mockDeliveryHandle();
    const apiError = Object.assign(new Error("Bad Request"), { status: 400 });
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockRejectedValue(apiError),
    });

    let caught: unknown;
    try {
      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });
    } catch (err) {
      caught = err;
    }

    assertInstanceOf(caught, NonRetriableError);
    expect(caught.message).toBe("Bad Request");
    expect(caught.cause).toBe(apiError);
    expect(handle.abort).toHaveBeenCalledWith("Bad Request");
  });

  it("fails without retrying when the turn's user row is missing", async () => {
    const deps = mockDeps({
      agentStore: mockAgentStore({
        findUserMessage: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const failure = invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    await expect(failure).rejects.toBeInstanceOf(NonRetriableError);
    await expect(failure).rejects.toThrow("conversation conv-1 has no user row msg-1");
    expect(deps.runStreamingAgentLoop).not.toHaveBeenCalled();
  });

  // Inngest invokes `onFailure` after retries exhaust (or immediately on a
  // NonRetriableError). Without this handler the run dies silently — no user
  // notification, no downstream signal. The handler reaches the user via
  // `notifyConversation` (no in-flight stream to push status into) and emits
  // `conversation/errored` so future recovery / evolution paths can react.
  it("onFailure notifies user and emits conversation/errored", async () => {
    const notifyConversation = vi.fn().mockResolvedValue(undefined);
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ notifyConversation }),
    });
    const fn = createHandleMessage(deps);
    const sendEvent = vi.mocked(deps.publisher.send);

    const stepRun = vi
      .fn()
      .mockImplementation(async (_id: string, body: () => Promise<unknown>) => body());
    const stepCtx = { run: stepRun };
    const failureEvent = {
      data: {
        run_id: "run-failed-1",
        event: { data: { conversationId: "conv-1", triggerInboundId: "inbound-1" } },
      },
    };
    // Reflect the production shape: handle-message rewraps non-retriable
    // provider errors as NonRetriableError, so `error` Inngest passes to
    // onFailure has name=NonRetriableError and `cause` carries the original
    // (e.g. BadRequestError). Asserting against the unwrapped class would
    // false-pass; we want both surfaced.
    const upstream = new Error("Bad Request");
    upstream.name = "BadRequestError";
    const error = new Error("Bad Request", { cause: upstream });
    error.name = "NonRetriableError";

    // Track call order — emission must precede notification so the durable
    // signal is recorded before the best-effort user-facing courtesy.
    const callOrder: string[] = [];
    sendEvent.mockImplementation(async () => {
      callOrder.push("sendEvent");
    });
    notifyConversation.mockImplementation(async () => {
      callOrder.push("notifyConversation");
    });

    await invokeInngestOnFailure<HandleMessageFailureCtx>(fn, {
      event: failureEvent,
      error,
      step: stepCtx,
    });

    expect(callOrder).toEqual(["sendEvent", "notifyConversation"]);

    expect(notifyConversation).toHaveBeenCalledTimes(1);
    expect(notifyConversation.mock.calls[0]![0]).toBe("conv-1");
    expect(notifyConversation.mock.calls[0]![1]).toMatch(/error/i);

    expect(sendEvent).toHaveBeenCalledTimes(1);
    expect(stepRun.mock.calls[0]?.[0]).toBe("emit-conversation-errored");
    const [payload] = sendEvent.mock.calls[0]!;
    expect(payload).toMatchObject({
      name: "conversation/errored",
      // Bus-level dedup with the worker-death reconcile. Both emitters
      // funnel through `buildConversationErroredEvent` so the id format
      // can't drift. Removing this assertion silently re-opens the
      // double-cooldown-bump bug PR #297 review caught — keep it.
      id: "errored-run-failed-1",
      data: {
        conversationId: "conv-1",
        runId: "run-failed-1",
        triggerInboundId: "inbound-1",
        errorClass: "NonRetriableError",
        causeClass: "BadRequestError",
      },
    });
    // The message can quote the conversation; the event reaches Temporal.
    expect(payload).not.toHaveProperty("data.errorMessage");
  });

  describe("onFailure on a provider refusal", () => {
    const pdfRow = {
      id: "m3",
      cursor: "inbound-1",
      role: "user" as const,
      content: [
        {
          type: "document_ref" as const,
          path: "inbound/r.pdf",
          mediaType: "application/pdf",
          name: "r.pdf",
          bytes: 3,
        },
      ],
    };

    function refused(status: number) {
      const callOrder: string[] = [];
      const deps = mockDeps({
        agentStore: mockAgentStore({
          getLastAssistantMessage: vi
            .fn()
            .mockResolvedValue({ id: "m2", lastInboundMessageId: "inbound-0" }),
          listUserRowsAfter: vi.fn().mockResolvedValue([pdfRow]),
          findTurnByExecutionKey: vi
            .fn()
            .mockResolvedValue(
              turnFixture("failed", { executionKey: "inngest:run-refused", userMessageId: "m3" }),
            ),
        }),
        transportStore: mockTransportStore({
          rejectAttachmentOriginals: vi.fn(async () => {
            callOrder.push("reject");
            return 1;
          }),
        }),
        deliveryRouter: mockDeliveryRouter({
          notifyConversation: vi.fn(async () => {
            callOrder.push("notify");
          }),
        }),
      });
      const stepRun = vi.fn(async (_id: string, body: () => Promise<unknown>) => body());
      const sendEvent = vi.mocked(deps.publisher.send).mockImplementation(async () => {
        callOrder.push("emit");
      });
      // As the step runner raises it on the turn's first iteration.
      const upstream = Object.assign(new Error(`${status} refused`), {
        name: "BadRequestError",
        status,
      });
      const invoke = () =>
        invokeInngestOnFailure<HandleMessageFailureCtx>(createHandleMessage(deps), {
          event: {
            data: {
              run_id: "run-refused",
              event: { data: { conversationId: "conv-1", triggerInboundId: "inbound-1" } },
            },
          },
          error: asNonRetriable(upstream, { step: "llm-iter1", cursor: "inbound-1" }),
          step: { run: stepRun },
        });
      return { deps, stepRun, sendEvent, callOrder, invoke };
    }

    it("marks the failed turn's attachments rejected before telling the user to try again", async () => {
      const { deps, stepRun, sendEvent, callOrder, invoke } = refused(400);

      await invoke();

      expect(callOrder).toEqual(["emit", "reject", "notify"]);
      expect(stepRun.mock.calls.map(([id]) => id)).toEqual([
        "emit-conversation-errored",
        "mark-rejected-attachments",
        "notify-user",
      ]);
      expect(deps.transportStore.rejectAttachmentOriginals).toHaveBeenCalledWith(
        expect.anything(),
        ["inbound/r.pdf"],
        "bad_request",
      );
      // The refusal link doesn't hide the provider's class from the reflector.
      expect(sendEvent.mock.calls[0]).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({
            errorClass: "NonRetriableError",
            causeClass: "BadRequestError",
          }),
        }),
      ]);
    });

    it("marks nothing on a 401", async () => {
      const { deps, stepRun, callOrder, invoke } = refused(401);

      await invoke();

      expect(callOrder).toEqual(["emit", "notify"]);
      expect(stepRun.mock.calls.map(([id]) => id)).toEqual([
        "emit-conversation-errored",
        "notify-user",
      ]);
      expect(deps.transportStore.rejectAttachmentOriginals).not.toHaveBeenCalled();
    });

    it("still tells the user when the marks fail", async () => {
      const { deps, callOrder, invoke } = refused(400);
      vi.mocked(deps.transportStore.rejectAttachmentOriginals).mockRejectedValue(
        new Error("db down"),
      );

      await expect(invoke()).resolves.toBeUndefined();

      expect(callOrder).toEqual(["emit", "notify"]);
    });
  });

  // When the run failed without an upstream cause (e.g. our own programmer
  // error rather than a wrapped provider error), causeClass is null —
  // distinguishable from "we didn't capture it" so downstream consumers
  // know there's nothing to unwrap.
  it("onFailure emits causeClass: null when error has no cause", async () => {
    const deps = mockDeps();
    const fn = createHandleMessage(deps);
    const sendEvent = vi.mocked(deps.publisher.send);
    const stepRun = vi
      .fn()
      .mockImplementation(async (_id: string, body: () => Promise<unknown>) => body());
    const stepCtx = { run: stepRun };
    const failureEvent = {
      data: {
        run_id: "run-failed-3",
        event: { data: { conversationId: "conv-3", triggerInboundId: null } },
      },
    };
    const error = new Error("internal");

    await invokeInngestOnFailure<HandleMessageFailureCtx>(fn, {
      event: failureEvent,
      error,
      step: stepCtx,
    });

    expect(sendEvent).toHaveBeenCalledTimes(1);
    expect(sendEvent.mock.calls[0]![0]).toMatchObject({
      data: {
        triggerInboundId: null,
        causeClass: null,
      },
    });
  });

  it("onFailure tells no one to try again when the run's turn completed", async () => {
    const notifyConversation = vi.fn();
    const findTurnByExecutionKey = vi
      .fn()
      .mockResolvedValue(turnFixture("completed", { executionKey: "inngest:run-failed-4" }));
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ notifyConversation }),
      agentStore: mockAgentStore({ findTurnByExecutionKey }),
    });
    const stepRun = vi
      .fn()
      .mockImplementation(async (_id: string, body: () => Promise<unknown>) => body());

    await invokeInngestOnFailure<HandleMessageFailureCtx>(createHandleMessage(deps), {
      event: {
        data: {
          run_id: "run-failed-4",
          event: { data: { conversationId: "conv-4", triggerInboundId: "inbound-4" } },
        },
      },
      error: new Error("delivery failed"),
      step: { run: stepRun },
    });

    // The errored event still goes out; recovery reads the turn and arms nothing.
    expect(vi.mocked(deps.publisher.send)).toHaveBeenCalledTimes(1);
    expect(notifyConversation).not.toHaveBeenCalled();
  });

  it("onFailure still notifies when this failure's own Fail ran first and the turn reads failed", async () => {
    // `emit-conversation-errored` precedes `notify-user`, so the
    // `recover-conversation` it triggers can fail the turn before the notice:
    // `failed` is this report's own Fail, and the notice is its only one.
    const notifyConversation = vi.fn();
    const findTurnByExecutionKey = vi
      .fn()
      .mockResolvedValue(turnFixture("failed", { executionKey: "inngest:run-failed-5" }));
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ notifyConversation }),
      agentStore: mockAgentStore({ findTurnByExecutionKey }),
    });
    const stepRun = vi
      .fn()
      .mockImplementation(async (_id: string, body: () => Promise<unknown>) => body());

    await invokeInngestOnFailure<HandleMessageFailureCtx>(createHandleMessage(deps), {
      event: {
        data: {
          run_id: "run-failed-5",
          event: { data: { conversationId: "conv-5", triggerInboundId: "inbound-5" } },
        },
      },
      error: new Error("provider down"),
      step: { run: stepRun },
    });

    expect(notifyConversation).toHaveBeenCalledTimes(1);
  });

  it("onFailure sends no notice for a turn failed because its rows were deleted", async () => {
    const notifyConversation = vi.fn();
    const findTurnByExecutionKey = vi.fn().mockResolvedValue({
      ...turnFixture("failed", { executionKey: "inngest:run-failed-6" }),
      failureKind: "rows_deleted",
    });
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ notifyConversation }),
      agentStore: mockAgentStore({ findTurnByExecutionKey }),
    });
    const stepRun = vi
      .fn()
      .mockImplementation(async (_id: string, body: () => Promise<unknown>) => body());

    await invokeInngestOnFailure<HandleMessageFailureCtx>(createHandleMessage(deps), {
      event: {
        data: {
          run_id: "run-failed-6",
          event: { data: { conversationId: "conv-6", triggerInboundId: "inbound-6" } },
        },
      },
      error: new Error("late failure"),
      step: { run: stepRun },
    });

    expect(notifyConversation).not.toHaveBeenCalled();
  });

  it.each([
    "bad_request",
    "auth",
    "billing",
    "provider_unavailable",
    "timed_out",
    "cancelled",
    "terminated",
  ] as const)("onFailure notifies for a turn failed %s", async (failureKind) => {
    const notifyConversation = vi.fn();
    const findTurnByExecutionKey = vi.fn().mockResolvedValue({
      ...turnFixture("failed", { executionKey: "inngest:run-failed-7" }),
      failureKind,
    });
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ notifyConversation }),
      agentStore: mockAgentStore({ findTurnByExecutionKey }),
    });
    const stepRun = vi
      .fn()
      .mockImplementation(async (_id: string, body: () => Promise<unknown>) => body());

    await invokeInngestOnFailure<HandleMessageFailureCtx>(createHandleMessage(deps), {
      event: {
        data: {
          run_id: "run-failed-7",
          event: { data: { conversationId: "conv-7", triggerInboundId: "inbound-7" } },
        },
      },
      error: new Error("late failure"),
      step: { run: stepRun },
    });

    expect(notifyConversation).toHaveBeenCalledTimes(1);
  });

  // Notification is best-effort. If `notifyConversation` throws (e.g. DB
  // outage on session lookup), the handler must NOT propagate the error —
  // `conversation/errored` has already been emitted (the durable signal is
  // safe), and onFailure throwing would just produce a useless retry storm.
  it("onFailure swallows notifyConversation failures so the durable event sticks", async () => {
    const notifyConversation = vi.fn().mockRejectedValue(new Error("db offline"));
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ notifyConversation }),
    });
    const fn = createHandleMessage(deps);
    const sendEvent = vi.mocked(deps.publisher.send);

    const stepRun = vi
      .fn()
      .mockImplementation(async (_id: string, body: () => Promise<unknown>) => body());
    const stepCtx = { run: stepRun };
    const failureEvent = {
      data: {
        run_id: "run-failed-2",
        event: { data: { conversationId: "conv-2", triggerInboundId: "inbound-2" } },
      },
    };
    const error = new Error("boom");

    // Must NOT throw, even though notifyConversation rejects.
    await expect(
      invokeInngestOnFailure<HandleMessageFailureCtx>(fn, {
        event: failureEvent,
        error,
        step: stepCtx,
      }),
    ).resolves.toBeUndefined();

    // Durable signal still emitted — the whole point.
    expect(sendEvent).toHaveBeenCalledTimes(1);
    expect(stepRun.mock.calls[0]?.[0]).toBe("emit-conversation-errored");
    // Notify was attempted.
    expect(notifyConversation).toHaveBeenCalledTimes(1);
  });

  it("rethrows retriable provider errors as-is so Inngest retries them", async () => {
    const handle = mockDeliveryHandle();
    const transientError = Object.assign(new Error("rate limited"), { status: 429 });
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop: vi
        .fn<typeof runStreamingAgentLoop>()
        .mockRejectedValue(transientError),
    });

    let caught: unknown;
    try {
      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(transientError);
    expect((caught as Error).constructor.name).not.toBe("NonRetriableError");
  });

  it("records the reply's delivery rows with it and sends each owed one in its own step", async () => {
    const deliveries = fakeReplyDeliveries();
    const sendToSession = vi.fn().mockResolvedValue(ok(undefined));
    const deps = mockDeps({
      transportStore: mockTransportStore(deliveries.store),
      deliveryRouter: mockDeliveryRouter({
        resolveReplyTargets: vi.fn().mockResolvedValue([
          { sessionId: "session-1", voice: false, batch: true },
          { sessionId: "session-2", voice: false, batch: true },
        ]),
        sendToSession,
      }),
    });
    const step = mockStep();

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step,
      runId: testRunId,
    });

    expect(
      deliveries.rows.map(({ sessionId, part, status, ownerWorkflowId }) => ({
        sessionId,
        part,
        status,
        ownerWorkflowId,
      })),
    ).toEqual([
      { sessionId: "session-1", part: "text", status: "delivered", ownerWorkflowId: testRunId },
      { sessionId: "session-2", part: "text", status: "delivered", ownerWorkflowId: testRunId },
    ]);
    expect(sendToSession.mock.calls).toEqual([
      ["session-1", { kind: "text", content: "Hello from assistant" }, { messageId: "msg-1" }],
      ["session-2", { kind: "text", content: "Hello from assistant" }, { messageId: "msg-1" }],
    ]);
    const ids = step.run.mock.calls.map(([id]) => id);
    expect(ids.slice(ids.indexOf("persist-new-messages"))).toEqual([
      "persist-new-messages",
      "list-owed-deliveries",
      "deliver-reply-0",
      "deliver-reply-1",
      "send-response",
    ]);
  });

  it("sends nothing to a session the stream covered", async () => {
    const deliveries = fakeReplyDeliveries();
    const handle = mockDeliveryHandle({
      streamCoverage: vi
        .fn()
        .mockReturnValue([{ sessionId: "session-1", carried: true, mediaSent: [] }]),
    });
    const deps = mockDeps({
      transportStore: mockTransportStore(deliveries.store),
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deliveries.rows.map(({ status }) => status)).toEqual(["streamed"]);
    expect(deps.deliveryRouter.sendToSession).not.toHaveBeenCalled();
  });

  it("plans the same steps on a replay when the targets change between invocations", async () => {
    const resolveReplyTargets = vi
      .fn()
      .mockResolvedValue([{ sessionId: "session-1", voice: false, batch: true }]);
    const deps = mockDeps({ deliveryRouter: mockDeliveryRouter({ resolveReplyTargets }) });
    const fn = createHandleMessage(deps);
    const memo: Record<string, unknown> = {};
    const first = directStep(memo, null);
    const replay = directStep(memo, null);

    await invokeInngestFn(fn, { event: testEvent, step: first, runId: testRunId });
    resolveReplyTargets.mockResolvedValue([]);
    await invokeInngestFn(fn, { event: testEvent, step: replay, runId: testRunId });

    const stepIds = (step: typeof first) => step.run.mock.calls.map(([id]) => id);
    expect(stepIds(replay)).toEqual(stepIds(first));
    expect(stepIds(first)).toContain("deliver-reply-0");
    expect(deps.deliveryRouter.sendToSession).toHaveBeenCalledTimes(1);
  });

  it("settles a delivery whose step fails for good as failed, and still announces the reply", async () => {
    const deliveries = fakeReplyDeliveries();
    const publisher = mock<EventPublisher>();
    const deps = mockDeps({
      publisher,
      transportStore: mockTransportStore(deliveries.store),
      deliveryRouter: mockDeliveryRouter({
        sendToSession: vi.fn().mockRejectedValue(new Error("telegram down")),
      }),
    });
    // Every step body that throws is out of retries, as Inngest reports it.
    const memo: Record<string, unknown> = {};
    const step = directStep(memo, null);
    const run = step.run.getMockImplementation();
    step.run.mockImplementation(async (id: string, body: () => Promise<unknown>) =>
      expectDefined(run, "directStep run")(id, async () => {
        try {
          return await body();
        } catch (error) {
          throw new StepError(id, error);
        }
      }),
    );

    const result = await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step,
      runId: testRunId,
    });

    expect(result).toEqual({ status: "processed", conversationId: "conv-1" });
    expect(deliveries.rows).toEqual([
      expect.objectContaining({ status: "failed", reason: "out_of_attempts" }),
    ]);
    expect(publisher.send).toHaveBeenCalledWith(
      expect.objectContaining({ name: "response/ready" }),
    );
  });

  it("resolves inbound document_ref into a base64 DocumentBlock for the agent loop", async () => {
    const docBytes = Buffer.from("PDF body bytes");
    const deps = mockDeps({
      // History must contain at least one user message — handle-message
      // overrides the trailing user message with resolved blocks.
      agentStore: mockAgentStore({
        ...inbound([
          {
            id: "inbound-1",
            content: [
              { type: "text", text: "summarize" },
              {
                type: "document",
                path: "inbound/abc.pdf",
                mediaType: "application/pdf",
                name: "report.pdf",
              },
            ],
          },
        ]),
        listMessages: vi
          .fn()
          .mockResolvedValue([{ id: "msg-1", role: "user", content: "summarize this document" }]),
      }),
      attachments: mockAttachmentStore({
        upload: vi.fn().mockResolvedValue("inbound/x"),
        download: vi.fn().mockResolvedValue(docBytes),
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.attachments.download).toHaveBeenCalledWith("inbound/abc.pdf");

    // The last user message handed to the agent loop must contain the resolved
    // DocumentBlock with base64-encoded bytes and the original filename.
    const callArgs = expectDefined(
      vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
      "runStreamingAgentLoop call",
    )[0];
    const lastMsg = expectDefined(callArgs.transcript.messages.at(-1), "last message");
    expect(lastMsg.role).toBe("user");
    expect(lastMsg.content).toContainEqual({
      type: "document",
      source: "base64",
      data: docBytes.toString("base64"),
      mediaType: "application/pdf",
      name: "report.pdf",
    });
  });

  it("omits name on resolved DocumentBlock when inbound block had no name", async () => {
    const deps = mockDeps({
      agentStore: mockAgentStore({
        ...inbound([
          {
            id: "inbound-1",
            content: [
              {
                type: "document",
                path: "inbound/abc.pdf",
                mediaType: "application/pdf",
              },
            ],
          },
        ]),
        listMessages: vi
          .fn()
          .mockResolvedValue([{ id: "msg-1", role: "user", content: "see attached" }]),
      }),
      attachments: mockAttachmentStore({
        upload: vi.fn().mockResolvedValue("inbound/x"),
        download: vi.fn().mockResolvedValue(Buffer.from("x")),
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    const callArgs = expectDefined(
      vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
      "runStreamingAgentLoop call",
    )[0];
    const lastMsg = expectDefined(callArgs.transcript.messages.at(-1), "last message");
    if (!Array.isArray(lastMsg.content)) throw new Error("expected ContentBlock[]");
    const docBlock = lastMsg.content.find((b) => b.type === "document");
    expect(docBlock).not.toHaveProperty("name");
  });

  it("delivers generated documents with the reply when send_document tool ran", async () => {
    const docBytes = Buffer.from("# Hello");
    const deps = mockDeps({
      attachments: mockAttachmentStore({
        upload: vi.fn().mockResolvedValue("inbound/x"),
        download: vi.fn().mockResolvedValue(docBytes),
      }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          text: "here you go",
          newMessages: [
            {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "tu_1",
                  name: "send_document",
                  input: { filename: "report.md", content: "# Hello" },
                },
              ],
            },
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  toolUseId: "tu_1",
                  content: JSON.stringify({
                    path: "generated/abc.md",
                    mediaType: "text/markdown",
                    name: "report.md",
                  }),
                },
              ],
            },
            { role: "assistant", content: [{ type: "text", text: "here you go" }] },
          ],
        }),
      ),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.attachments.download).toHaveBeenCalledWith("generated/abc.md");
    expect(deps.deliveryRouter.sendToSession).toHaveBeenCalledWith(
      "session-1",
      {
        kind: "text",
        content: "here you go",
        documents: [{ data: docBytes, mediaType: "text/markdown", name: "report.md" }],
      },
      { messageId: "msg-1" },
    );
  });

  it("survives a partial document download failure (one ok, one rejected)", async () => {
    const okBytes = Buffer.from("ok");
    const download = vi
      .fn()
      // first download succeeds
      .mockResolvedValueOnce(okBytes)
      // second rejects
      .mockRejectedValueOnce(new Error("S3 boom"));

    const deps = mockDeps({
      attachments: mockAttachmentStore({
        upload: vi.fn().mockResolvedValue("inbound/x"),
        download,
      }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          text: "here",
          newMessages: [
            {
              role: "assistant",
              content: [
                { type: "tool_use", id: "tu_a", name: "send_document", input: {} },
                { type: "tool_use", id: "tu_b", name: "send_document", input: {} },
              ],
            },
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  toolUseId: "tu_a",
                  content: JSON.stringify({
                    path: "generated/a.md",
                    mediaType: "text/markdown",
                    name: "a.md",
                  }),
                },
                {
                  type: "tool_result",
                  toolUseId: "tu_b",
                  content: JSON.stringify({
                    path: "generated/b.md",
                    mediaType: "text/markdown",
                    name: "b.md",
                  }),
                },
              ],
            },
          ],
        }),
      ),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // Only the fulfilled document is delivered; the failed one is logged-and-skipped.
    expect(deps.deliveryRouter.sendToSession).toHaveBeenCalledWith(
      "session-1",
      {
        kind: "text",
        content: "here",
        documents: [{ data: okBytes, mediaType: "text/markdown", name: "a.md" }],
      },
      { messageId: "msg-1" },
    );
  });

  it("delivers the surviving image when a download rejects", async () => {
    const okBytes = Buffer.from("png");
    const download = vi.fn(async (path: string) => {
      if (path === "generated/b.png") throw new Error("S3 boom");
      return okBytes;
    });
    const imageResult = (toolUseId: string, path: string) => ({
      type: "tool_result" as const,
      toolUseId,
      content: JSON.stringify({ path, mediaType: "image/png" }),
    });
    const deps = mockDeps({
      attachments: mockAttachmentStore({
        upload: vi.fn().mockResolvedValue("inbound/x"),
        download,
      }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          text: "pictures",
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
                imageResult("tu_a", "generated/a.png"),
                imageResult("tu_b", "generated/b.png"),
              ],
            },
          ],
        }),
      ),
    });
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.deliveryRouter.sendToSession).toHaveBeenCalledWith(
      "session-1",
      {
        kind: "text",
        content: "pictures",
        images: [{ data: okBytes, mediaType: "image/png", path: "generated/a.png" }],
      },
      { messageId: "msg-1" },
    );
  });

  // Cooldown guard — `recover-conversation` writes `cooldown_state` after
  // `handle-message` exhausts retries (or fails non-retriably). While the
  // window is open, refuse to spend more LLM calls and deliver a terse
  // hand-built reply. Inbounds stay unbatched. See
  // design/agent-resilience.md → Auto-repair.
  it("delivers in-cooldown reply and skips when cooldown window is open", async () => {
    const futureLastErroredAt = new Date(Date.now() - 5_000).toISOString();
    const notifyConversation = vi.fn().mockResolvedValue(undefined);
    const deps = mockDeps({
      agentStore: mockAgentStore({
        ...coolingConversation({
          lastErroredAt: futureLastErroredAt,
          cooldownSeconds: 60,
          consecutiveFailures: 1,
        }),
      }),
      deliveryRouter: mockDeliveryRouter({ notifyConversation }),
    });
    const result = await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });
    expect(result).toEqual({ status: "skipped", reason: "cooldown" });
    expect(notifyConversation).toHaveBeenCalledWith(
      "conv-1",
      expect.stringContaining("I hit an error"),
    );
    expect(deps.runStreamingAgentLoop).not.toHaveBeenCalled();
    expect(deps.agentStore.insertMessage).not.toHaveBeenCalled();
  });

  // Half-open: cooldown_state is present but the window has elapsed. The
  // next inbound IS the probe — full handle-message runs and the entry
  // guard does NOT skip.
  it("runs the loop when cooldown window has elapsed (half-open)", async () => {
    const longAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const deps = mockDeps({
      agentStore: mockAgentStore({
        ...coolingConversation({
          lastErroredAt: longAgo,
          cooldownSeconds: 60,
          consecutiveFailures: 1,
        }),
      }),
    });
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });
    expect(deps.runStreamingAgentLoop).toHaveBeenCalled();
  });

  // Half-open success: when the loop completes after a cooldown window
  // elapsed, the same tx that writes the assistant reply clears
  // cooldown_state.
  it("clears cooldown_state on a successful turn that started cooling down", async () => {
    // Fake timers pin `elapsedCooldownSeconds` to an exact value
    // (600s = 10 minutes between `lastErroredAt` and `now`). Without
    // them the integration assertion can only do `expect.any(Number)`
    // — a Math.max regression or a wrong-anchor wiring slip wouldn't
    // surface here. With them the contract is concrete.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-19T12:00:00.000Z"));
    const longAgo = "2026-05-19T11:50:00.000Z";
    try {
      const clearCooldownEpoch = vi.fn().mockResolvedValue(true);
      const step = mockStep();
      const deps = mockDeps({
        agentStore: mockAgentStore({
          ...coolingConversation({
            lastErroredAt: longAgo,
            cooldownSeconds: 60,
            consecutiveFailures: 1,
          }),
          clearCooldownEpoch,
        }),
      });
      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step,
        runId: testRunId,
      });
      expect(clearCooldownEpoch).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ conversationId: "conv-1" }),
        longAgo,
      );
      // `conversation/cooldown/cleared` fires after persist commits.
      // Filter (not `.find`) so a double-fire regression surfaces as
      // `toHaveLength(2)`.
      const clearedCalls = vi.mocked(deps.publisher.send).mock.calls.filter((c) => {
        const payload = c[0];
        return (
          typeof payload === "object" &&
          payload !== null &&
          "name" in payload &&
          payload.name === "conversation/cooldown/cleared"
        );
      });
      expect(clearedCalls).toHaveLength(1);
      expect(step.run).toHaveBeenCalledWith("emit-cooldown-cleared", expect.any(Function));
      expect(clearedCalls[0]?.[0]).toMatchObject({
        name: "conversation/cooldown/cleared",
        // Bus-dedup id keyed on the specific cooldown being cleared —
        // protects against `sendEvent`'s at-least-once double-fire.
        id: `cooldown-cleared-conv-1-${longAgo}`,
        data: {
          conversationId: "conv-1",
          clearedBy: "success",
          elapsedCooldownSeconds: 600,
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // Closed state (no prior cooldown): the turn probed no epoch, so a
  // successful turn writes no clear.
  it("does not clear a cooldown on a successful turn from Closed state", async () => {
    const deps = mockDeps();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });
    expect(deps.agentStore.clearCooldownEpoch).not.toHaveBeenCalled();
  });

  // Cooldown with nothing pending must NOT fire a reply: "I hit an error"
  // without a triggering user message would be spurious. The admission
  // exits `none` before it reads the cooldown.
  it("does not deliver the cooldown reply when nothing is pending", async () => {
    const futureLastErroredAt = new Date(Date.now() - 5_000).toISOString();
    const notifyConversation = vi.fn().mockResolvedValue(undefined);
    const deps = mockDeps({
      agentStore: mockAgentStore({
        ...inbound([]),
        ...coolingConversation({
          lastErroredAt: futureLastErroredAt,
          cooldownSeconds: 60,
          consecutiveFailures: 1,
        }),
      }),
      deliveryRouter: mockDeliveryRouter({ notifyConversation }),
    });
    const result = await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: { data: { conversationId: "conv-1", triggerInboundId: null } },
      step: mockStep(),
      runId: testRunId,
    });
    expect(result).toEqual({ status: "skipped", reason: "none" });
    expect(notifyConversation).not.toHaveBeenCalled();
  });

  // Best-effort delivery — a transient blip in `notifyConversation`
  // (DB outage on session lookup, transport unreachable) must NOT
  // propagate. Otherwise Inngest retries × 2, `onFailure` fires,
  // emits `conversation/errored`, and `recover-conversation` doubles
  // the cooldown for what was really just a delivery hiccup —
  // spuriously inflating `consecutiveFailures`. Mirrors the
  // try/catch in `onFailure`'s `notify-user`.
  it("swallows notifyConversation failures inside the in-cooldown-reply step", async () => {
    const futureLastErroredAt = new Date(Date.now() - 5_000).toISOString();
    const notifyConversation = vi.fn().mockRejectedValue(new Error("transport unreachable"));
    const deps = mockDeps({
      agentStore: mockAgentStore({
        ...coolingConversation({
          lastErroredAt: futureLastErroredAt,
          cooldownSeconds: 60,
          consecutiveFailures: 1,
        }),
      }),
      deliveryRouter: mockDeliveryRouter({ notifyConversation }),
    });
    const result = await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });
    // Notify failed but the step returned cleanly — function didn't
    // throw, no retries triggered, no `conversation/errored` emitted.
    expect(result).toEqual({ status: "skipped", reason: "cooldown" });
    expect(notifyConversation).toHaveBeenCalled();
    expect(deps.runStreamingAgentLoop).not.toHaveBeenCalled();
  });

  it("answers a pending row whose id is below the last reply's cursor", async () => {
    // A late-committing inbound: the reply that went out before it committed
    // carries a higher cursor, and the row is still pending.
    const deps = mockDeps({
      agentStore: mockAgentStore({
        getLastAssistantMessage: vi
          .fn()
          .mockResolvedValue({ id: "msg-2", lastInboundMessageId: "inbound-5" }),
      }),
    });

    const result = await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: { data: { conversationId: "conv-1", triggerInboundId: "inbound-1" } },
      step: mockStep(),
      runId: testRunId,
    });

    expect(result).toEqual({ status: "processed", conversationId: "conv-1" });
  });

  it("admits on a window wake that names no trigger", async () => {
    const deps = mockDeps();

    const result = await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: { data: { conversationId: "conv-1", triggerInboundId: null } },
      step: mockStep(),
      runId: testRunId,
    });

    expect(result).toEqual({ status: "processed", conversationId: "conv-1" });
  });

  describe("announcing the reply", () => {
    const publishing = (publisher: EventPublisher) => mockDeps({ publisher });

    beforeEach(() => {
      vi.stubEnv("RETRY_DISABLED", "false");
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    /** Run the turn to its end, letting the publish retries' backoff pass. */
    async function settle(deps: HandleMessageDeps, step: ReturnType<typeof mockStep>) {
      const run = invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step,
        runId: testRunId,
      });
      const outcome = run.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await vi.runAllTimersAsync();
      return outcome;
    }

    it("completes the turn, counted as refused, when the publisher refuses the event", async () => {
      const announceFailures = vi.spyOn(replyAnnounceFailures, "add");
      const dispatcher = mock<Dispatcher>();
      dispatcher.concerns.mockImplementation((name) => name === "response/ready");
      dispatcher.check.mockResolvedValue(
        err({ kind: "invalid_event", event: "response/ready", issues: "bad" }),
      );
      const inngestLeg = mock<EventPublisher>();
      const deps = publishing(createDualPublisher({ inngest: inngestLeg, dispatcher }));

      const outcome = await settle(deps, mockStep());

      const counted = [...announceFailures.mock.calls];
      announceFailures.mockRestore();
      expect(outcome).toEqual({
        ok: true,
        value: { status: "processed", conversationId: "conv-1" },
      });
      expect(counted).toEqual([[1, { reason: "refused" }]]);
      expect(dispatcher.check).toHaveBeenCalledTimes(1);
      // The refused reply event never reaches Inngest.
      expect(inngestLeg.send).not.toHaveBeenCalled();
    });

    it("announces the reply when a transient failure clears within the budget", async () => {
      const publisher = mock<EventPublisher>();
      publisher.send.mockRejectedValueOnce(new Error("temporal unreachable"));
      publisher.send.mockResolvedValue(undefined);
      const step = mockStep();

      const outcome = await settle(publishing(publisher), step);

      expect(outcome).toEqual({
        ok: true,
        value: { status: "processed", conversationId: "conv-1" },
      });
      // Two announce attempts.
      expect(publisher.send).toHaveBeenCalledTimes(2);
    });

    it("completes the turn unannounced once the budget is spent", async () => {
      const announceFailures = vi.spyOn(replyAnnounceFailures, "add");
      const publisher = mock<EventPublisher>();
      const unreachable = new Error("temporal unreachable");
      // Every one of the announce's four attempts fails.
      publisher.send.mockRejectedValue(unreachable);
      const step = mockStep();

      const outcome = await settle(publishing(publisher), step);

      expect(outcome).toEqual({
        ok: true,
        value: { status: "processed", conversationId: "conv-1" },
      });
      expect(publisher.send).toHaveBeenCalledTimes(4);
      const counted = [...announceFailures.mock.calls];
      announceFailures.mockRestore();
      expect(counted).toEqual([[1, { reason: "unreachable" }]]);
    });
  });

  it("skips countTokens when fast path detects under budget", async () => {
    const countTokens = vi.fn().mockResolvedValue(0);
    const deps = mockDeps({
      resolveProvider: mockResolver(mockProvider({ countTokens })),
      agentStore: mockAgentStore({
        getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 1000, outputTokens: 100 }),
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // countTokens should NOT be called — fast path skips it
    expect(countTokens).not.toHaveBeenCalled();
  });

  it("forces counting when prior output is the -1 pre-migration sentinel", async () => {
    // Pre-migration rows carry outputTokens = -1. The fast path must NOT skip.
    const countTokens = vi.fn().mockResolvedValue(50_000);
    const deps = mockDeps({
      resolveProvider: mockResolver(mockProvider({ countTokens })),
      agentStore: mockAgentStore({
        getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 1000, outputTokens: -1 }),
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(countTokens).toHaveBeenCalled();
  });

  it("persists inputTokens and outputTokens on assistant message", async () => {
    const deps = mockDeps();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // Both counts from the loop's usage must reach insertMessages so the
    // next turn's fast path can include them in the starting-input estimate.
    expect(deps.agentStore.insertMessages).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        lastMessageInputTokens: 10,
        lastMessageOutputTokens: 5,
      }),
    );
  });

  it("gives the agent loop a cache intent keyed on the conversation", async () => {
    const deps = mockDeps();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    const loopParams = expectDefined(
      vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
      "loop call",
    )[0];
    expect(loopParams.cache).toEqual({ key: "conv-1", retention: "long" });
  });

  it("persists the loop's total input when most of it was read from the cache", async () => {
    // Pins this boundary only: the loop's `inputTokens`, which already counts
    // cache reads and writes, is persisted as-is rather than reduced to the
    // uncached remainder, so the next turn's fast path doesn't see a cached
    // turn as a small one. It is the sum over the turn's iterations, not the
    // conversation's size. That adapters report the total is pinned in their
    // own tests (anthropic.test.ts → usage totals).
    const deps = mockDeps({
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          text: "Hello from assistant",
          newMessages: [
            { role: "assistant", content: [{ type: "text", text: "Hello from assistant" }] },
          ],
          usage: {
            inputTokens: 600_000,
            outputTokens: 400,
            cacheReadTokens: 598_000,
            cacheCreationTokens: 1_900,
          },
        }),
      ),
    });
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.agentStore.insertMessages).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        lastMessageInputTokens: 600_000,
        lastMessageOutputTokens: 400,
      }),
    );
  });

  it("runs compaction when countTokens reports over threshold", async () => {
    // Past the summarization trigger (80% of the 450_000 compaction budget =
    // 360_000); the one-message history leaves nothing to summarize.
    const countTokens = vi.fn().mockResolvedValueOnce(600_000);
    const deps = mockDeps({
      resolveProvider: mockResolver(mockProvider({ countTokens })),
      agentStore: mockAgentStore({
        // No prior tokens → fast path won't skip
        getLastTokens: vi.fn().mockResolvedValue(null),
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // countTokens should have been called (compaction ran)
    expect(countTokens).toHaveBeenCalled();
    // Agent loop should still have been called
    expect(deps.runStreamingAgentLoop).toHaveBeenCalled();
  });

  it("sends the turn's Strategy 1 intent on every count and to the loop, and the summarization fork the turn's prefix with its own", async () => {
    // Over 80% of budget after clearing → summarization, then under.
    const countTokens = vi.fn().mockResolvedValueOnce(800_000).mockResolvedValueOnce(50_000);
    const chat = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "Summary of conversation" }],
      stopReason: "end_turn",
      model: "mock",
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    const tools = new ToolRegistry();
    tools.register(readFile);
    const profile = expectDefined(
      await mockAgentStore().getProfile(FAKE_TX, "profile-1"),
      "default profile",
    );
    const deps = mockDeps({
      tools,
      resolveProvider: mockResolver(mockProvider({ countTokens, chat })),
      agentStore: mockAgentStore({
        getProfile: vi.fn().mockResolvedValue({ ...profile, toolSet: ["*"] }),
        getLastTokens: vi.fn().mockResolvedValue(null),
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

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    const clearing = compactionPolicy(926_000).clearToolResults;
    const loopParams = expectDefined(
      vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
      "loop call",
    )[0];
    expect(loopParams.clearToolResults).toEqual(clearing);
    expect(countTokens).toHaveBeenCalledTimes(2);
    for (const [params] of countTokens.mock.calls) {
      expect(params.clearToolResults).toEqual(clearing);
    }
    // The system prompt and frozen tools the view was counted with, tool
    // calls disabled, and the summarization model's intent: past the fork's
    // budget, with its 16,000-token output cap, rather than 60% of the
    // turn's compaction budget.
    const toolDefs = loopParams.tools.definitions();
    expect(toolDefs.map((t) => t.name)).toContain("read_file");
    expect(expectDefined(chat.mock.calls[0], "summarization call")[0]).toMatchObject({
      system: "system prompt",
      tools: toolDefs,
      toolChoice: "none",
      clearToolResults: { triggerTokens: 974_000, keep: 5, clearAtLeastTokens: 97_400 },
    });
  });

  it("summarizes a view past 80% of the view cap on the fast path, without counting it", async () => {
    // The last turn's usage, after clearing, is small; the history's raw bytes are not.
    const countTokens = vi.fn().mockResolvedValue(50_000);
    const chat = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "Summary of conversation" }],
      stopReason: "end_turn",
      model: "mock",
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    // On a 20 MB route: past 80% of the view cap, within 80% of the request
    // cap it leaves the wire room under.
    const huge = "x".repeat(Math.floor(MAX_REQUEST_BYTES * 0.8) - 20_000);
    expect(huge.length).toBeGreaterThan(MAX_VIEW_BYTES * 0.8);
    const deps = mockDeps({
      resolveProvider: mockResolver(
        mockProvider({ countTokens, chat, attachmentLimits: openAICompatibleAttachmentLimits }),
      ),
      agentStore: mockAgentStore({
        getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 1000, outputTokens: 100 }),
        listMessages: vi.fn().mockResolvedValue([
          { id: "m1", role: "user", content: huge },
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

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(chat).toHaveBeenCalledOnce();
    // Counted once, after the summary replaced the oversized message.
    expect(countTokens).toHaveBeenCalledOnce();
    expect(JSON.stringify(countTokens.mock.calls[0]?.[0].messages)).not.toContain(huge);
  });

  it("pushes status event through delivery when summarization runs", async () => {
    // Over 80% of the compaction budget (450_000 * 0.8 = 360_000) → triggers summarization
    const countTokens = vi
      .fn()
      .mockResolvedValueOnce(800_000) // after clearing: over 80%
      .mockResolvedValueOnce(50_000); // after summarization: under
    const handle = mockDeliveryHandle();
    const deps = mockDeps({
      resolveProvider: mockResolver(
        mockProvider({
          countTokens,
          // Summarization uses provider.chat — return a text response
          chat: vi.fn().mockResolvedValue({
            content: [{ type: "text", text: "Summary of conversation" }],
            stopReason: "end_turn",
            model: "mock",
            usage: { inputTokens: 10, outputTokens: 5 },
          }),
        }),
      ),
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      agentStore: mockAgentStore({
        getLastTokens: vi.fn().mockResolvedValue(null),
        // Need history with enough messages to trigger summarization (> keepTurns=6)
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

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // Should have pushed a status event for summarization
    const statusCalls = vi
      .mocked(handle.push)
      .mock.calls.filter(([event]) => event.type === "status");
    expect(statusCalls).toHaveLength(1);
    const firstStatus = statusCalls[0]?.[0];
    if (firstStatus?.type !== "status") throw new Error("expected first status event");
    expect(firstStatus.message).toBe("Summarizing conversation...");
  });

  it("calls mcpRegistry.resolveTools with the profile's toolSet globs", async () => {
    const resolveTools = vi.fn().mockResolvedValue([]);
    const deps = mockDeps({
      agentStore: mockAgentStore({
        getProfile: vi.fn().mockResolvedValue({
          id: "profile-1",
          userId: null,
          name: "assistant",
          basePrompt: "test",
          model: "claude-sonnet-4-6",
          summarizationModel: null,
          extractionModel: null,
          autoRecall: "heuristic",
          toolSet: ["mcp__github__*", "memory_*"],
          memoryScope: null,
        }),
      }),
      mcpRegistry: {
        start: vi.fn(),
        stop: vi.fn(),
        resolveTools,
        toolBudget: () => 25,
        addServer: vi.fn(),
        removeServer: vi.fn(),
        listServers: vi.fn(),
        approveServer: vi.fn(),
        approveTool: vi.fn(),
        rejectTool: vi.fn(),
      },
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(resolveTools).toHaveBeenCalledWith({
      toolGlobs: ["mcp__github__*", "memory_*"],
    });
  });

  it("merges MCP tools into the per-turn registry alongside built-ins", async () => {
    const mcpToolSpec = {
      name: "mcp__github__create_pr",
      description: "Open a PR",
      inputSchema: { type: "object" as const, properties: {} },
      durable: true,
      retry: "once" as const,
      handler: vi.fn().mockResolvedValue(ok("ok")),
    };
    // Real ToolRegistry — mockToolRegistry doesn't populate snapshot()
    // because register/snapshot are vi.fn stubs.
    const builtIns = new ToolRegistry();
    builtIns.register({
      retry: "safe",
      name: "memory_recall",
      description: "recall",
      inputSchema: { type: "object", properties: {} },
      handler: async () => ok("ok"),
    });
    const deps = mockDeps({
      tools: builtIns,
      agentStore: mockAgentStore({
        getProfile: vi.fn().mockResolvedValue({
          id: "profile-1",
          userId: null,
          name: "assistant",
          basePrompt: "test",
          model: "claude-sonnet-4-6",
          summarizationModel: null,
          extractionModel: null,
          autoRecall: "heuristic",
          toolSet: ["*"],
          memoryScope: null,
        }),
      }),
      mcpRegistry: {
        start: vi.fn(),
        stop: vi.fn(),
        resolveTools: vi.fn().mockResolvedValue([mcpToolSpec]),
        toolBudget: () => 25,
        addServer: vi.fn(),
        removeServer: vi.fn(),
        listServers: vi.fn(),
        approveServer: vi.fn(),
        approveTool: vi.fn(),
        rejectTool: vi.fn(),
      },
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // The merged ToolRegistry passed into runStreamingAgentLoop must contain both.
    const passedTools = expectDefined(
      vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
      "runStreamingAgentLoop call",
    )[0].tools;
    expect(passedTools.get("memory_recall")).toBeDefined();
    expect(passedTools.get("mcp__github__create_pr")).toBeDefined();
  });

  it("returns no tools for an empty profile.toolSet (chat-only profile)", async () => {
    const builtIns = new ToolRegistry();
    builtIns.register({
      retry: "safe",
      name: "memory_recall",
      description: "recall",
      inputSchema: { type: "object", properties: {} },
      handler: async () => ok("ok"),
    });
    const deps = mockDeps({
      tools: builtIns,
      agentStore: mockAgentStore({
        getProfile: vi.fn().mockResolvedValue({
          id: "profile-1",
          userId: null,
          name: "assistant",
          basePrompt: "test",
          model: "claude-sonnet-4-6",
          summarizationModel: null,
          extractionModel: null,
          autoRecall: "heuristic",
          toolSet: [],
          memoryScope: null,
        }),
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    const passedTools = expectDefined(
      vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
      "runStreamingAgentLoop call",
    )[0].tools;
    expect(passedTools.snapshot()).toHaveLength(0);
  });

  describe("per-turn tool catalog flows into promptSource.assemble", () => {
    // Regression guards for the prompt-introspection bug: the `# Tools`
    // section in the system prompt was built from the static bootstrap
    // catalog while `composeTurnTools` advertised a wider per-turn set
    // (built-ins + image + skills + MCP) to the LLM API. The model could
    // call those tools but couldn't see them in its own self-description.
    // These tests pin that every per-turn source surfaces in the
    // `toolDefinitions` arg, and that the prompt catalog stays in sync
    // with the registry handed to `runStreamingAgentLoop`.

    function toolNames(defs: ReadonlyArray<{ name: string }>): string[] {
      return defs.map((d) => d.name);
    }

    function profileWithAllTools() {
      return {
        id: "profile-1",
        userId: null,
        name: "assistant",
        basePrompt: "test",
        model: "claude-sonnet-4-6",
        summarizationModel: null,
        extractionModel: null,
        autoRecall: "heuristic" as const,
        toolSet: ["*"],
        memoryScope: null,
      };
    }

    function firstAssembleArg(deps: HandleMessageDeps) {
      const [call] = expectDefined(
        vi.mocked(deps.promptSource.assemble).mock.calls[0],
        "promptSource.assemble call",
      );
      return call;
    }

    it("surfaces image tools in the toolDefinitions arg", async () => {
      const imageToolsLoader = mock<ImageToolsLoader>();
      imageToolsLoader.getTools.mockResolvedValue([
        {
          retry: "safe",
          name: "generate_image",
          description: "generate",
          inputSchema: { type: "object", properties: {} },
          handler: async () => ok("ok"),
        },
      ]);
      const deps = mockDeps({
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue(profileWithAllTools()),
        }),
        imageToolsLoader,
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(toolNames(firstAssembleArg(deps).toolDefinitions ?? [])).toContain("generate_image");
    });

    it("surfaces skill tools in the toolDefinitions arg", async () => {
      const skillRunner = mock<SkillRunner>();
      skillRunner.listToolDefs.mockResolvedValue([
        {
          name: "echo",
          description: "echo a number",
          inputs: { type: "object", properties: {} },
          tier: "wasm",
          riskTier: "notify",
          gitSha: "abc1234",
        },
      ]);
      const deps = mockDeps({
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue(profileWithAllTools()),
        }),
        skillRunner,
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(toolNames(firstAssembleArg(deps).toolDefinitions ?? [])).toContain("echo");
    });

    it("runs a skill tool as the conversation's user, through the turn's scoped service", async () => {
      const skillRunner = mock<SkillRunner>();
      skillRunner.listToolDefs.mockResolvedValue([
        {
          name: "echo",
          description: "echo a number",
          inputs: { type: "object", properties: {} },
          tier: "wasm",
          riskTier: "notify",
          gitSha: "abc1234",
        },
      ]);
      skillRunner.invoke.mockResolvedValue(ok({ runId: "run-1", status: "success", output: {} }));
      const deps = mockDeps({
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue(profileWithAllTools()),
          getConversation: vi.fn().mockResolvedValue({
            id: "conv-1",
            userId: "user-2",
            profileId: "profile-1",
            isPrivate: true,
            cooldownState: null,
            voiceMode: null,
          }),
        }),
        skillRunner,
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });
      const loop = expectDefined(
        vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
        "runStreamingAgentLoop call",
      )[0];
      await expectDefined(loop.tools.get("echo"), "echo tool").handler({}, loop.service);

      expect(skillRunner.invoke).toHaveBeenCalledWith(
        expect.objectContaining({
          runAs: { userId: "user-2", profileId: "profile-1", service: loop.service },
        }),
      );
    });

    it("registers a skill with the conversation's user and profile as its origin", async () => {
      const skillRunner = mock<SkillRunner>();
      skillRunner.listToolDefs.mockResolvedValue([]);
      skillRunner.register.mockResolvedValue(liveRegisterResult());
      const deps = mockDeps({
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue(profileWithAllTools()),
          getConversation: vi.fn().mockResolvedValue({
            id: "conv-1",
            userId: "user-2",
            profileId: "profile-9",
            isPrivate: true,
            cooldownState: null,
            voiceMode: null,
          }),
        }),
        skillRunner,
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });
      const loop = expectDefined(
        vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
        "runStreamingAgentLoop call",
      )[0];
      await expectDefined(loop.service.skills, "skills service").register({ branch: "skill/echo" });

      expect(skillRunner.register).toHaveBeenCalledWith({
        branch: "skill/echo",
        origin: { kind: "conversation", userId: "user-2", profileId: "profile-9" },
      });
    });

    it("surfaces MCP tools in the toolDefinitions arg", async () => {
      const mcpRegistry = mock<McpRegistry>();
      mcpRegistry.resolveTools.mockResolvedValue([
        {
          retry: "safe",
          name: "mcp__github__create_pr",
          description: "open a PR",
          inputSchema: { type: "object", properties: {} },
          durable: true,
          handler: async () => ok("ok"),
        },
      ]);
      const deps = mockDeps({
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue(profileWithAllTools()),
        }),
        mcpRegistry,
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(toolNames(firstAssembleArg(deps).toolDefinitions ?? [])).toContain(
        "mcp__github__create_pr",
      );
    });

    it("passes an empty toolDefinitions array when profile.toolSet is empty", async () => {
      const builtIns = new ToolRegistry();
      builtIns.register({
        retry: "safe",
        name: "memory_recall",
        description: "recall",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ok("ok"),
      });
      const deps = mockDeps({
        tools: builtIns,
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue({ ...profileWithAllTools(), toolSet: [] }),
        }),
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(firstAssembleArg(deps).toolDefinitions).toEqual([]);
    });

    it("toolDefinitions in assemble matches the tool names in runStreamingAgentLoop.tools", async () => {
      // Single source of truth: the catalog the model sees in its prompt
      // must be the same set we advertise to the LLM API. A future
      // refactor that splits these two call sites should fail here.
      const builtIns = new ToolRegistry();
      builtIns.register({
        retry: "safe",
        name: "memory_recall",
        description: "recall",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ok("ok"),
      });
      const mcpRegistry = mock<McpRegistry>();
      mcpRegistry.resolveTools.mockResolvedValue([
        {
          retry: "safe",
          name: "mcp__github__create_pr",
          description: "open a PR",
          inputSchema: { type: "object", properties: {} },
          durable: true,
          handler: async () => ok("ok"),
        },
      ]);
      const deps = mockDeps({
        tools: builtIns,
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue(profileWithAllTools()),
        }),
        mcpRegistry,
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      const [loopCall] = expectDefined(
        vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
        "runStreamingAgentLoop call",
      );
      const promptNames = toolNames(firstAssembleArg(deps).toolDefinitions ?? []).sort();
      const apiNames = toolNames(loopCall.tools.definitions()).sort();
      expect(promptNames).toEqual(apiNames);
      expect(promptNames).toEqual(["mcp__github__create_pr", "memory_recall"]);
    });

    it("offers a third-party profile no core memory and no core-memory tools", async () => {
      const builtIns = new ToolRegistry();
      for (const spec of [...coreMemoryTools, ...memoryTools]) builtIns.register(spec);
      const thirdParty = {
        ...profileWithAllTools(),
        memoryScope: { compartments: ["work"], trust: ["any"] },
      };
      const deps = mockDeps({
        tools: builtIns,
        agentStore: mockAgentStore({ getProfile: vi.fn().mockResolvedValue(thirdParty) }),
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      const [loopCall] = expectDefined(
        vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
        "runStreamingAgentLoop call",
      );
      const offered = toolNames(loopCall.tools.definitions());
      expect(offered).not.toContain("core_memory_update");
      expect(offered).not.toContain("core_memory_read");
      // Non-vacuity: the profile's other memory tools stay.
      expect(offered).toContain("memory_recall");
      expect(firstAssembleArg(deps).coreMemory).toEqual({ scope: { kind: "none" }, blocks: [] });
      expect(deps.agentStore.getCoreMemoryBlocks).not.toHaveBeenCalled();
    });

    it("answers a call to a frozen tool that didn't load this invocation with an is_error result", async () => {
      // An earlier invocation froze `echo`; this one's live catalog has no
      // such skill. The model is still offered it, and its call gets the
      // same kind of result as any other failed tool.
      const requests: ChatParams[] = [];
      const chatStream = vi.fn((params: ChatParams): AsyncIterable<ChatStreamFrame> => {
        requests.push(structuredClone(params));
        const usage = { inputTokens: 10, outputTokens: 5 };
        return requests.length === 1
          ? scriptedStream(
              [{ type: "tool_start", id: "t1", name: "echo", input: { n: 1 } }],
              doneFrame("tool_use", usage),
            )
          : scriptedStream([{ type: "text_delta", text: "done" }], doneFrame("end_turn", usage));
      });
      const echo = {
        name: "echo",
        description: "echo a number",
        inputSchema: { type: "object", properties: { n: { type: "number" } } },
        durable: true,
      };
      const deps = mockDeps({
        resolveProvider: mockResolver(mockProvider({ chatStream })),
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue(profileWithAllTools()),
        }),
        runStreamingAgentLoop,
      });

      await invokeInngestFn(createHandleMessage(deps), {
        event: testEvent,
        step: directStep(
          {
            "freeze-turn-inputs": {
              voiceMode: false,
              tools: JSON.stringify([echo]),
            },
          },
          null,
        ),
        runId: testRunId,
      });

      expect(firstAssembleArg(deps).toolDefinitions).toEqual([
        { name: "echo", description: "echo a number", parameters: echo.inputSchema },
      ]);
      expect(requests).toHaveLength(2);
      expect(requests[0]?.tools).toEqual(firstAssembleArg(deps).toolDefinitions);
      expect(requests[1]?.tools).toEqual(requests[0]?.tools);
      expect(requests[1]?.messages.at(-1)?.content).toEqual([
        {
          type: "tool_result",
          toolUseId: "t1",
          content: "Error: the echo tool could not be loaded, so it did not run",
          isError: true,
        },
      ]);
    });
  });

  describe("per-turn provider dispatch", () => {
    it("resolves the provider for the snapshot's model and threads it into the loop", async () => {
      const turnProvider = mockProvider();
      const resolveProvider = vi.fn().mockResolvedValue({
        provider: turnProvider,
        limits: { contextWindow: null, maxOutputTokens: null },
      });
      const deps = mockDeps({
        resolveProvider,
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "assistant",
            basePrompt: "test",
            model: "x-ai/grok-4.20",
            summarizationModel: null,
            extractionModel: null,
            autoRecall: "heuristic",
            voiceMode: "auto",
            toolSet: [],
            memoryScope: null,
          }),
        }),
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      // The resolver is called with the snapshot's model — not the default
      // profile's model, not "claude-sonnet-4-6". This is the regression
      // guard for the original bug: bootstrap-time resolution would have
      // pinned the provider to whatever was configured for the default
      // profile.
      expect(resolveProvider).toHaveBeenCalledWith("x-ai/grok-4.20");
      const loopArgs = expectDefined(
        vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
        "runStreamingAgentLoop call",
      )[0];
      expect(loopArgs.provider).toBe(turnProvider);
      expect(loopArgs.model).toBe("x-ai/grok-4.20");
    });

    it("reuses the turn provider for summarization when summarization_model matches", async () => {
      // Threshold: 80% of the 450_000 compaction budget = 360_000;
      // 800_000 triggers summarization.
      const countTokens = vi
        .fn()
        .mockResolvedValueOnce(800_000)
        .mockResolvedValueOnce(800_000)
        .mockResolvedValueOnce(50_000);
      const chat = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "summary" }],
        stopReason: "end_turn",
        model: "mock",
        usage: { inputTokens: 10, outputTokens: 5 },
      });
      const provider = mockProvider({ countTokens, chat });
      const resolveProvider = vi.fn().mockResolvedValue({
        provider,
        limits: { contextWindow: null, maxOutputTokens: null },
      });
      const deps = mockDeps({
        resolveProvider,
        agentStore: mockAgentStore({
          getLastTokens: vi.fn().mockResolvedValue(null),
          // Need ≥ keepTurns history to actually trigger summarization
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

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      // No `summarizationModel` override → handle-message uses the turn
      // provider directly. The resolver is called once.
      expect(resolveProvider).toHaveBeenCalledTimes(1);
      // And summarization landed on the same provider's `chat` mock.
      expect(chat).toHaveBeenCalled();
    });

    it("resolves a separate provider for summarization when summarization_model differs", async () => {
      const countTokens = vi
        .fn()
        .mockResolvedValueOnce(800_000)
        .mockResolvedValueOnce(800_000)
        .mockResolvedValueOnce(50_000);
      const turnProvider = mockProvider({ countTokens });
      const summaryChat = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "summary" }],
        stopReason: "end_turn",
        model: "haiku",
        usage: { inputTokens: 10, outputTokens: 5 },
      });
      const summaryProvider = mockProvider({ chat: summaryChat });

      const resolveProvider = vi.fn().mockImplementation(async (model: string) => {
        const limits = { contextWindow: null, maxOutputTokens: null };
        if (model === "claude-sonnet-4-6") return { provider: turnProvider, limits };
        if (model === "claude-haiku-4-5-20251001") return { provider: summaryProvider, limits };
        throw new Error(`unexpected model ${model}`);
      });

      const deps = mockDeps({
        resolveProvider,
        agentStore: mockAgentStore({
          // Profile carries the summarization-model override now (per-profile
          // evolution model). Bootstrap-time `summarizationModel` dep is gone.
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "assistant",
            basePrompt: "test",
            model: "claude-sonnet-4-6",
            summarizationModel: "claude-haiku-4-5-20251001",
            extractionModel: null,
            autoRecall: "heuristic" as const,
            voiceMode: "auto" as const,
            toolSet: [],
            memoryScope: null,
          }),
          getLastTokens: vi.fn().mockResolvedValue(null),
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

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      // Both models were resolved.
      expect(resolveProvider).toHaveBeenCalledTimes(2);
      expect(resolveProvider).toHaveBeenCalledWith("claude-sonnet-4-6");
      expect(resolveProvider).toHaveBeenCalledWith("claude-haiku-4-5-20251001");

      // Summarization went to the SEPARATE provider — this is the
      // cross-provider summarization scenario the design promises.
      expect(summaryChat).toHaveBeenCalledWith(
        expect.objectContaining({ model: "claude-haiku-4-5-20251001" }),
      );
      // And the turn provider's chat was NOT used for summarization.
      expect(turnProvider.chat).not.toHaveBeenCalled();
    });

    it("caps the summarization request and clears its tool results at the summarization model's own limits", async () => {
      // The cap has to come from this model's resolved limits, not the
      // turn model's: asking above a model's ceiling is a 400, and
      // compaction swallows that and falls through to truncation, so the
      // failure is a silent loss of summarization on every turn.
      const countTokens = vi
        .fn()
        .mockResolvedValueOnce(800_000)
        .mockResolvedValueOnce(800_000)
        .mockResolvedValueOnce(50_000);
      const turnProvider = mockProvider({ countTokens });
      const summaryChat = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "summary" }],
        stopReason: "end_turn",
        model: "small-model",
        usage: { inputTokens: 10, outputTokens: 5 },
      });
      const summaryProvider = mockProvider({ chat: summaryChat });

      const resolveProvider = vi.fn().mockImplementation(async (model: string) => {
        if (model === "claude-sonnet-4-6") {
          return { provider: turnProvider, limits: { contextWindow: null, maxOutputTokens: null } };
        }
        if (model === "small-model") {
          // Row override well under the request's own preferred ceiling.
          return {
            provider: summaryProvider,
            limits: { contextWindow: 100_000, maxOutputTokens: 4096 },
          };
        }
        throw new Error(`unexpected model ${model}`);
      });

      const deps = mockDeps({
        resolveProvider,
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "assistant",
            basePrompt: "test",
            model: "claude-sonnet-4-6",
            summarizationModel: "small-model",
            extractionModel: null,
            autoRecall: "heuristic" as const,
            voiceMode: "auto" as const,
            toolSet: [],
            memoryScope: null,
          }),
          getLastTokens: vi.fn().mockResolvedValue(null),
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

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      // 100,000 − 4,096 − the 10,000 safety buffer: the small model's
      // budget, where the turn's would trigger at 270,000, 60% of its
      // 450,000 compaction budget.
      expect(summaryChat).toHaveBeenCalledWith(
        expect.objectContaining({
          maxTokens: 4096,
          clearToolResults: { triggerTokens: 85_904, keep: 5, clearAtLeastTokens: 8_590 },
        }),
      );
    });

    it("does not resolve summarization_model when summarization is skipped", async () => {
      // Regression guard for an earlier draft of this PR which resolved
      // the summarization provider eagerly at turn start. That meant a
      // misconfigured `summarization_model` (missing routing row, missing
      // secret) failed every turn — even tiny messages whose token count
      // never approaches the summarization threshold. The fix is lazy
      // resolution inside the `summarize` callback; this test pins it.

      // Token count well under the 80%-of-budget summarization threshold —
      // compaction's strategy never enters the SUMMARIZE branch.
      const countTokens = vi.fn().mockResolvedValue(1_000);
      const turnProvider = mockProvider({ countTokens });

      const resolveProvider = vi.fn().mockImplementation(async (model: string) => {
        if (model === "claude-sonnet-4-6") {
          return { provider: turnProvider, limits: { contextWindow: null, maxOutputTokens: null } };
        }
        // A misconfigured summarization model would throw here. The whole
        // point of the test is that we never get this far.
        throw new Error(`summarization model "${model}" not configured`);
      });

      // Profile carries summarizationModel — the snapshot picks it up from
      // here, not from a deps field.
      const deps = mockDeps({
        resolveProvider,
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "assistant",
            basePrompt: "test",
            model: "claude-sonnet-4-6",
            summarizationModel: "claude-haiku-4-5-20251001",
            extractionModel: null,
            autoRecall: "heuristic",
            voiceMode: "auto",
            toolSet: [],
            memoryScope: null,
          }),
          // Force the slow path so countTokens actually runs (the fast
          // path skip would also happen to mask this bug).
          getLastTokens: vi.fn().mockResolvedValue(null),
        }),
      });

      // Turn must complete without ever resolving the summarization model.
      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(resolveProvider).toHaveBeenCalledTimes(1);
      expect(resolveProvider).toHaveBeenCalledWith("claude-sonnet-4-6");
      expect(resolveProvider).not.toHaveBeenCalledWith("claude-haiku-4-5-20251001");
    });

    it("propagates transient resolver errors so Inngest retries", async () => {
      const resolveProvider = vi.fn().mockRejectedValue(new Error("ECONNRESET (db)"));
      const deps = mockDeps({
        resolveProvider,
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "assistant",
            basePrompt: "test",
            model: "x-ai/grok-4.20",
            summarizationModel: null,
            extractionModel: null,
            autoRecall: "heuristic",
            voiceMode: "auto",
            toolSet: [],
            memoryScope: null,
          }),
        }),
      });

      const caught = await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      }).catch((e: unknown) => e);

      // Plain Error → Inngest sees a regular rejection and runs its retry
      // path. Must NOT be wrapped in NonRetriableError, otherwise a real
      // DB blip would burn through retries on the first attempt.
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(NonRetriableError);
      expect((caught as Error).message).toMatch(/ECONNRESET/);
      expect(deps.runStreamingAgentLoop).not.toHaveBeenCalled();
    });

    it("rewraps ProviderConfigError as NonRetriableError so Inngest aborts immediately", async () => {
      // Permanent config error (no routing row, missing secret, etc.)
      // should fail the run on the first attempt instead of burning all
      // `retries: 2` attempts before `onFailure` notifies the user.
      const resolveProvider = vi
        .fn()
        .mockRejectedValue(
          new ProviderConfigError('No provider configured for model "x-ai/grok-4.20"'),
        );
      const deps = mockDeps({
        resolveProvider,
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "assistant",
            basePrompt: "test",
            model: "x-ai/grok-4.20",
            summarizationModel: null,
            extractionModel: null,
            autoRecall: "heuristic",
            voiceMode: "auto",
            toolSet: [],
            memoryScope: null,
          }),
        }),
      });

      const caught = await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      }).catch((e: unknown) => e);

      expect(caught).toBeInstanceOf(NonRetriableError);
      expect((caught as NonRetriableError).cause).toBeInstanceOf(ProviderConfigError);
      expect((caught as NonRetriableError).message).toMatch(/No provider configured/);
      expect(deps.runStreamingAgentLoop).not.toHaveBeenCalled();
    });
  });

  describe("voice", () => {
    /** A router whose one session takes voice. */
    function voiceRouter(overrides: Parameters<typeof mockDeliveryRouter>[0] = {}) {
      return mockDeliveryRouter({
        prepare: vi
          .fn()
          .mockResolvedValue(
            mockDeliveryHandle({ canDeliverVoice: vi.fn().mockReturnValue(true) }),
          ),
        resolveReplyTargets: vi
          .fn()
          .mockResolvedValue([{ sessionId: "session-1", voice: true, batch: true }]),
        ...overrides,
      });
    }

    /** The voice clips sent to any session. */
    function voiceSends(router: ReturnType<typeof mockDeliveryRouter>) {
      return vi
        .mocked(router.sendToSession)
        .mock.calls.flatMap(([, outbound]) => (outbound.kind === "voice" ? [outbound.audio] : []));
    }

    it("transcribes inbound voice blocks via stt provider before persisting the user message", async () => {
      const stt = vi.fn().mockResolvedValue({ text: "hello there" });
      const sttProvider = { name: "openai", stt };
      const insertMessage = vi.fn().mockResolvedValue({ id: "msg-1" });
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(mockVoiceBundle({ stt: sttProvider })),
        agentStore: mockAgentStore({
          ...inbound([
            {
              id: "inbound-1",
              content: [{ type: "voice", path: "inbound/v.ogg", mediaType: "audio/ogg" }],
            },
          ]),
          insertMessage,
          listMessages: vi
            .fn()
            .mockResolvedValue([{ id: "msg-1", role: "user", content: "hello there" }]),
        }),
        attachments: mockAttachmentStore({
          upload: vi.fn().mockResolvedValue("inbound/x"),
          download: vi.fn().mockResolvedValue(Buffer.from("ogg-bytes")),
        }),
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(stt).toHaveBeenCalledWith({
        audio: expect.any(Buffer),
        mediaType: "audio/ogg",
        model: "gpt-4o-mini-transcribe",
      });
      // Persisted user message contains the transcript text, not the voice
      // block JSON literal — so subsequent turns load it cleanly.
      expect(insertMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ role: "user", content: "hello there" }),
      );
    });

    it("transcribed text reaches the agent loop as a text block", async () => {
      const sttProvider = { name: "openai", stt: vi.fn().mockResolvedValue({ text: "speak" }) };
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(mockVoiceBundle({ stt: sttProvider })),
        agentStore: mockAgentStore({
          ...inbound([
            {
              id: "inbound-1",
              content: [{ type: "voice", path: "inbound/v.ogg", mediaType: "audio/ogg" }],
            },
          ]),
          listMessages: vi
            .fn()
            .mockResolvedValue([{ id: "msg-1", role: "user", content: "speak" }]),
        }),
        attachments: mockAttachmentStore({
          upload: vi.fn().mockResolvedValue("inbound/x"),
          download: vi.fn().mockResolvedValue(Buffer.from("bytes")),
        }),
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      const callArgs = expectDefined(
        vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
        "runStreamingAgentLoop call",
      )[0];
      // The transcript is the persisted row's text, after the turn context.
      const last = expectDefined(callArgs.transcript.messages.at(-1), "turn message");
      expect(last.role).toBe("user");
      expect(last.content).toEqual([
        { type: "text", text: expect.stringMatching(/^<turn_context>\n/) },
        { type: "text", text: "speak" },
      ]);
    });

    it("sends the TTS clip when voice mode is on and within the cap", async () => {
      const ttsAudio = Buffer.from([0x4f, 0x67, 0x67, 0x53]);
      const ttsProvider = {
        name: "openai",
        tts: vi.fn().mockResolvedValue({ audio: ttsAudio, mediaType: "audio/ogg" }),
      };
      const router = voiceRouter();
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(mockVoiceBundle({ tts: ttsProvider })),
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "assistant",
            basePrompt: "p",
            model: "claude-sonnet-4-6",
            summarizationModel: null,
            extractionModel: null,
            autoRecall: "heuristic",
            voiceMode: "always",
            toolSet: [],
            memoryScope: null,
          }),
        }),
        deliveryRouter: router,
        transportStore: mockTransportStore({
          getVoiceMaxReplyChars: vi.fn().mockResolvedValue(700),
        }),
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(ttsProvider.tts).toHaveBeenCalledWith({
        text: "Hello from assistant",
        voice: "alloy",
        model: "gpt-4o-mini-tts",
        format: "ogg",
      });
      expect(voiceSends(router)).toEqual([{ audio: ttsAudio, mediaType: "audio/ogg" }]);
    });

    it("a failed over-cap note leaves the voice row refused and the turn processed", async () => {
      const ttsProvider = { name: "openai", tts: vi.fn() };
      const router = voiceRouter({
        sendToSession: vi.fn(async (_sessionId, outbound) =>
          outbound.kind === "text" && outbound.content.includes("too long for voice")
            ? Promise.reject(new Error("rate limited"))
            : ok(undefined),
        ),
      });
      const replyDeliveries = fakeReplyDeliveries();
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(mockVoiceBundle({ tts: ttsProvider })),
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "x",
            basePrompt: "x",
            model: "claude-sonnet-4-6",
            summarizationModel: null,
            extractionModel: null,
            autoRecall: "heuristic",
            voiceMode: "always",
            toolSet: [],
            memoryScope: null,
          }),
        }),
        deliveryRouter: router,
        transportStore: mockTransportStore({
          ...replyDeliveries.store,
          getVoiceMaxReplyChars: vi.fn().mockResolvedValue(5),
        }),
      });

      await expect(
        invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
          event: testEvent,
          step: mockStep(),
          runId: testRunId,
        }),
      ).resolves.toMatchObject({ status: "processed" });

      expect(ttsProvider.tts).not.toHaveBeenCalled();
      expect(replyDeliveries.rows.map((r) => [r.part, r.status, r.reason])).toEqual([
        ["text", "delivered", null],
        ["voice", "skipped", "refused"],
      ]);
    });

    it("skips TTS when text exceeds the per-channel cap and posts a note", async () => {
      const ttsProvider = { name: "openai", tts: vi.fn() };
      const router = voiceRouter();
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(mockVoiceBundle({ tts: ttsProvider })),
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "x",
            basePrompt: "x",
            model: "claude-sonnet-4-6",
            summarizationModel: null,
            extractionModel: null,
            autoRecall: "heuristic",
            voiceMode: "always",
            toolSet: [],
            memoryScope: null,
          }),
        }),
        deliveryRouter: router,
        transportStore: mockTransportStore({
          // Tiny cap that the canned reply ("Hello from assistant" = 20 chars) exceeds.
          getVoiceMaxReplyChars: vi.fn().mockResolvedValue(5),
        }),
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(ttsProvider.tts).not.toHaveBeenCalled();
      expect(voiceSends(router)).toEqual([]);
      // The voice session gets a note that the clip was skipped.
      expect(router.sendToSession).toHaveBeenCalledWith(
        "session-1",
        { kind: "text", content: expect.stringContaining("too long for voice") },
        null,
      );
    });

    it("mixed inbound (caption + voice) joins both into the persisted user text", async () => {
      // Realistic Telegram shape: a voice clip with an attached caption.
      // The transcribe-substitute step rewrites the voice block to a text
      // block; since both blocks are now text the orchestrator joins them
      // with "\n" rather than serialising as JSON. Regression guard for
      // the `allText` branch in userContentText: deleting the check would
      // silently produce a JSON literal in messages.content for any
      // text+voice combo.
      const sttProvider = {
        name: "openai",
        stt: vi.fn().mockResolvedValue({ text: "the meeting was rescheduled" }),
      };
      const insertMessage = vi.fn().mockResolvedValue({ id: "msg-1" });
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(mockVoiceBundle({ stt: sttProvider })),
        agentStore: mockAgentStore({
          ...inbound([
            {
              id: "inbound-1",
              content: [
                { type: "text", text: "check this out" },
                { type: "voice", path: "inbound/v.ogg", mediaType: "audio/ogg" },
              ],
            },
          ]),
          insertMessage,
          listMessages: vi
            .fn()
            .mockResolvedValue([
              { id: "msg-1", role: "user", content: "check this out\nthe meeting was rescheduled" },
            ]),
        }),
        attachments: mockAttachmentStore({
          upload: vi.fn().mockResolvedValue("inbound/x"),
          download: vi.fn().mockResolvedValue(Buffer.from("ogg-bytes")),
        }),
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      // Persisted user message is the joined caption + transcript, NOT a
      // JSON-stringified block array — even though the inbound row had
      // two blocks, both became text after STT substitution.
      expect(insertMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          role: "user",
          content: "check this out\nthe meeting was rescheduled",
        }),
      );
      // Defensive: assert the persisted content is NOT JSON. A regression
      // (e.g. someone removes the `allText` check) would land "[{...}]".
      // First arg is the tx handle; the params object is at index 1.
      const call = insertMessage.mock.calls[0]![1];
      expect(call.content).not.toMatch(/^\[/);
    });

    it("auto + voice inbound mirrors → TTS fires (the UX-default path)", async () => {
      // The actual user flow: profile is "auto" (default), no conversation
      // override, last inbound was voice → reply should be voiced. Combines
      // STT + voice mode resolution + TTS in one happy path.
      const ttsAudio = Buffer.from([0x4f, 0x67, 0x67, 0x53]);
      const ttsProvider = {
        name: "openai",
        tts: vi.fn().mockResolvedValue({ audio: ttsAudio, mediaType: "audio/ogg" }),
      };
      const sttProvider = {
        name: "openai",
        stt: vi.fn().mockResolvedValue({ text: "what's the weather" }),
      };
      const router = voiceRouter();
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(mockVoiceBundle({ tts: ttsProvider, stt: sttProvider })),
        // Profile defaults to auto — mirror inbound
        agentStore: mockAgentStore({
          ...inbound([
            {
              id: "inbound-1",
              content: [{ type: "voice", path: "inbound/v.ogg", mediaType: "audio/ogg" }],
            },
          ]),
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "x",
            basePrompt: "x",
            model: "claude-sonnet-4-6",
            summarizationModel: null,
            extractionModel: null,
            autoRecall: "heuristic",
            voiceMode: "auto",
            toolSet: [],
            memoryScope: null,
          }),
          listMessages: vi
            .fn()
            .mockResolvedValue([{ id: "msg-1", role: "user", content: "what's the weather" }]),
        }),
        attachments: mockAttachmentStore({
          upload: vi.fn().mockResolvedValue("inbound/x"),
          download: vi.fn().mockResolvedValue(Buffer.from("ogg-bytes")),
        }),
        deliveryRouter: router,
        transportStore: mockTransportStore({
          // Voice inbound — last inbound was voice, so auto mirrors true.
          getVoiceMaxReplyChars: vi.fn().mockResolvedValue(700),
        }),
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      // STT happened (transcription before persist).
      expect(sttProvider.stt).toHaveBeenCalledWith({
        audio: expect.any(Buffer),
        mediaType: "audio/ogg",
        model: "gpt-4o-mini-transcribe",
      });
      // TTS happened — the "auto + voice in → voice out" reflex.
      expect(ttsProvider.tts).toHaveBeenCalledWith({
        text: "Hello from assistant",
        voice: "alloy",
        model: "gpt-4o-mini-tts",
        format: "ogg",
      });
      expect(voiceSends(router)).toEqual([{ audio: ttsAudio, mediaType: "audio/ogg" }]);
    });

    it("auto + a forwarded voice note → no TTS (the user didn't speak)", async () => {
      const ttsProvider = {
        name: "openai",
        tts: vi.fn().mockResolvedValue({ audio: Buffer.from("ogg"), mediaType: "audio/ogg" }),
      };
      const sttProvider = { name: "openai", stt: vi.fn().mockResolvedValue({ text: "hi" }) };
      const router = voiceRouter();
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(mockVoiceBundle({ tts: ttsProvider, stt: sttProvider })),
        agentStore: mockAgentStore({
          ...inbound([
            {
              id: "inbound-1",
              content: [
                {
                  type: "voice",
                  path: "inbound/v.ogg",
                  mediaType: "audio/ogg",
                  forwarded: { origin: "user", from: "Alice", sentAt: "2020-09-13T12:26:40.000Z" },
                },
              ],
            },
          ]),
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "x",
            basePrompt: "x",
            model: "claude-sonnet-4-6",
            summarizationModel: null,
            extractionModel: null,
            autoRecall: "heuristic",
            voiceMode: "auto",
            toolSet: [],
            memoryScope: null,
          }),
        }),
        attachments: mockAttachmentStore({
          upload: vi.fn().mockResolvedValue("inbound/x"),
          download: vi.fn().mockResolvedValue(Buffer.from("ogg-bytes")),
        }),
        deliveryRouter: router,
        transportStore: mockTransportStore({
          getVoiceMaxReplyChars: vi.fn().mockResolvedValue(700),
        }),
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      // Transcribed, but answered in text.
      expect(sttProvider.stt).toHaveBeenCalled();
      expect(ttsProvider.tts).not.toHaveBeenCalled();
      expect(voiceSends(router)).toEqual([]);
    });

    it("auto + batch [voice, text] → no TTS (user typed last)", async () => {
      // Debounced batch where the user dictated, then typed a follow-up.
      // Their most recent intent is text — shouldn't get a voice reply
      // just because the batch started with voice. Pins the
      // last-inbound-only resolution rule.
      const ttsProvider = { name: "openai", tts: vi.fn() };
      const sttProvider = {
        name: "openai",
        stt: vi.fn().mockResolvedValue({ text: "first message" }),
      };
      const router = voiceRouter();
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(mockVoiceBundle({ tts: ttsProvider, stt: sttProvider })),
        agentStore: mockAgentStore({
          ...inbound([
            {
              id: "inbound-1",
              content: [{ type: "voice", path: "inbound/v.ogg", mediaType: "audio/ogg" }],
            },
            {
              id: "inbound-2",
              content: "actually wait, type response please",
            },
          ]),
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "x",
            basePrompt: "x",
            model: "claude-sonnet-4-6",
            summarizationModel: null,
            extractionModel: null,
            autoRecall: "heuristic",
            voiceMode: "auto",
            toolSet: [],
            memoryScope: null,
          }),
        }),
        attachments: mockAttachmentStore({
          upload: vi.fn().mockResolvedValue("inbound/x"),
          download: vi.fn().mockResolvedValue(Buffer.from("ogg-bytes")),
        }),
        deliveryRouter: router,
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      // STT still runs — earlier voice message in the batch needs transcription.
      expect(sttProvider.stt).toHaveBeenCalled();
      // But TTS does NOT — last inbound was text.
      expect(ttsProvider.tts).not.toHaveBeenCalled();
      expect(voiceSends(router)).toEqual([]);
    });

    it("auto + batch [text, voice] → TTS (user dictated last)", async () => {
      // Mirror of the previous test: user typed first, then sent a voice
      // follow-up. Last intent is voice → reply voiced.
      const ttsAudio = Buffer.from([0x4f, 0x67, 0x67, 0x53]);
      const ttsProvider = {
        name: "openai",
        tts: vi.fn().mockResolvedValue({ audio: ttsAudio, mediaType: "audio/ogg" }),
      };
      const sttProvider = {
        name: "openai",
        stt: vi.fn().mockResolvedValue({ text: "follow-up by voice" }),
      };
      const router = voiceRouter();
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(mockVoiceBundle({ tts: ttsProvider, stt: sttProvider })),
        agentStore: mockAgentStore({
          ...inbound([
            { id: "inbound-1", content: "let me think out loud" },
            {
              id: "inbound-2",
              content: [{ type: "voice", path: "inbound/v.ogg", mediaType: "audio/ogg" }],
            },
          ]),
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "x",
            basePrompt: "x",
            model: "claude-sonnet-4-6",
            summarizationModel: null,
            extractionModel: null,
            autoRecall: "heuristic",
            voiceMode: "auto",
            toolSet: [],
            memoryScope: null,
          }),
        }),
        attachments: mockAttachmentStore({
          upload: vi.fn().mockResolvedValue("inbound/x"),
          download: vi.fn().mockResolvedValue(Buffer.from("ogg-bytes")),
        }),
        deliveryRouter: router,
        transportStore: mockTransportStore({
          getVoiceMaxReplyChars: vi.fn().mockResolvedValue(700),
        }),
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(ttsProvider.tts).toHaveBeenCalled();
      expect(voiceSends(router)).toEqual([{ audio: ttsAudio, mediaType: "audio/ogg" }]);
    });

    it("does not run TTS when voice mode resolves to false (auto + text inbound)", async () => {
      const ttsProvider = { name: "openai", tts: vi.fn() };
      const router = voiceRouter();
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(mockVoiceBundle({ tts: ttsProvider })),
        // Profile defaults to "auto"; no voice inbound; conversation override null.
        deliveryRouter: router,
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(ttsProvider.tts).not.toHaveBeenCalled();
      expect(voiceSends(router)).toEqual([]);
    });

    it("states a voice reply in the turn context, leaving the system prompt alone", async () => {
      const router = voiceRouter();
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(
          mockVoiceBundle({
            tts: {
              name: "openai",
              tts: vi.fn().mockResolvedValue({ audio: Buffer.from([]), mediaType: "audio/ogg" }),
            },
          }),
        ),
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "x",
            basePrompt: "x",
            model: "claude-sonnet-4-6",
            summarizationModel: null,
            extractionModel: null,
            autoRecall: "heuristic",
            voiceMode: "always",
            toolSet: [],
            memoryScope: null,
          }),
        }),
        deliveryRouter: router,
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(deps.agentStore.insertOrRecoverTurnContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ context: expect.objectContaining({ voiceMode: true }) }),
      );
      expect(turnContextSent(deps)).toContain("Reply modality: voice");
      expect(deps.promptSource.assemble).toHaveBeenCalledWith(
        expect.not.objectContaining({ voiceMode: expect.anything() }),
      );
    });

    it("records no voice row for a session that can't take voice when the reply persists", async () => {
      const ttsProvider = { name: "openai", tts: vi.fn() };
      const router = voiceRouter({
        resolveReplyTargets: vi
          .fn()
          .mockResolvedValue([{ sessionId: "session-1", voice: false, batch: true }]),
      });
      const replyDeliveries = fakeReplyDeliveries();
      const deps = mockDeps({
        voiceResolver: mockVoiceResolver(mockVoiceBundle({ tts: ttsProvider })),
        deliveryRouter: router,
        transportStore: mockTransportStore(replyDeliveries.store),
      });
      const step = directStep({ "freeze-turn-inputs": { voiceMode: true, tools: "[]" } }, null);

      await expect(
        invokeInngestFn(createHandleMessage(deps), { event: testEvent, step, runId: testRunId }),
      ).resolves.toMatchObject({ status: "processed" });

      expect(replyDeliveries.rows.map(({ part }) => part)).toEqual(["text"]);
      expect(ttsProvider.tts).not.toHaveBeenCalled();
      expect(voiceSends(router)).toEqual([]);
    });
  });

  it("auto-recall passes the profile's memoryScope through as a tag_groups filter", async () => {
    const memory = mockMemoryProvider();
    const deps = mockDeps({
      memory,
      agentStore: mockAgentStore({
        getProfile: vi.fn().mockResolvedValue({
          id: "profile-1",
          userId: null,
          name: "coder",
          basePrompt: "test",
          model: "claude-sonnet-4-6",
          summarizationModel: null,
          extractionModel: null,
          autoRecall: "always" as const,
          toolSet: [],
          memoryScope: {
            compartments: ["work", "technical"],
            trust: ["first-party"],
          },
        }),
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(memory.recall).toHaveBeenCalled();
    const recallCall = expectDefined(vi.mocked(memory.recall).mock.calls[0], "recall call");
    const opts = expectDefined(recallCall[2], "recall opts");
    expect(opts).toMatchObject({
      tagGroups: [
        {
          and: [
            { tags: ["compartment:work", "compartment:technical"], match: "any_strict" },
            { tags: ["trust:first-party"], match: "any_strict" },
          ],
        },
      ],
      maxTokens: 2000,
    });
    // tags / tagsMatch must NOT be on the request — caller didn't pass any
    // and the scope filter folds everything into tagGroups.
    expect(opts.tags).toBeUndefined();
    expect(opts.tagsMatch).toBeUndefined();
  });

  it("auto-recall passes opts unchanged when profile.memoryScope is null", async () => {
    const memory = mockMemoryProvider();
    const deps = mockDeps({
      memory,
      agentStore: mockAgentStore({
        getProfile: vi.fn().mockResolvedValue({
          id: "profile-1",
          userId: null,
          name: "default",
          basePrompt: "test",
          model: "claude-sonnet-4-6",
          summarizationModel: null,
          extractionModel: null,
          autoRecall: "always" as const,
          toolSet: [],
          memoryScope: null,
        }),
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(memory.recall).toHaveBeenCalledWith("user-1", expect.any(String), {
      maxTokens: 2000,
    });
  });

  it("auto-recall folds restricted classes into a NOT leaf, with the speaker's own class auto-included", async () => {
    // End-to-end wiring proof: handle-message loads the user's
    // profile_classes registry, filters down to the restricted set,
    // and passes it (alongside the profile's profile_class) into
    // createService. The Service then composes a NOT leaf for any
    // restricted class the profile hasn't opted into. We observe the
    // resulting tag_groups by inspecting memory.recall's args.
    const memory = mockMemoryProvider();
    const listProfileClasses = vi.fn().mockResolvedValue([
      {
        id: "c-1",
        userId: "user-1",
        name: "intimate",
        description: "x",
        restricted: true,
        createdAt: new Date("2026-04-16T12:00:00Z"),
      },
      {
        id: "c-2",
        userId: "user-1",
        name: "secret",
        description: "y",
        restricted: true,
        createdAt: new Date("2026-04-16T12:00:00Z"),
      },
      {
        id: "c-3",
        userId: "user-1",
        name: "general",
        description: "z",
        restricted: false,
        createdAt: new Date("2026-04-16T12:00:00Z"),
      },
    ]);
    const deps = mockDeps({
      memory,
      agentStore: mockAgentStore({
        listProfileClasses,
        getProfile: vi.fn().mockResolvedValue({
          id: "profile-1",
          userId: "user-1",
          name: "private",
          basePrompt: "test",
          model: "claude-sonnet-4-6",
          summarizationModel: null,
          extractionModel: null,
          autoRecall: "always" as const,
          toolSet: [],
          memoryScope: null,
          profileClass: "intimate",
        }),
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // Registry was loaded keyed on the conversation user (not the
    // profile's userId — they coincide here, but the wiring should pass
    // the conversation user even for org-owned profiles).
    expect(listProfileClasses).toHaveBeenCalledWith(expect.anything(), "user-1");

    // The recall request carries a NOT leaf for `secret` only:
    // - `intimate` is restricted but auto-included as the speaker's class
    // - `secret` is restricted and not in any opt-in set → excluded
    // - `general` is unrestricted → never appears in the NOT leaf
    expect(memory.recall).toHaveBeenCalled();
    const recallCall = vi.mocked(memory.recall).mock.calls[0];
    const opts = recallCall?.[2];
    expect(opts).toMatchObject({
      tagGroups: [
        {
          and: [{ not: { tags: ["profile_class:secret"], match: "any" } }],
        },
      ],
      maxTokens: 2000,
    });
  });

  it("no NOT leaf when no profile classes are flagged restricted (today-fast-path preserved)", async () => {
    // Belt-and-braces: a deployment without any restricted classes must
    // see exactly the pre-feature recall payload — no tagGroups at all
    // when memoryScope is null. Catches a regression where the wiring
    // emits an empty NOT leaf or a stray AND wrapper.
    const memory = mockMemoryProvider();
    const deps = mockDeps({
      memory,
      agentStore: mockAgentStore({
        listProfileClasses: vi.fn().mockResolvedValue([
          {
            id: "c-1",
            userId: "user-1",
            name: "general",
            description: "z",
            restricted: false,
            createdAt: new Date("2026-04-16T12:00:00Z"),
          },
        ]),
        getProfile: vi.fn().mockResolvedValue({
          id: "profile-1",
          userId: "user-1",
          name: "assistant",
          basePrompt: "test",
          model: "claude-sonnet-4-6",
          summarizationModel: null,
          extractionModel: null,
          autoRecall: "always" as const,
          toolSet: [],
          memoryScope: null,
          profileClass: "general",
        }),
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(memory.recall).toHaveBeenCalledWith("user-1", expect.any(String), {
      maxTokens: 2000,
    });
  });

  describe("auto-recall query on a turn with attachments", () => {
    const inboundWith = (content: InboundContent) => inbound([{ id: "inbound-1", content }]);
    const PICTURE: InboundContent = [
      { type: "image", path: "inbound/cat.jpg", mediaType: "image/jpeg" },
      { type: "text", text: "what breed is the cat in this picture?" },
    ];

    it("queries with the turn's text, not its blocks", async () => {
      const memory = mockMemoryProvider();
      const deps = mockDeps({ memory, agentStore: mockAgentStore(inboundWith(PICTURE)) });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(memory.recall).toHaveBeenCalledWith(
        "user-1",
        "what breed is the cat in this picture?",
        { maxTokens: 2000 },
      );
    });

    it("skips recall for a turn with no text, even when the profile always recalls", async () => {
      const memory = mockMemoryProvider();
      const deps = mockDeps({
        memory,
        agentStore: mockAgentStore({
          ...inboundWith([{ type: "image", path: "inbound/cat.jpg", mediaType: "image/jpeg" }]),
          getProfile: vi.fn().mockResolvedValue({
            id: "profile-1",
            userId: null,
            name: "default",
            basePrompt: "test",
            model: "claude-sonnet-4-6",
            summarizationModel: null,
            extractionModel: null,
            autoRecall: "always" as const,
            toolSet: [],
            memoryScope: null,
          }),
        }),
      });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(memory.recall).not.toHaveBeenCalled();
      // Non-vacuity: the turn ran.
      expect(deps.runStreamingAgentLoop).toHaveBeenCalled();
    });
  });

  describe("forwarded text", () => {
    const forwarded = {
      origin: "user",
      from: "Alice",
      sentAt: "2020-09-13T12:26:40.000Z",
    } as const;
    const wrapped =
      '<forwarded_message from="Alice" origin="user" sent="2020-09-13T12:26:40.000Z">\n' +
      "meet at 8\n</forwarded_message>";

    async function persistedUserContent(
      content: InboundContent,
      overrides: Partial<HandleMessageDeps> = {},
    ): Promise<StoredContent> {
      const deps = mockDeps({
        agentStore: mockAgentStore(inbound([{ id: "inbound-1", content }])),
        ...overrides,
      });
      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });
      const [, message] = expectDefined(vi.mocked(deps.agentStore.insertMessage).mock.calls[0]);
      return message.content;
    }

    it("persists forwarded text inside its element", async () => {
      const content = await persistedUserContent([
        { type: "text", text: "meet at 8", forwarded },
        { type: "text", text: "is this right?" },
      ]);

      expect(content).toBe(`${wrapped}\nis this right?`);
    });

    it("persists a forwarded caption beside an attachment's label and ref, inside its element", async () => {
      const content = await persistedUserContent([
        { type: "text", text: "meet at 8", forwarded },
        { type: "image", path: "inbound/a.jpg", mediaType: "image/jpeg" },
      ]);

      expect(content).toEqual([
        { type: "text", text: wrapped },
        { type: "text", text: "Image 1: normalized/a.jpg", harness: "image_label" },
        {
          type: "image_ref",
          path: "normalized/a.jpg",
          mediaType: "image/jpeg",
          width: 1000,
          height: 750,
          bytes: 100_000,
          original: { path: "inbound/a.jpg", mediaType: "image/jpeg" },
        },
      ]);
    });

    it("caps the turn's attachments to the route the snapshot's model resolves to", async () => {
      const provider = mockProvider({
        attachmentLimits: () => ({ requestBytes: 32_000_000, images: 1 }),
      });
      const content = await persistedUserContent(
        [
          { type: "image", path: "inbound/a.jpg", mediaType: "image/jpeg" },
          { type: "image", path: "inbound/b.jpg", mediaType: "image/jpeg", name: "b.jpg" },
        ],
        { resolveProvider: mockResolver(provider) },
      );

      expect(content).toContainEqual(expect.objectContaining({ type: "image_ref" }));
      expect(content).toContainEqual({
        type: "text",
        text: "[Image: b.jpg. Not attached; send fewer files at a time.]",
        harness: "attachment_placeholder",
      });
    });

    it("cuts a text document to the route's per-document cap", async () => {
      const provider = mockProvider({
        attachmentLimits: () => ({
          requestBytes: 20_000_000,
          images: 100,
          textDocumentBytes: 1_000,
        }),
        countTokens: vi.fn().mockResolvedValue(10),
      });
      const content = await persistedUserContent(
        [{ type: "document", path: "inbound/n.txt", mediaType: "text/plain", name: "n.txt" }],
        {
          resolveProvider: mockResolver(provider),
          attachments: mockAttachmentStore({
            read: vi.fn().mockResolvedValue(ok(Buffer.from("x".repeat(5_000)))),
          }),
        },
      );

      const ref = expectDefined(typeof content === "string" ? undefined : content[0]);
      if (ref.type !== "document_ref") throw new Error(`expected a document_ref, got ${ref.type}`);
      expect(ref.original).toEqual({ path: "inbound/n.txt", mediaType: "text/plain" });
      expect(ref.bytes).toBeLessThanOrEqual(1_000);
    });

    it("persists a forwarded voice note's transcript inside its element", async () => {
      const stt = { name: "openai", stt: vi.fn().mockResolvedValue({ text: "meet at 8" }) };
      const content = await persistedUserContent(
        [{ type: "voice", path: "inbound/v.ogg", mediaType: "audio/ogg", forwarded }],
        {
          voiceResolver: mockVoiceResolver(mockVoiceBundle({ stt })),
          attachments: mockAttachmentStore({
            upload: vi.fn().mockResolvedValue("inbound/x"),
            download: vi.fn().mockResolvedValue(Buffer.from("ogg-bytes")),
          }),
        },
      );

      expect(content).toBe(wrapped);
    });

    async function runTurn(content: InboundContent, overrides: Partial<HandleMessageDeps> = {}) {
      const memory = mockMemoryProvider();
      const { agentStore, ...rest } = overrides;
      const deps = mockDeps({
        agentStore: {
          ...(agentStore ?? mockAgentStore()),
          ...inbound([{ id: "inbound-1", content }]),
        },
        memory,
        ...rest,
      });
      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });
      return { memory, deps };
    }

    it("recalls on forwarded text's body, not its element", async () => {
      const { memory } = await runTurn([
        { type: "text", text: "meet at 8", forwarded },
        { type: "text", text: "is this right?" },
      ]);

      expect(memory.recall).toHaveBeenCalledWith("user-1", "meet at 8\nis this right?", {
        maxTokens: 2000,
      });
    });

    it("recalls on a forwarded voice note's transcript, not its element", async () => {
      const stt = { name: "openai", stt: vi.fn().mockResolvedValue({ text: "meet at 8" }) };
      const { memory } = await runTurn(
        [{ type: "voice", path: "inbound/v.ogg", mediaType: "audio/ogg", forwarded }],
        {
          voiceResolver: mockVoiceResolver(mockVoiceBundle({ stt })),
          attachments: mockAttachmentStore({
            upload: vi.fn().mockResolvedValue("inbound/x"),
            download: vi.fn().mockResolvedValue(Buffer.from("ogg-bytes")),
          }),
        },
      );

      expect(memory.recall).toHaveBeenCalledWith("user-1", "meet at 8", { maxTokens: 2000 });
    });

    it("skips recall for a captionless forward, even when the profile always recalls", async () => {
      const { memory, deps } = await runTurn(
        [
          { type: "text", text: "", forwarded },
          { type: "image", path: "inbound/a.jpg", mediaType: "image/jpeg" },
        ],
        {
          agentStore: mockAgentStore({
            getProfile: vi.fn().mockResolvedValue({
              id: "profile-1",
              userId: null,
              name: "default",
              basePrompt: "test",
              model: "claude-sonnet-4-6",
              summarizationModel: null,
              extractionModel: null,
              autoRecall: "always" as const,
              toolSet: [],
              memoryScope: null,
            }),
          }),
        },
      );

      expect(memory.recall).not.toHaveBeenCalled();
      // Non-vacuity: the turn ran.
      expect(deps.runStreamingAgentLoop).toHaveBeenCalled();
    });

    it("hands the model a forwarded caption inside its element", async () => {
      const { deps } = await runTurn([
        { type: "text", text: "meet at 8", forwarded },
        { type: "image", path: "inbound/a.jpg", mediaType: "image/jpeg" },
      ]);

      const [loopArgs] = expectDefined(
        vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
        "runStreamingAgentLoop call",
      );
      const lastMsg = expectDefined(loopArgs.transcript.messages.at(-1), "last message");
      expect(lastMsg.content).toContainEqual({ type: "text", text: wrapped });
    });
  });

  describe("auto-recall failure", () => {
    let add: MockInstance<typeof memoryRecallFailures.add>;
    beforeEach(() => {
      add = vi.spyOn(memoryRecallFailures, "add");
    });
    afterEach(() => {
      add.mockRestore();
    });

    // Substantive enough that the default `heuristic` gate runs the recall.
    const recallingInbound = () =>
      mockAgentStore(
        inbound([{ id: "inbound-1", content: "tell me about my homelab setup", source: "user" }]),
      );

    it("degrades to a prompt with no recalled context and counts the failure against the bank", async () => {
      const memory = mockMemoryProvider({
        recall: vi.fn().mockRejectedValue(new Error("recall 500: reranker unreachable")),
      });
      const deps = mockDeps({ memory, agentStore: recallingInbound() });

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(memory.recall).toHaveBeenCalledTimes(1);
      expect(add).toHaveBeenCalledTimes(1);
      expect(add).toHaveBeenCalledWith(1, { bank_id: "user-1" });
      // The turn still runs, on the bare assembled prompt.
      const loopArgs = expectDefined(
        vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
        "runStreamingAgentLoop call",
      )[0];
      expect(loopArgs.transcript.system).toBe("system prompt");
      expect(deps.agentStore.insertMessages).toHaveBeenCalled();
    });

    it("does not count a recall that succeeds, with or without memories", async () => {
      const recall = vi
        .fn()
        .mockResolvedValueOnce({ memories: [{ type: "world", content: "runs Proxmox" }] })
        .mockResolvedValueOnce({ memories: [] });
      const deps = mockDeps({
        memory: mockMemoryProvider({ recall }),
        agentStore: recallingInbound(),
      });
      const fn = createHandleMessage(deps);

      await invokeInngestFn<HandleMessageCtx>(fn, {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });
      await invokeInngestFn<HandleMessageCtx>(fn, {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(recall).toHaveBeenCalledTimes(2);
      expect(add).not.toHaveBeenCalled();
      // Non-vacuity: the first turn's memory reached its turn context.
      expect(turnContextSent(deps, 0)).toContain("\n- runs Proxmox\n");
      expect(turnContextSent(deps, 1)).not.toContain("<recalled_memories");
    });
  });

  // --- Class C / D degraded off-ramp ---
  //
  // When the agent loop returns `{ degraded: { reason, subtype } }`, the
  // orchestrator pushes a user-facing apology onto the stream, persists it
  // as the final assistant message, emits `conversation/degraded`, and
  // proceeds with the normal post-turn flow. Conversation stays `active`.
  // See design/agent-resilience.md → Degraded reply.

  it("synthesizes the degraded apology on the turn's prefix with tool calls disabled, and persists it", async () => {
    const handle = mockDeliveryHandle();
    const synthesisProvider = mockProvider({
      chat: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "I tried but the model returned empty — try rephrasing." }],
        stopReason: "end_turn",
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 12 },
      }),
    });
    const tools = new ToolRegistry();
    tools.register(readFile);
    const profile = expectDefined(
      await mockAgentStore().getProfile(FAKE_TX, "profile-1"),
      "default profile",
    );
    const deps = mockDeps({
      tools,
      agentStore: mockAgentStore({
        getProfile: vi.fn().mockResolvedValue({ ...profile, toolSet: ["*"] }),
      }),
      resolveProvider: mockResolver(synthesisProvider),
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          iterations: 2,
          degraded: { reason: "model returned an empty turn", subtype: "empty_end_turn" },
        }),
      ),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // Synthesis call was made with the system prompt and tools the loop's
    // requests sent, tool calls disabled at the API level, temperature: 0
    // and the turn's Strategy 1 intent — pins the design constraints at the
    // wiring layer.
    const loopParams = expectDefined(
      vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
      "loop call",
    )[0];
    const toolDefs = loopParams.tools.definitions();
    expect(toolDefs.map((t) => t.name)).toContain("read_file");
    const chatCalls = vi.mocked(synthesisProvider.chat).mock.calls;
    expect(chatCalls).toHaveLength(1);
    expect(chatCalls[0]?.[0]).toMatchObject({
      system: loopParams.transcript.system,
      tools: toolDefs,
      toolChoice: "none",
      temperature: 0,
      clearToolResults: compactionPolicy(926_000).clearToolResults,
    });

    // The synthesized text was pushed onto the streaming delivery.
    const textPushes = vi
      .mocked(handle.push)
      .mock.calls.flat()
      .filter((e) => e.type === "text_delta");
    expect(textPushes).toHaveLength(1);
    expect(textPushes[0]).toEqual({
      type: "text_delta",
      text: "I tried but the model returned empty — try rephrasing.",
    });

    // Stream still finished (no abort).
    expect(handle.finish).toHaveBeenCalled();
    expect(handle.abort).not.toHaveBeenCalled();

    // Persistence carries the synthesized apology assistant message.
    expect(deps.agentStore.insertMessages).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        messages: [
          {
            role: "assistant",
            content: [
              {
                type: "text",
                text: "I tried but the model returned empty — try rephrasing.",
              },
            ],
          },
        ],
      }),
    );
  });

  it("retracts the already-streamed fragment before pushing the degraded apology", async () => {
    // A degrade can fire after the model streamed text (context_overflow and
    // the Class D trips both can), and that text is already on the user's
    // screen — Telegram edits the live message every ~500ms, the web adapter
    // forwards each delta as an SSE frame. The loop drops that iteration from
    // `newMessages`, so appending the apology to it would leave the user
    // reading a truncated fragment welded to an apology while history holds
    // only the apology. `retract` has to precede the apology delta.
    const handle = mockDeliveryHandle();
    const synthesisProvider = mockProvider({
      chat: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "The conversation outgrew the window — start a new one." }],
        stopReason: "end_turn",
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 12 },
      }),
    });
    const deps = mockDeps({
      resolveProvider: mockResolver(synthesisProvider),
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>(async (params) => {
        await params.onEvent({ type: "text_delta", text: "The three key points are: (1) the dep" });
        return finishedLoop({
          streamed: { text: "The three key points are: (1) the dep", toolUseIds: [] },
          degraded: {
            reason: "request exceeded the model's context window",
            subtype: "context_overflow",
          },
        });
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    const pushed = vi.mocked(handle.push).mock.calls.flat();
    const retractIdx = pushed.findIndex((e) => e.type === "retract");
    const apologyIdx = pushed.findIndex(
      (e) => e.type === "text_delta" && e.text.startsWith("The conversation outgrew"),
    );
    expect(retractIdx).toBeGreaterThanOrEqual(0);
    expect(apologyIdx).toBeGreaterThan(retractIdx);
    expect(pushed[retractIdx]).toEqual({
      type: "retract",
      text: "The three key points are: (1) the dep",
      toolUseIds: [],
    });
    expect(pushed[apologyIdx]).toEqual({
      type: "text_delta",
      text: "The conversation outgrew the window — start a new one.",
    });
  });

  it("retracts only the un-persisted iteration on a multi-iteration degrade", async () => {
    // The loop drops the degrade-triggering iteration and keeps every
    // completed one, so a turn that narrated its first iteration has that
    // prose in `newMessages` and therefore in history. The retraction has to
    // name the trailing fragment alone — naming the whole turn would erase
    // text from the user's screen that the transcript still holds, and leave
    // the persisted tool card of a completed iteration unexplained. The
    // overflowing iteration's own tool call never executed (the loop exits
    // before `executeToolCalls`), so its card goes with the fragment.
    const handle = mockDeliveryHandle();
    const synthesisProvider = mockProvider({
      chat: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "Ran out of room mid-answer — ask me again." }],
        stopReason: "end_turn",
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 12 },
      }),
    });
    const persisted: Message[] = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check the weather." },
          { type: "tool_use", id: "t1", name: "get_weather", input: { city: "Paris" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", toolUseId: "t1", content: "18C, sunny" }],
      },
    ];
    const deps = mockDeps({
      resolveProvider: mockResolver(synthesisProvider),
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>(async (params) => {
        // Iteration 1 — narration + a tool call that ran to completion.
        await params.onEvent({ type: "text_delta", text: "Let me check the weather." });
        await params.onEvent({
          type: "tool_start",
          id: "t1",
          name: "get_weather",
          input: { city: "Paris" },
        });
        await params.onEvent({ type: "tool_result", name: "get_weather", output: "18C, sunny" });
        // Iteration 2 — streams a fragment and another tool call, then the
        // window overflows and the whole iteration is dropped.
        await params.onEvent({ type: "text_delta", text: " It's 18C in Paris and" });
        await params.onEvent({
          type: "tool_start",
          id: "t2",
          name: "get_weather",
          input: { city: "Tokyo" },
        });
        return finishedLoop({
          newMessages: persisted,
          iterations: 2,
          streamed: {
            text: "Let me check the weather. It's 18C in Paris and",
            toolUseIds: ["t1", "t2"],
          },
          degraded: {
            reason: "request exceeded the model's context window",
            subtype: "context_overflow",
          },
        });
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    const pushed = vi.mocked(handle.push).mock.calls.flat();
    const retract = expectDefined(
      pushed.find((e) => e.type === "retract"),
      "retract event",
    );
    expect(retract).toEqual({
      type: "retract",
      text: " It's 18C in Paris and",
      toolUseIds: ["t2"],
    });

    // Everything the retraction leaves alone is what persistence writes.
    expect(deps.agentStore.insertMessages).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        messages: [
          ...persisted,
          {
            role: "assistant",
            content: [{ type: "text", text: "Ran out of room mid-answer — ask me again." }],
          },
        ],
      }),
    );
  });

  it("pushes no retract when the degrade persists every streamed iteration", async () => {
    // The iteration-cap backstop degrades without dropping anything — all 20
    // iterations are in `newMessages`. There is nothing un-persisted on the
    // user's screen, so retracting would delete text that history holds.
    const handle = mockDeliveryHandle();
    const synthesisProvider = mockProvider({
      chat: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "I went in circles on that — try narrowing it down." }],
        stopReason: "end_turn",
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 12 },
      }),
    });
    const deps = mockDeps({
      resolveProvider: mockResolver(synthesisProvider),
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>(async (params) => {
        await params.onEvent({ type: "text_delta", text: "Still working on it." });
        await params.onEvent({ type: "tool_start", id: "t1", name: "get_weather", input: {} });
        await params.onEvent({ type: "tool_result", name: "get_weather", output: "18C" });
        return finishedLoop({
          newMessages: [
            {
              role: "assistant",
              content: [
                { type: "text", text: "Still working on it." },
                { type: "tool_use", id: "t1", name: "get_weather", input: {} },
              ],
            },
            { role: "user", content: [{ type: "tool_result", toolUseId: "t1", content: "18C" }] },
          ],
          iterations: 20,
          streamed: { text: "Still working on it.", toolUseIds: ["t1"] },
          degraded: { reason: "iteration_cap", subtype: null },
        });
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    const pushed = vi.mocked(handle.push).mock.calls.flat();
    expect(pushed.some((e) => e.type === "retract")).toBe(false);
  });

  it("does not retract on a healthy turn", async () => {
    const handle = mockDeliveryHandle();
    const deps = mockDeps({
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    const pushed = vi.mocked(handle.push).mock.calls.flat();
    expect(pushed.some((e) => e.type === "retract")).toBe(false);
  });

  it("falls back to the fixed string when synthesis fails", async () => {
    const handle = mockDeliveryHandle();
    const failingSynthesis = mockProvider({
      chat: vi.fn().mockRejectedValue(new Error("synthesis provider down")),
    });
    const deps = mockDeps({
      resolveProvider: mockResolver(failingSynthesis),
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          iterations: 2,
          degraded: { reason: "model returned an empty turn", subtype: "empty_end_turn" },
        }),
      ),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // Synthesis was attempted (proves the wiring) — and the orchestrator
    // recovered via the fixed-string fallback without aborting the turn.
    expect(failingSynthesis.chat).toHaveBeenCalledTimes(1);
    expect(handle.finish).toHaveBeenCalled();
    expect(handle.abort).not.toHaveBeenCalled();
    const textPushes = vi
      .mocked(handle.push)
      .mock.calls.flat()
      .filter((e) => e.type === "text_delta");
    expect(textPushes[0]).toEqual({
      type: "text_delta",
      text: "I had trouble generating a clean response — the model returned an output I couldn't process. Could you rephrase or try again?",
    });
  });

  it("falls back to the refusal-specific fixed string when synthesis fails on a refusal degrade", async () => {
    const handle = mockDeliveryHandle();
    const failingSynthesis = mockProvider({
      chat: vi.fn().mockRejectedValue(new Error("synthesis call refused")),
    });
    const deps = mockDeps({
      resolveProvider: mockResolver(failingSynthesis),
      deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          degraded: { reason: "model refused the request", subtype: "refusal" },
        }),
      ),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    const textPushes = vi
      .mocked(handle.push)
      .mock.calls.flat()
      .filter((e) => e.type === "text_delta");
    expect(textPushes[0]).toEqual({
      type: "text_delta",
      text: "The model declined that request. Try rephrasing, or switch model with `/model`.",
    });
  });

  it("emits conversation/degraded with subtype, reason, runId, conversationId, triggerInboundId", async () => {
    const deps = mockDeps({
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          iterations: 2,
          degraded: {
            reason: "streamed tool-call arguments could not be parsed",
            subtype: "stream_truncation",
          },
        }),
      ),
    });

    const step = mockStep();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step,
      runId: testRunId,
    });

    // The orchestrator emits `conversation/degraded` in a dedicated step
    // after the persist step — same pattern as `conversation/errored` in
    // `onFailure`.
    expect(step.run).toHaveBeenCalledWith("emit-conversation-degraded", expect.any(Function));
    expect(deps.publisher.send).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "conversation/degraded",
        data: {
          conversationId: "conv-1",
          runId: testRunId,
          triggerInboundId: "inbound-1",
          subtype: "stream_truncation",
          reason: "streamed tool-call arguments could not be parsed",
        },
      }),
    );
  });

  it("emits conversation/degraded with subtype: stuck_loop for the Class D consecutive trip", async () => {
    const deps = mockDeps({
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          iterations: 3,
          degraded: { reason: "stuck_loop", subtype: "stuck_loop" },
        }),
      ),
    });

    const step = mockStep();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step,
      runId: testRunId,
    });

    expect(step.run).toHaveBeenCalledWith("emit-conversation-degraded", expect.any(Function));
    expect(deps.publisher.send).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "conversation/degraded",
        data: {
          conversationId: "conv-1",
          runId: testRunId,
          triggerInboundId: "inbound-1",
          subtype: "stuck_loop",
          reason: "stuck_loop",
        },
      }),
    );
  });

  it("emits conversation/degraded with subtype: stuck_loop_cumulative for the Class D cumulative trip", async () => {
    const deps = mockDeps({
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          iterations: 9,
          degraded: { reason: "stuck_loop", subtype: "stuck_loop_cumulative" },
        }),
      ),
    });

    const step = mockStep();
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step,
      runId: testRunId,
    });

    expect(step.run).toHaveBeenCalledWith("emit-conversation-degraded", expect.any(Function));
    expect(deps.publisher.send).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "conversation/degraded",
        data: {
          conversationId: "conv-1",
          runId: testRunId,
          triggerInboundId: "inbound-1",
          subtype: "stuck_loop_cumulative",
          reason: "stuck_loop",
        },
      }),
    );
  });

  it("preserves successful intermediate iterations and appends the synthesized apology", async () => {
    const synthesisProvider = mockProvider({
      chat: vi.fn().mockResolvedValue({
        content: [
          {
            type: "text",
            text: "I made progress on the first step but the second attempt produced an empty response. Try again.",
          },
        ],
        stopReason: "end_turn",
        model: "mock-model",
        usage: { inputTokens: 80, outputTokens: 24 },
      }),
    });
    const successfulToolRound = [
      {
        role: "assistant" as const,
        content: [{ type: "tool_use" as const, id: "t1", name: "echo", input: {} }],
      },
      {
        role: "user" as const,
        content: [{ type: "tool_result" as const, toolUseId: "t1", content: "ok" }],
      },
    ];
    const deps = mockDeps({
      resolveProvider: mockResolver(synthesisProvider),
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          // The successful tool round IS persisted; the apology is appended.
          // The failing iteration's assistant content is already excluded
          // upstream by the loop.
          newMessages: successfulToolRound,
          iterations: 3,
          degraded: { reason: "model returned an empty turn", subtype: "empty_end_turn" },
        }),
      ),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.agentStore.insertMessages).toHaveBeenCalledTimes(1);
    const persistCall = vi.mocked(deps.agentStore.insertMessages).mock.calls[0];
    const persistArgs = expectDefined(persistCall, "persist call")[1] as {
      messages: ReadonlyArray<unknown>;
    };
    expect(persistArgs.messages).toHaveLength(3);
    // Successful tool_use + tool_result preserved.
    expect(persistArgs.messages[0]).toEqual(successfulToolRound[0]);
    expect(persistArgs.messages[1]).toEqual(successfulToolRound[1]);
    // Final assistant is the synthesized apology.
    expect(persistArgs.messages[2]).toEqual({
      role: "assistant",
      content: [
        {
          type: "text",
          text: "I made progress on the first step but the second attempt produced an empty response. Try again.",
        },
      ],
    });
  });

  it("still emits response/ready on the degraded path so downstream consumers run", async () => {
    const deps = mockDeps({
      runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          degraded: { reason: "model refused the request", subtype: "refusal" },
        }),
      ),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // response/ready still fires — degraded is an event, not a status,
    // and downstream consumers (Observer extraction, metrics) still want
    // to see the turn closed out.
    expect(deps.publisher.send).toHaveBeenCalledWith(
      expect.objectContaining({ name: "response/ready" }),
    );
  });

  // Retry policy of the injected durable-step wrapper, per step kind. The
  // wrapper is captured through the loop's `stepRun` param and probed
  // directly: mockStep's passthrough runs the wrapper body, so the
  // rejection type IS what Inngest would see.
  describe("stepRun wrapper retry policy", () => {
    async function captureStepRun(agentStore?: AgentStore): Promise<StepRunner> {
      let captured: StepRunner | undefined;
      const deps = mockDeps({
        ...(agentStore !== undefined && { agentStore }),
        runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>(async (params) => {
          captured = params.stepRun;
          return finishedLoop({
            text: "ok",
            newMessages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }],
          });
        }),
      });
      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });
      return expectDefined(captured, "captured stepRun");
    }

    it("gives tool-iter steps no retries — every handler error becomes NonRetriableError", async () => {
      // A failed tool handler is the model's feedback channel: the agent
      // loop converts the rejection to an is_error tool_result and the
      // model re-decides — THAT is the retry mechanism. Blind step retries
      // would re-run the identical failure (Zod validation, edit_file
      // mismatch, provider outage) through the backoff schedule before
      // the model ever sees the error.
      const stepRun = await captureStepRun();
      const boom = new Error("old_string not found in notes/meeting.md");
      let caught: unknown;
      try {
        await stepRun("tool-iter1-0", () => Promise.reject(boom));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(NonRetriableError);
      expect((caught as NonRetriableError).cause).toBe(boom);
    });

    it("keeps step retries for transient errors on llm-iter steps", async () => {
      const stepRun = await captureStepRun();
      const transient = new Error("socket hang up");
      let caught: unknown;
      try {
        await stepRun("llm-iter1", () => Promise.reject(transient));
      } catch (err) {
        caught = err;
      }
      // Rethrown untranslated — Inngest's per-step retries own it.
      expect(caught).toBe(transient);
    });

    it("translates deterministic provider 4xx on llm-iter steps to NonRetriableError", async () => {
      // A batch of two: the turn's cursor is its last inbound, not the trigger.
      const stepRun = await captureStepRun(
        mockAgentStore(
          inbound([
            { id: "inbound-1", content: "hello", source: "user" },
            { id: "inbound-2", content: "and this", source: "user" },
          ]),
        ),
      );
      const badRequest = Object.assign(new Error("Bad Request"), { status: 400 });
      let caught: unknown;
      try {
        await stepRun("llm-iter1", () => Promise.reject(badRequest));
      } catch (err) {
        caught = err;
      }
      assertInstanceOf(caught, NonRetriableError);
      expect(failureCause(caught)).toEqual({
        refusal: { status: 400, step: "llm-iter1", cursor: "inbound-2" },
        cause: badRequest,
      });
    });
  });

  describe("stream delivery failures", () => {
    const deliveryFailed: StreamDeliveryError = {
      failures: [{ sessionId: "session-tg", reason: "telegram: chat not found" }],
    };

    async function runTurn(deps: HandleMessageDeps): Promise<unknown> {
      return invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
    }

    it("keeps a deterministic loop error non-retriable when the abort fails", async () => {
      const badRequest = Object.assign(new Error("Bad Request"), { status: 400 });
      const handle = mockDeliveryHandle({ abort: vi.fn().mockResolvedValue(err(deliveryFailed)) });
      const deps = mockDeps({
        deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
        runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockRejectedValue(badRequest),
      });

      const caught = await runTurn(deps);

      expect(handle.abort).toHaveBeenCalledWith("Bad Request");
      assertInstanceOf(caught, NonRetriableError);
      expect(caught.cause).toBe(badRequest);
    });

    it("rethrows a retriable loop error as itself when the abort fails", async () => {
      const transient = new Error("socket hang up");
      const handle = mockDeliveryHandle({ abort: vi.fn().mockResolvedValue(err(deliveryFailed)) });
      const deps = mockDeps({
        deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
        runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>().mockRejectedValue(transient),
      });

      expect(await runTurn(deps)).toBe(transient);
    });

    it("owes the reply to a session whose stream failed at finish, and sends it in a step", async () => {
      // An append-only stream shows nothing before its finish, so the session
      // gets the reply through its own delivery row.
      const handle = mockDeliveryHandle({
        streamCoverage: vi
          .fn()
          .mockReturnValue([{ sessionId: "session-tg", carried: true, mediaSent: [] }]),
        finish: vi.fn().mockResolvedValue(err(deliveryFailed)),
      });
      const deliveries = fakeReplyDeliveries();
      const router = mockDeliveryRouter({
        prepare: vi.fn().mockResolvedValue(handle),
        resolveReplyTargets: vi
          .fn()
          .mockResolvedValue([{ sessionId: "session-tg", voice: false, batch: true }]),
      });
      const deps = mockDeps({
        deliveryRouter: router,
        transportStore: mockTransportStore(deliveries.store),
      });
      const step = mockStep();

      const caught = await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step,
        runId: testRunId,
      }).then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(caught).toBeUndefined();
      expect(handle.abort).not.toHaveBeenCalled();
      expect(router.sendToSession).toHaveBeenCalledExactlyOnceWith(
        "session-tg",
        { kind: "text", content: "Hello from assistant" },
        { messageId: "msg-1" },
      );
      expect(deliveries.rows.map(({ status }) => status)).toEqual(["delivered"]);
      const stepIds = step.run.mock.calls.map((call) => String(call[0]));
      expect(stepIds.indexOf("close-stream")).toBeGreaterThan(-1);
      expect(stepIds.indexOf("deliver-reply-0")).toBeGreaterThan(
        stepIds.indexOf("persist-new-messages"),
      );
    });

    it("fails the streaming step when a push fails, so its retry reopens the streams", async () => {
      let pushOutcome: unknown;
      const handle = mockDeliveryHandle({ push: vi.fn().mockResolvedValue(err(deliveryFailed)) });
      const deps = mockDeps({
        deliveryRouter: mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(handle) }),
        runStreamingAgentLoop: vi.fn<typeof runStreamingAgentLoop>(async (params) => {
          pushOutcome = await params.onEvent({ type: "text_delta", text: "hi" }).then(
            () => "resolved",
            (e: unknown) => e,
          );
          throw pushOutcome;
        }),
      });

      const failed = await runTurn(deps);
      expect(pushOutcome).toEqual(new Error("stream delivery failed: telegram: chat not found"));
      expect(failed).toBe(pushOutcome);
    });
  });
});

describe("durable conversation summaries", () => {
  /** `n` alternating messages carrying the ids the loader aligns against. */
  function rows(n: number): TranscriptRow[] {
    return Array.from({ length: n }, (_, i) => ({
      id: `m${i + 1}`,
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `turn ${i + 1}`,
      transcriptHead: null,
    }));
  }

  /** The turn's row is `id`, which the history must hold for the turn context to lead it. */
  function turnRow(id: string) {
    return vi.fn().mockResolvedValue({ id, createdAt: MOCK_MESSAGE_CREATED_AT });
  }

  /**
   * Deps whose compaction pipeline reaches Strategy 2: the fast path is off
   * (`getLastTokens` past the threshold), the count reports above 80% of the
   * 450_000 compaction budget, and the history is longer than the retain
   * window.
   */
  function summarizingDeps(
    overrides: { messages?: ReturnType<typeof rows>; text?: string; stopReason?: StopReason } = {},
  ) {
    const chat = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: overrides.text ?? "the earlier discussion" }],
      stopReason: overrides.stopReason ?? "end_turn",
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    const deps = mockDeps({
      resolveProvider: mockResolver(
        mockProvider({ countTokens: vi.fn().mockResolvedValue(800_000), chat }),
      ),
      agentStore: mockAgentStore({
        getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 800_000, outputTokens: 2_000 }),
        listMessages: vi.fn().mockResolvedValue(overrides.messages ?? rows(8)),
        // The last user row of rows(7) and rows(8).
        findUserMessage: turnRow("m7"),
      }),
    });
    return { deps, chat };
  }

  it("stores the summary Strategy 2 produced, keyed to the last covered message", async () => {
    const { deps } = summarizingDeps();

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    // 8 messages, 6 retained → the first 2 collapse, so the cutoff is m2.
    expect(deps.agentStore.insertOrRecoverSummary).toHaveBeenCalledWith(expect.anything(), {
      conversationId: "conv-1",
      summary: "the earlier discussion",
      throughMessageId: "m2",
      messagesSummarized: 2,
      model: "claude-sonnet-4-6",
      source: "turn",
    });
  });

  it("stores nothing when the turn stays under the summarization threshold", async () => {
    const deps = mockDeps({
      resolveProvider: mockResolver(
        mockProvider({ countTokens: vi.fn().mockResolvedValue(1_000) }),
      ),
      agentStore: mockAgentStore({
        getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 1_000, outputTokens: 100 }),
        listMessages: vi.fn().mockResolvedValue(rows(8)),
        findUserMessage: turnRow("m7"),
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.agentStore.insertOrRecoverSummary).not.toHaveBeenCalled();
  });

  it("uses a capped summary for the turn but does not store it", async () => {
    // The text is still the best context available for this turn; what must not
    // happen is it becoming the permanent stand-in for a span later turns stop
    // loading, since nothing ever re-derives a stored summary.
    const { deps } = summarizingDeps({ stopReason: "max_tokens" });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.agentStore.insertOrRecoverSummary).not.toHaveBeenCalled();
    const loopCalls = vi.mocked(deps.runStreamingAgentLoop).mock.calls;
    const loopMessages = expectDefined(loopCalls[0], "agent loop call")[0].transcript.messages;
    expect(loopMessages[0]?.content).toContain("the earlier discussion");
  });

  it("stores nothing when the summarization model returns no text", async () => {
    // `summarizePrefix` reports 0 summarized for an empty summary and leaves
    // the messages alone; the persist step reads the same signal, so an empty
    // summary never reaches the table.
    const { deps } = summarizingDeps({ text: "   " });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.agentStore.insertOrRecoverSummary).not.toHaveBeenCalled();
  });

  it("sends the stored summary to the loop in place of the span it covers", async () => {
    const deps = mockDeps({
      agentStore: mockAgentStore({
        getLatestSummary: vi.fn().mockResolvedValue({
          id: "sum-1",
          conversationId: "conv-1",
          summary: "everything before this",
          throughMessageId: "m4",
          messagesSummarized: 4,
          model: "claude-haiku-4-5",
          source: "turn",
          createdAt: new Date(),
        }),
        getHistoryAfter: vi
          .fn()
          .mockResolvedValue([{ id: "m5", role: "user", content: "and then" }]),
        findUserMessage: turnRow("m5"),
      }),
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.agentStore.getHistoryAfter).toHaveBeenCalledWith(expect.anything(), "conv-1", "m4");
    const loopCalls = vi.mocked(deps.runStreamingAgentLoop).mock.calls;
    const messages = expectDefined(loopCalls[0], "agent loop call")[0].transcript.messages;
    expect(messages[0]?.content).toContain("everything before this");
    // The covered span is gone — only the summary and what followed remain.
    expect(deps.agentStore.listMessages).not.toHaveBeenCalled();
  });

  it("delivers the turn when the summary write fails", async () => {
    // The write is a cache fill sitting between compaction and the loop. AGENTS.md
    // requires a test for any catch that degrades into a return value; this is it.
    const { deps } = summarizingDeps();
    vi.mocked(deps.agentStore.insertOrRecoverSummary).mockRejectedValue(
      new Error("conversation_summaries insert failed"),
    );

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.agentStore.insertOrRecoverSummary).toHaveBeenCalled();
    // The reply still happens — the failure cost the cache, not the turn.
    expect(deps.runStreamingAgentLoop).toHaveBeenCalled();
  });

  it("never bills a summarization call for a span holding only the previous summary", async () => {
    // Six rows since the last compaction: with the summary prepended the array
    // is 7 long, so the split covers the synthetic entry alone. Summarizing that
    // buys a summary of a summary and advances no cutoff, so the pipeline
    // refuses it before the model call rather than discarding the result after.
    const { deps, chat } = summarizingDeps();
    vi.mocked(deps.agentStore.getLatestSummary).mockResolvedValue({
      id: "sum-1",
      conversationId: "conv-1",
      summary: "earlier",
      throughMessageId: "m0",
      messagesSummarized: 3,
      model: "claude-haiku-4-5",
      source: "turn",
      createdAt: new Date(),
    });
    vi.mocked(deps.agentStore.getHistoryAfter).mockResolvedValue(rows(6));
    vi.mocked(deps.agentStore.findUserMessage).mockResolvedValue({
      id: "m5",
      createdAt: MOCK_MESSAGE_CREATED_AT,
    });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(chat).not.toHaveBeenCalled();
    expect(deps.agentStore.insertOrRecoverSummary).not.toHaveBeenCalled();
  });

  it("still summarizes a single oversized message outside the retain window", async () => {
    // 7 rows with no stored summary splits at 1. That lone entry is a real
    // message — the case Strategy 2 exists for, since it is only reachable at
    // 80% of budget when the message is enormous. Refusing it would hand the
    // turn to lossy truncation instead.
    const { deps, chat } = summarizingDeps({ messages: rows(7) });

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(chat).toHaveBeenCalled();
    expect(deps.agentStore.insertOrRecoverSummary).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ messagesSummarized: 1, throughMessageId: "m1" }),
    );
  });

  it("records the real messages replaced, not the compaction-view entries", async () => {
    // A stored summary plus 8 rows: the split lands at 3, covering the synthetic
    // entry and two real messages. The row must say two.
    const { deps } = summarizingDeps();
    vi.mocked(deps.agentStore.getLatestSummary).mockResolvedValue({
      id: "sum-1",
      conversationId: "conv-1",
      summary: "earlier",
      throughMessageId: "m0",
      messagesSummarized: 3,
      model: "claude-haiku-4-5",
      source: "turn",
      createdAt: new Date(),
    });
    vi.mocked(deps.agentStore.getHistoryAfter).mockResolvedValue(rows(8));

    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });

    expect(deps.agentStore.insertOrRecoverSummary).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ messagesSummarized: 2, throughMessageId: "m2" }),
    );
  });

  describe("recalled memories an earlier turn context shows", () => {
    const MEMORY = "keeps nightly backups on the NAS";

    /** `m1` carries a stored turn context showing `MEMORY`, and recall returns it again. */
    function recallingAgain(deps: HandleMessageDeps) {
      vi.mocked(deps.agentStore.listTurnContexts).mockResolvedValue([
        {
          messageId: "m1",
          rendered: `<turn_context>\nCurrent time: earlier\n\n- ${MEMORY}\n</turn_context>\n\n`,
          context: {
            recalledMemories: [MEMORY],
            voiceMode: false,
            channelTypes: [],
            announcedCoreMemoryBlocks: [],
          },
        },
      ]);
      vi.mocked(deps.agentStore.getProfile).mockResolvedValue({
        id: "profile-1",
        userId: null,
        name: "assistant",
        basePrompt: "test",
        model: "claude-sonnet-4-6",
        summarizationModel: null,
        extractionModel: null,
        autoRecall: "always",
        voiceMode: "auto",
        toolSet: [],
        memoryScope: null,
        profileClass: null,
        streamChunkChars: 4000,
        streamEdits: true,
        codingAutoapproveMode: "off",
      });
      vi.mocked(deps.memory.recall).mockResolvedValue({
        memories: [{ type: "world", content: MEMORY }],
      });
    }

    function storedMemories(deps: HandleMessageDeps) {
      const [, stored] = expectDefined(
        vi.mocked(deps.agentStore.insertOrRecoverTurnContext).mock.calls[0],
        "insertOrRecoverTurnContext call",
      );
      expect(stored.messageId).toBe("m7");
      return stored.context.recalledMemories;
    }

    it("shows the memory again once compaction summarizes its only earlier copy away", async () => {
      const { deps } = summarizingDeps();
      recallingAgain(deps);

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      // m1 and m2 collapse into the summary, taking m1's turn context with them.
      expect(deps.agentStore.insertOrRecoverSummary).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ throughMessageId: "m2" }),
      );
      expect(storedMemories(deps)).toEqual([MEMORY]);
    });

    it("leaves the memory out while the earlier turn context is still in the transcript", async () => {
      const deps = mockDeps({
        resolveProvider: mockResolver(
          mockProvider({ countTokens: vi.fn().mockResolvedValue(1_000) }),
        ),
        agentStore: mockAgentStore({
          getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 1_000, outputTokens: 100 }),
          listMessages: vi.fn().mockResolvedValue(rows(8)),
          findUserMessage: turnRow("m7"),
        }),
      });
      recallingAgain(deps);

      await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
        event: testEvent,
        step: mockStep(),
        runId: testRunId,
      });

      expect(deps.agentStore.insertOrRecoverSummary).not.toHaveBeenCalled();
      expect(deps.memory.recall).toHaveBeenCalled();
      expect(storedMemories(deps)).toEqual([]);
      // The block leads the turn's row by id, not the history's last message.
      const [, stored] = expectDefined(
        vi.mocked(deps.agentStore.insertOrRecoverTurnContext).mock.calls[0],
        "insertOrRecoverTurnContext call",
      );
      const { messages } = expectDefined(
        vi.mocked(deps.runStreamingAgentLoop).mock.calls[0],
        "agent loop call",
      )[0].transcript;
      expect(messages[6]).toEqual({
        role: "user",
        content: [
          { type: "text", text: stored.rendered },
          { type: "text", text: "turn 7" },
        ],
      });
      expect(messages[7]).toEqual({ role: "assistant", content: "turn 8" });
    });
  });
});
describe("system prompt snapshot", () => {
  const OPENED_AT = new Date("2026-09-25T08:00:00.000Z");
  const thinking = { type: "thinking", thinking: "", signature: "sig" } as const;

  async function run(deps: HandleMessageDeps): Promise<void> {
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step: mockStep(),
      runId: testRunId,
    });
  }

  function loopParams(deps: HandleMessageDeps) {
    return expectDefined(vi.mocked(deps.runStreamingAgentLoop).mock.calls[0], "agent loop call")[0];
  }

  /** The digest of the epoch a turn opened; `undefined` when it continued one. */
  function openedDigest(deps: HandleMessageDeps): string | undefined {
    return vi.mocked(deps.agentStore.insertOrRecoverSystemPromptSnapshot).mock.calls[0]?.[1]
      .configDigest;
  }

  /** The digest a first turn on the default deps stores: the configuration they render. */
  async function defaultDigest(): Promise<string> {
    const deps = mockDeps();
    await run(deps);
    return expectDefined(openedDigest(deps), "snapshot insert");
  }

  function snapshot(overrides: { configDigest: string; historyStart?: string }) {
    return {
      id: "snapshot-0",
      conversationId: "conv-1",
      openedBy: "m1",
      historyStart: "m1",
      rendered: "EPOCH PROMPT",
      createdAt: OPENED_AT,
      ...overrides,
    };
  }

  /** An earlier turn whose reply carries a thinking block, then this turn's row. */
  const HISTORY: (StoredMessage & { id: string })[] = [
    { id: "m1", role: "user", content: "first" },
    { id: "m2", role: "assistant", content: [thinking, { type: "text", text: "reply" }] },
    { id: "msg-1", role: "user", content: "hello" },
  ];

  it("opens an epoch at a conversation's first turn and sends the prompt it stored", async () => {
    const deps = mockDeps({
      promptSource: {
        assemble: vi.fn().mockResolvedValue("FIRST PROMPT"),
        configuration: vi.fn().mockResolvedValue("configuration"),
      },
    });

    await run(deps);

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      {
        conversationId: "conv-1",
        openedBy: "msg-1",
        historyStart: "msg-1",
        rendered: "FIRST PROMPT",
        configDigest: expect.any(String),
        attachmentCutoff: null,
        reason: "first_turn",
      },
    );
    expect(loopParams(deps).transcript.system).toBe("FIRST PROMPT");
  });

  /** A normalized photo of `bytes` (base64 4/3 of it), stored under `path`. */
  function photoRef(path: string, bytes: number) {
    return {
      type: "image_ref",
      path,
      mediaType: "image/jpeg",
      width: 2000,
      height: 1500,
      bytes,
      original: { path: `inbound/${path}`, mediaType: "image/jpeg" },
    } as const;
  }

  /** Three photo turns of 12 MB base64 each, then this turn's text row: 36 MB over a 24 MB budget. */
  const PHOTO_HISTORY: (StoredMessage & { id: string })[] = [
    { id: "m1", role: "user", content: [photoRef("normalized/1.jpg", 9_000_000)] },
    { id: "m2", role: "assistant", content: [thinking, { type: "text", text: "one" }] },
    { id: "m3", role: "user", content: [photoRef("normalized/3.jpg", 9_000_000)] },
    { id: "m4", role: "assistant", content: [thinking, { type: "text", text: "three" }] },
    { id: "m5", role: "user", content: [photoRef("normalized/5.jpg", 9_000_000)] },
    { id: "m6", role: "assistant", content: [{ type: "text", text: "five" }] },
    { id: "msg-1", role: "user", content: "which was best?" },
  ];

  const CUT = "[Image: photo. Sent earlier and no longer attached.]";

  it("renders a turn row holding refs from the row, not from its inbound batch", async () => {
    const read = vi.fn().mockResolvedValue(ok(Buffer.from("pixels")));
    const attachments = mockAttachmentStore({ read });
    const deps = mockDeps({
      attachments,
      attachmentReader: createAttachmentReader(attachments, 24_000_000),
      agentStore: mockAgentStore({
        listMessages: vi.fn().mockResolvedValue([
          {
            id: "msg-1",
            role: "user",
            content: [
              { type: "text", text: "Image 1: normalized/1.jpg", harness: "image_label" },
              photoRef("normalized/1.jpg", 6),
            ],
          },
        ]),
      }),
    });

    await run(deps);

    const [turn] = loopParams(deps).transcript.messages;
    expect(turn?.content).toEqual([
      expect.objectContaining({ type: "text" }),
      { type: "text", text: "Image 1: normalized/1.jpg", harness: "image_label" },
      {
        type: "image",
        source: "base64",
        data: Buffer.from("pixels").toString("base64"),
        mediaType: "image/jpeg",
        width: 2000,
        height: 1500,
      },
    ]);
    expect(read).toHaveBeenCalledWith("normalized/1.jpg");
    expect(attachments.download).not.toHaveBeenCalled();
  });

  it("advances the attachment cutoff past the budget and opens an epoch storing it", async () => {
    const configDigest = await defaultDigest();
    const deps = mockDeps({
      agentStore: mockAgentStore({
        listMessages: vi.fn().mockResolvedValue(PHOTO_HISTORY),
        getLatestSystemPromptSnapshot: vi.fn().mockResolvedValue(snapshot({ configDigest })),
      }),
    });

    await run(deps);

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ openedBy: "msg-1", attachmentCutoff: "m3", reason: "attachments" }),
    );
    const { messages } = loopParams(deps).transcript;
    expect(messages[0]?.content).toEqual([{ type: "text", text: CUT }]);
    expect(messages[2]?.content).toEqual([{ type: "text", text: CUT }]);
    expect(messages[4]?.content).toEqual([expect.objectContaining({ type: "image" })]);
    // The opening turn strips the thinking bound to the epoch before it.
    expect(messages[1]?.content).toEqual([{ type: "text", text: "one" }]);
  });

  it("keeps the epoch's cutoff while the view fits, continuing the epoch", async () => {
    const configDigest = await defaultDigest();
    const deps = mockDeps({
      agentStore: mockAgentStore({
        listMessages: vi.fn().mockResolvedValue(PHOTO_HISTORY),
        getLatestSystemPromptSnapshot: vi
          .fn()
          .mockResolvedValue({ ...snapshot({ configDigest }), attachmentCutoff: "m3" }),
      }),
    });

    await run(deps);

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).not.toHaveBeenCalled();
    const { messages } = loopParams(deps).transcript;
    expect(messages[0]?.content).toEqual([{ type: "text", text: CUT }]);
    expect(messages[2]?.content).toEqual([{ type: "text", text: CUT }]);
    expect(messages[3]?.content).toEqual([thinking, { type: "text", text: "three" }]);
  });

  it("continues the epoch: sends its prompt and keeps the thinking after its opening row", async () => {
    const configDigest = await defaultDigest();
    const deps = mockDeps({
      promptSource: {
        // Core memory changed since the epoch opened; its configuration didn't.
        assemble: vi.fn().mockResolvedValue("PROMPT WITH NEW CORE MEMORY"),
        configuration: vi.fn().mockResolvedValue("configuration"),
      },
      agentStore: mockAgentStore({
        listMessages: vi.fn().mockResolvedValue(HISTORY),
        getLatestSystemPromptSnapshot: vi.fn().mockResolvedValue(snapshot({ configDigest })),
      }),
    });

    await run(deps);

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).not.toHaveBeenCalled();
    const { system: systemPrompt, messages } = loopParams(deps).transcript;
    expect(systemPrompt).toBe("EPOCH PROMPT");
    expect(messages[1]).toEqual({
      role: "assistant",
      content: [thinking, { type: "text", text: "reply" }],
    });
  });

  /** The stored turn context leading m1, which announced `identity`. */
  /** `identity` changed a minute into the epoch, to this version. */
  const IDENTITY_CHANGED_AT = new Date(OPENED_AT.getTime() + 60_000);

  /** The stored turn context leading m1, which announced `identity` as it was at `version`. */
  function m1Announced(version: Date) {
    return {
      messageId: "m1",
      rendered: "<turn_context>\nm1 announced identity\n</turn_context>\n\n",
      context: {
        recalledMemories: [],
        voiceMode: false,
        channelTypes: [],
        announcedCoreMemoryBlocks: [
          { profileClass: null, key: "identity", updatedAt: version.toISOString() },
        ],
      },
    };
  }

  /** `identity` changed since the epoch opened; m1's context announced that version if `announced`. */
  function identityChanged(configDigest: string, announced: boolean) {
    return {
      getLatestSystemPromptSnapshot: vi.fn().mockResolvedValue(snapshot({ configDigest })),
      getCoreMemoryBlocks: vi
        .fn()
        .mockResolvedValue([{ profileClass: null, key: "identity", content: "Home: Lisbon" }]),
      getCoreMemoryUpdateTimes: vi
        .fn()
        .mockResolvedValue([
          { profileClass: null, key: "identity", updatedAt: IDENTITY_CHANGED_AT },
        ]),
      listTurnContexts: vi
        .fn()
        .mockResolvedValue(announced ? [m1Announced(IDENTITY_CHANGED_AT)] : []),
    };
  }

  it("announces a change written while the turn announcing the block's earlier version ran", async () => {
    // m1 announced `identity` as it was a minute into the epoch; another
    // conversation wrote it again at two minutes, before m1's context was stored.
    const configDigest = await defaultDigest();
    const deps = mockDeps({
      agentStore: mockAgentStore({
        listMessages: vi.fn().mockResolvedValue(HISTORY),
        getLatestSystemPromptSnapshot: vi.fn().mockResolvedValue(snapshot({ configDigest })),
        getCoreMemoryBlocks: vi
          .fn()
          .mockResolvedValue([{ profileClass: null, key: "identity", content: "Home: Porto" }]),
        getCoreMemoryUpdateTimes: vi.fn().mockResolvedValue([
          {
            profileClass: null,
            key: "identity",
            updatedAt: new Date(OPENED_AT.getTime() + 120_000),
          },
        ]),
        listTurnContexts: vi.fn().mockResolvedValue([m1Announced(IDENTITY_CHANGED_AT)]),
      }),
    });

    await run(deps);

    expect(turnContextSent(deps)).toContain("## identity\nHome: Porto");
  });

  it("announces a core-memory change once, in the next turn context, with its content", async () => {
    const configDigest = await defaultDigest();
    const next = mockDeps({
      agentStore: mockAgentStore({
        listMessages: vi.fn().mockResolvedValue(HISTORY),
        ...identityChanged(configDigest, false),
      }),
    });

    await run(next);

    expect(turnContextSent(next)).toContain("<core_memory_updates");
    expect(turnContextSent(next)).toContain("## identity\nHome: Lisbon");
    // Recorded with the version it shows.
    expect(next.agentStore.insertOrRecoverTurnContext).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        context: expect.objectContaining({
          announcedCoreMemoryBlocks: [
            { profileClass: null, key: "identity", updatedAt: IDENTITY_CHANGED_AT.toISOString() },
          ],
        }),
      }),
    );

    // m1's context, still in the transcript, announced this version.
    const after = mockDeps({
      agentStore: mockAgentStore({
        listMessages: vi.fn().mockResolvedValue(HISTORY),
        ...identityChanged(configDigest, true),
      }),
    });
    await run(after);
    expect(turnContextSent(after)).not.toContain("<core_memory_updates");
  });

  it("counts the delivery channels and every candidate announcement in compaction", async () => {
    // The final block announces nothing (m1 still shows the change), but the
    // count compaction runs includes the change, so it bounds what is sent.
    const configDigest = await defaultDigest();
    const countTokens = vi.fn().mockResolvedValue(1_000);
    const deps = mockDeps({
      resolveProvider: mockResolver(mockProvider({ countTokens })),
      transportStore: mockTransportStore({
        getActiveChannelTypes: vi.fn().mockResolvedValue(["telegram"]),
      }),
      agentStore: mockAgentStore({
        getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 800_000, outputTokens: 2_000 }),
        listMessages: vi.fn().mockResolvedValue(HISTORY),
        ...identityChanged(configDigest, true),
      }),
    });

    await run(deps);

    const [counted] = expectDefined(countTokens.mock.calls[0], "count-tokens call");
    const countedTurn = JSON.stringify(counted.messages.at(-1));
    expect(countedTurn).toContain("Home: Lisbon");
    expect(countedTurn).toContain("Delivery channels: telegram");
    expect(turnContextSent(deps)).not.toContain("<core_memory_updates");
    expect(turnContextSent(deps)).toContain("Delivery channels: telegram");
  });

  it("strips the thinking before the turn when the epoch's opening row is not in its history", async () => {
    // A concurrent turn opened the epoch after this turn's history was loaded.
    const configDigest = await defaultDigest();
    const deps = mockDeps({
      agentStore: mockAgentStore({
        listMessages: vi.fn().mockResolvedValue(HISTORY),
        getLatestSystemPromptSnapshot: vi
          .fn()
          .mockResolvedValue({ ...snapshot({ configDigest }), openedBy: "m-concurrent" }),
      }),
    });

    await run(deps);

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).not.toHaveBeenCalled();
    const { system: systemPrompt, messages } = loopParams(deps).transcript;
    expect(systemPrompt).toBe("EPOCH PROMPT");
    expect(messages[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "reply" }] });
  });

  it("opens an epoch at a new user's first core-memory write, ending onboarding", async () => {
    const promptSource = new DefaultPromptSource();
    const first = mockDeps({ promptSource });
    await run(first);
    const [, opened] = expectDefined(
      vi.mocked(first.agentStore.insertOrRecoverSystemPromptSnapshot).mock.calls[0],
      "first epoch",
    );
    expect(opened.rendered).toContain("You don't know your user yet.");

    // Turn 1 saved `identity`.
    const next = mockDeps({
      promptSource,
      agentStore: mockAgentStore({
        listMessages: vi.fn().mockResolvedValue(HISTORY),
        getLatestSystemPromptSnapshot: vi.fn().mockResolvedValue({
          ...snapshot({ configDigest: opened.configDigest }),
          rendered: opened.rendered,
        }),
        getCoreMemoryBlocks: vi
          .fn()
          .mockResolvedValue([{ profileClass: null, key: "identity", content: "Name: Sam" }]),
      }),
    });
    await run(next);

    expect(next.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ openedBy: "msg-1", reason: "configuration" }),
    );
    expect(loopParams(next).transcript.system).toContain("## identity\nName: Sam");
    expect(loopParams(next).transcript.system).not.toContain("You don't know your user yet.");
  });

  it("names the delivery channels in the turn context", async () => {
    const deps = mockDeps({
      transportStore: mockTransportStore({
        getActiveChannelTypes: vi.fn().mockResolvedValue(["telegram", "web"]),
      }),
    });

    await run(deps);

    expect(turnContextSent(deps)).toContain("Delivery channels: telegram, web\n");
  });

  it("opens an epoch when the configuration changes, stripping the thinking before the turn", async () => {
    const deps = mockDeps({
      agentStore: mockAgentStore({
        listMessages: vi.fn().mockResolvedValue(HISTORY),
        getLatestSystemPromptSnapshot: vi
          .fn()
          .mockResolvedValue(snapshot({ configDigest: "a rule has changed since" })),
      }),
    });

    await run(deps);

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ openedBy: "msg-1", historyStart: "m1", reason: "configuration" }),
    );
    const { system: systemPrompt, messages } = loopParams(deps).transcript;
    expect(systemPrompt).toBe("system prompt");
    expect(messages[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "reply" }] });
  });

  it("opens one epoch when a tool's durability changes, and continues it after", async () => {
    // `read_file` offered without `durable`, then with it.
    const nonDurableReadFile = R.omit(readFile, ["durable"]);
    const profile = expectDefined(
      await mockAgentStore().getProfile(FAKE_TX, "profile-1"),
      "default profile",
    );

    /** The digest a turn over `spec` stores, continuing from `current`; `undefined` if it opened none. */
    async function turnOver(
      spec: ToolSpec,
      current: string | undefined,
    ): Promise<string | undefined> {
      const tools = new ToolRegistry();
      tools.register(spec);
      const deps = mockDeps({
        tools,
        agentStore: mockAgentStore({
          getProfile: vi.fn().mockResolvedValue({ ...profile, toolSet: ["*"] }),
          listMessages: vi.fn().mockResolvedValue(HISTORY),
          getLatestSystemPromptSnapshot: vi
            .fn()
            .mockResolvedValue(
              current === undefined ? undefined : snapshot({ configDigest: current }),
            ),
        }),
      });
      await run(deps);
      expect(loopParams(deps).tools.get("read_file")).toBeDefined();
      return openedDigest(deps);
    }

    const nonDurable = expectDefined(await turnOver(nonDurableReadFile, undefined), "first epoch");
    const durable = expectDefined(await turnOver(readFile, nonDurable), "epoch on the flip");

    expect(durable).not.toBe(nonDurable);
    expect(await turnOver(readFile, durable)).toBeUndefined();
  });

  it("opens an epoch when the history starts from a summary the epoch didn't", async () => {
    // `/compact` stored a summary through m2 between turns.
    const configDigest = await defaultDigest();
    const deps = mockDeps({
      agentStore: mockAgentStore({
        getLatestSummary: vi.fn().mockResolvedValue({
          id: "sum-1",
          conversationId: "conv-1",
          summary: "everything before this",
          throughMessageId: "m2",
          messagesSummarized: 2,
          model: "claude-haiku-4-5",
          source: "manual",
          createdAt: new Date(),
        }),
        getHistoryAfter: vi.fn().mockResolvedValue([
          { id: "m3", role: "user", content: "later" },
          { id: "m4", role: "assistant", content: [thinking, { type: "text", text: "kept" }] },
          { id: "msg-1", role: "user", content: "hello" },
        ]),
        getLatestSystemPromptSnapshot: vi.fn().mockResolvedValue(snapshot({ configDigest })),
      }),
    });

    await run(deps);

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ openedBy: "msg-1", historyStart: "m3", reason: "summary" }),
    );
    expect(loopParams(deps).transcript.messages[2]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "kept" }],
    });
  });

  describe("compaction", () => {
    /** What the provider answers compaction: a count, then the summary call's reply. */
    interface Compaction {
      tokens: number;
      summary: string;
      stopReason: StopReason;
    }

    /** A count that reaches Strategy 2, and a summary the turn stores. */
    const SUMMARIZED: Compaction = {
      tokens: 800_000,
      summary: "the earlier discussion",
      stopReason: "end_turn",
    };

    /** Eight messages, the turn's row m7, and compaction answered by `compaction`. */
    function summarizingDeps(configDigest: string, compaction: Compaction) {
      const { tokens, summary, stopReason } = compaction;
      const rows: (Message & { id: string })[] = Array.from({ length: 8 }, (_, i) =>
        i % 2 === 0
          ? { id: `m${i + 1}`, role: "user", content: `turn ${i + 1}` }
          : {
              id: `m${i + 1}`,
              role: "assistant",
              content: [thinking, { type: "text", text: `turn ${i + 1}` }],
            },
      );
      return mockDeps({
        resolveProvider: mockResolver(
          mockProvider({
            countTokens: vi.fn().mockResolvedValue(tokens),
            chat: vi.fn().mockResolvedValue({
              content: [{ type: "text", text: summary }],
              stopReason,
              model: "mock-model",
              usage: { inputTokens: 10, outputTokens: 5 },
            }),
          }),
        ),
        agentStore: mockAgentStore({
          getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 800_000, outputTokens: 2_000 }),
          listMessages: vi.fn().mockResolvedValue(rows),
          findUserMessage: vi
            .fn()
            .mockResolvedValue({ id: "m7", createdAt: MOCK_MESSAGE_CREATED_AT }),
          getLatestSystemPromptSnapshot: vi.fn().mockResolvedValue(snapshot({ configDigest })),
        }),
      });
    }

    it("opens an epoch at a turn whose compaction stored a summary, starting after its cutoff", async () => {
      const deps = summarizingDeps(await defaultDigest(), SUMMARIZED);

      await run(deps);

      // 8 messages, 6 retained: the summary covers m1 and m2.
      expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ openedBy: "m7", historyStart: "m3", reason: "summary" }),
      );
      // The retained turns before m7 replay without the thinking bound to the
      // old prefix; m8, after it, keeps its own.
      const { messages } = loopParams(deps).transcript;
      expect(JSON.stringify(messages.slice(0, -2))).not.toContain('"thinking"');
      expect(messages.at(-1)?.content).toEqual([thinking, { type: "text", text: "turn 8" }]);
    });

    it.each([
      {
        turn: "continues its epoch",
        digest: async () => defaultDigest(),
        system: "EPOCH PROMPT",
        thinking: true,
      },
      {
        turn: "opens an epoch for its configuration",
        digest: async () => "a rule has changed since",
        system: "system prompt",
        thinking: false,
      },
    ])(
      "sends the summarization fork the prompt the view is counted with, tool calls disabled, and thinking only when the turn $turn",
      async ({ digest, system, thinking: keepsThinking }) => {
        const deps = summarizingDeps(await digest(), SUMMARIZED);

        await run(deps);

        // The summary covers m1 and m2, whose thinking is bound to the epoch
        // m1 opened.
        const { provider } = await deps.resolveProvider("claude-sonnet-4-6");
        const fork = expectDefined(vi.mocked(provider.chat).mock.calls[0], "summarization call")[0];
        expect(fork).toMatchObject({ system, toolChoice: "none" });
        expect(fork.messages[1]).toEqual({
          role: "assistant",
          content: keepsThinking
            ? [thinking, { type: "text", text: "turn 2" }]
            : [{ type: "text", text: "turn 2" }],
        });
      },
    );

    it("opens an epoch rather than announce again a change its unstored summary took out of view", async () => {
      // m1's context announced `identity`; this turn's summary, cut at its
      // output cap and not stored, replaces m1, so the request no longer shows it.
      const configDigest = await defaultDigest();
      const deps = summarizingDeps(configDigest, { ...SUMMARIZED, stopReason: "max_tokens" });
      Object.assign(deps.agentStore, identityChanged(configDigest, true));

      await run(deps);

      // The snapshot the turn opens shows core memory as it is.
      expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ reason: "compaction" }),
      );
      const [, stored] = expectDefined(
        vi.mocked(deps.agentStore.insertOrRecoverTurnContext).mock.calls[0],
        "stored turn context",
      );
      expect(stored.rendered).not.toContain("<core_memory_updates");
    });

    it.each([
      {
        name: "unstored summary",
        stopReason: "max_tokens" as const,
        text: "the earlier discussion",
        tokens: 800_000,
      },
      // No summary text, and a count past the truncation threshold.
      { name: "truncation", stopReason: "end_turn" as const, text: "", tokens: 990_000 },
    ])(
      "opens a compaction epoch at a turn whose $name rewrote its view",
      async ({ stopReason, text, tokens }) => {
        const deps = summarizingDeps(await defaultDigest(), { tokens, summary: text, stopReason });

        await run(deps);

        expect(deps.agentStore.insertOrRecoverSummary).not.toHaveBeenCalled();
        expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ openedBy: "m7", historyStart: "m1", reason: "compaction" }),
        );
        // The turns kept before m7 replay without the thinking bound to the
        // prefix the rewrite changed; m8, after it, keeps its own.
        const { messages, system: systemPrompt } = loopParams(deps).transcript;
        expect(systemPrompt).not.toBe("EPOCH PROMPT");
        expect(JSON.stringify(messages.slice(0, -2))).not.toContain('"thinking"');
        expect(messages.at(-1)?.content).toEqual([thinking, { type: "text", text: "turn 8" }]);
      },
    );

    /** A loop whose one request carried a head, and whose reply is the turn's one row. */
    function headedLoop() {
      return vi.fn<typeof runStreamingAgentLoop>().mockResolvedValue(
        finishedLoop({
          text: "reply",
          newMessages: [{ role: "assistant", content: [{ type: "text", text: "reply" }] }],
          requests: {
            base: baseDigest("EPOCH PROMPT", []),
            historyLength: 8,
            sent: [{ length: 8, digest: "f".repeat(64) }],
            diverged: false,
            violatedAt: null,
          },
        }),
      );
    }

    /** The transcript head the turn wrote on its reply. */
    function replyHead(deps: HandleMessageDeps) {
      const [, params] = expectDefined(
        vi.mocked(deps.agentStore.insertMessages).mock.calls[0],
        "insertMessages call",
      );
      return params.messages.at(-1)?.transcriptHead;
    }

    it("heads the reply compacted, from the loaded history's start, when its summary wasn't stored", async () => {
      const deps = summarizingDeps(await defaultDigest(), {
        ...SUMMARIZED,
        stopReason: "max_tokens",
      });
      deps.runStreamingAgentLoop = headedLoop();

      await run(deps);

      expect(replyHead(deps)).toMatchObject({ length: 9, historyStart: "m1", status: "compacted" });
    });

    it("heads the reply intact, from after the summary the turn stored", async () => {
      const deps = summarizingDeps(await defaultDigest(), SUMMARIZED);
      deps.runStreamingAgentLoop = headedLoop();

      await run(deps);

      // The summary covers m1 and m2: the epoch the turn opened, and the
      // view its requests sent, start at m3.
      expect(deps.agentStore.insertOrRecoverSummary).toHaveBeenCalled();
      expect(replyHead(deps)).toMatchObject({ length: 9, historyStart: "m3", status: "intact" });
    });
  });
});

describe("transcript head check", () => {
  // A spy left by a failing test would leak into the rest of the file.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function run(deps: HandleMessageDeps, step: MockStep): Promise<void> {
    await invokeInngestFn<HandleMessageCtx>(createHandleMessage(deps), {
      event: testEvent,
      step,
      runId: testRunId,
    });
  }

  /** A provider whose every streamed request replies `text`. */
  function replying(text: string) {
    return mockResolver(
      mockProvider({
        chatStream: vi.fn(() =>
          scriptedStream(
            [{ type: "text_delta", text }],
            doneFrame("end_turn", { inputTokens: 10, outputTokens: 5 }),
          ),
        ),
      }),
    );
  }

  const FIRST: TranscriptRow = { id: "m1", role: "user", content: "first", transcriptHead: null };
  const TURN: TranscriptRow = { id: "msg-1", role: "user", content: "hello", transcriptHead: null };

  interface FirstTurn {
    /** Its reply as stored, with the head the turn wrote, as row `m2`. */
    reply: TranscriptRow & { transcriptHead: TranscriptHead };
    turnContext: StoredTurnContext;
    epoch: SystemPromptSnapshot;
  }

  /** Turn A, the conversation's first, through the real loop: what it stored. */
  async function firstTurn(): Promise<FirstTurn> {
    const deps = mockDeps({
      resolveProvider: replying("one"),
      runStreamingAgentLoop,
      agentStore: mockAgentStore({
        listMessages: vi.fn().mockResolvedValue([FIRST]),
        findUserMessage: vi
          .fn()
          .mockResolvedValue({ id: "m1", createdAt: MOCK_MESSAGE_CREATED_AT }),
      }),
    });
    await run(deps, mockStep());
    const [, inserted] = expectDefined(
      vi.mocked(deps.agentStore.insertMessages).mock.calls[0],
      "reply insert",
    );
    const reply = expectDefined(inserted.messages[0], "reply row");
    const [, turnContext] = expectDefined(
      vi.mocked(deps.agentStore.insertOrRecoverTurnContext).mock.calls[0],
      "turn context",
    );
    const [, opened] = expectDefined(
      vi.mocked(deps.agentStore.insertOrRecoverSystemPromptSnapshot).mock.calls[0],
      "first epoch",
    );
    return {
      reply: {
        id: "m2",
        role: reply.role,
        content: reply.content,
        transcriptHead: expectDefined(reply.transcriptHead, "reply head"),
      },
      turnContext,
      epoch: { id: "snapshot-1", createdAt: MOCK_SNAPSHOT_CREATED_AT, ...opened },
    };
  }

  /** This turn, after turn A's rows and `between`, in turn A's epoch. */
  function laterTurn(
    a: FirstTurn,
    between: ReadonlyArray<TranscriptRow>,
    overrides: Partial<HandleMessageDeps>,
  ): HandleMessageDeps {
    return mockDeps({
      agentStore: mockAgentStore({
        listMessages: vi.fn().mockResolvedValue([FIRST, a.reply, ...between, TURN]),
        listTurnContexts: vi.fn().mockResolvedValue([a.turnContext]),
        getLatestSystemPromptSnapshot: vi.fn().mockResolvedValue(a.epoch),
      }),
      ...overrides,
    });
  }

  /** Turn A's reply with its stored content changed after its head was written. */
  function editedReply(a: FirstTurn): FirstTurn {
    return { ...a, reply: { ...a.reply, content: [{ type: "text", text: "edited" }] } };
  }

  function loopParams(deps: HandleMessageDeps) {
    return expectDefined(vi.mocked(deps.runStreamingAgentLoop).mock.calls[0], "agent loop call")[0];
  }

  it("continues the epoch when the history still has the stored head", async () => {
    const a = await firstTurn();
    const deps = laterTurn(a, [], {});

    await run(deps, mockStep());

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).not.toHaveBeenCalled();
    expect(loopParams(deps).transcript.system).toBe(a.epoch.rendered);
  });

  it("keeps the check clean on the turn after a rejected attachment", async () => {
    // Turn B's row holds a photo its provider then refused; turn B failed
    // without a reply, so its row follows turn A's head.
    const a = await firstTurn();
    const refused: TranscriptRow = {
      id: "m3",
      role: "user",
      content: [
        { type: "text", text: "Image 1: normalized/b.jpg", harness: "image_label" },
        {
          type: "image_ref",
          path: "normalized/b.jpg",
          mediaType: "image/jpeg",
          width: 10,
          height: 10,
          bytes: 3,
          original: { path: "inbound/b.jpg", mediaType: "image/jpeg" },
        },
      ],
      transcriptHead: null,
    };
    const deps = laterTurn(a, [refused], {
      transportStore: mockTransportStore({
        listRejectedAttachmentOriginals: vi.fn().mockResolvedValue(["inbound/b.jpg"]),
      }),
    });

    await run(deps, mockStep());

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).not.toHaveBeenCalled();
    // The refused photo went out as its placeholder.
    expect(JSON.stringify(loopParams(deps).transcript.messages[2]?.content)).toContain(
      "The model provider refused this file",
    );

    // The same turn after turn A's stored reply changed fails under `throw`.
    const edited = laterTurn(editedReply(a), [refused], {
      transportStore: mockTransportStore({
        listRejectedAttachmentOriginals: vi.fn().mockResolvedValue(["inbound/b.jpg"]),
      }),
    });
    await expect(run(edited, mockStep())).rejects.toThrow(PrefixViolationError);
  });

  it("opens a prefix_violation epoch under reopen, counting and warning once", async () => {
    const add = vi.spyOn(promptPrefixViolations, "add");
    const turnLogger = mock<ReturnType<typeof logger.child>>();
    vi.spyOn(logger, "child").mockReturnValue(turnLogger);
    const deps = laterTurn(editedReply(await firstTurn()), [], { prefixViolation: "reopen" });

    await run(deps, mockStep());

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ openedBy: "msg-1", reason: "prefix_violation" }),
    );
    expect(add.mock.calls).toEqual([[1, { site: "turn" }]]);
    expect(turnLogger.warn).toHaveBeenCalledExactlyOnceWith(
      { site: "turn", firstDivergingMessageId: "m2" },
      expect.stringContaining("transcript head"),
    );
  });

  it("counts nothing when the epoch's insert recovers an earlier attempt's row", async () => {
    const add = vi.spyOn(promptPrefixViolations, "add");
    const deps = laterTurn(editedReply(await firstTurn()), [], { prefixViolation: "reopen" });
    vi.mocked(deps.agentStore.insertOrRecoverSystemPromptSnapshot).mockImplementation(
      async (_tx, params) => ({
        kind: "recovered",
        row: { id: "snapshot-2", createdAt: MOCK_SNAPSHOT_CREATED_AT, ...params },
      }),
    );

    await run(deps, mockStep());

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it("opens a compaction epoch after a compacted head, counting nothing", async () => {
    const add = vi.spyOn(promptPrefixViolations, "add");
    const a = await firstTurn();
    const compacted = {
      ...a,
      reply: {
        ...a.reply,
        transcriptHead: { ...a.reply.transcriptHead, status: "compacted" as const },
      },
    };
    const deps = laterTurn(compacted, [], {});

    await run(deps, mockStep());

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ openedBy: "msg-1", reason: "compaction" }),
    );
    expect(add).not.toHaveBeenCalled();
  });

  it("opens a configuration epoch on the chat turn after a stage turn", async () => {
    const add = vi.spyOn(promptPrefixViolations, "add");
    const a = await firstTurn();
    const stage: TranscriptRow[] = [
      { id: "m3", role: "user", content: "Draft a plan.", transcriptHead: null },
      {
        id: "m4",
        role: "assistant",
        content: [{ type: "text", text: "plan" }],
        transcriptHead: {
          ...a.reply.transcriptHead,
          length: 4,
          base: baseDigest("STAGE PROMPT", []),
        },
      },
    ];
    const deps = laterTurn(a, stage, {});

    await run(deps, mockStep());

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ openedBy: "msg-1", reason: "configuration" }),
    );
    expect(add).not.toHaveBeenCalled();
  });

  it("skips the check for a transcript memoized before heads", async () => {
    // Under `throw`, the edited reply would fail a check with heads.
    const deps = laterTurn(editedReply(await firstTurn()), [], {});
    const loaded = await loadTurnHistory(deps, {
      conversationId: "conv-1",
      turnRow: { kind: "message", id: "msg-1" },
    });

    await run(deps, directStep({ "load-turn-transcript": R.omit(loaded, ["heads"]) }, null));

    expect(deps.agentStore.insertOrRecoverSystemPromptSnapshot).not.toHaveBeenCalled();
  });
});
