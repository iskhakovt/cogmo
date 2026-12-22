import { NonRetriableError, StepError, serializeError } from "inngest";
import { err, ok } from "neverthrow";
import type { Logger } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import type { EventPublisher } from "../../inngest/durable.js";
import {
  anthropicAttachmentLimits,
  openAICompatibleAttachmentLimits,
} from "../../llm/attachment-limits.js";
import { installLiveCatalog } from "../../llm/litellm-data.js";
import { computeBudget, resolveLimits } from "../../llm/models.js";
import type { LlmProvider } from "../../llm/provider.js";
import { MAX_REQUEST_BYTES, MAX_VIEW_BYTES } from "../../llm/request-size.js";
import type { StopReason, ToolDefinition } from "../../llm/types.js";
import { logger } from "../../logger.js";
import { promptPrefixViolations, promptServerMismatches } from "../../metrics.js";
import type { SkillRunner } from "../../skills/runner.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { failedStatement } from "../../test/database-error.js";
import {
  FAKE_TX,
  fakeRunInTx,
  loopResult,
  mockAgentStore,
  mockAttachmentStore,
  mockDeliveryHandle,
  mockDeliveryRouter,
  mockFileWorkspace,
  mockMemoryProvider,
  mockTransportStore,
  TEST_PREFIX_VIOLATION,
} from "../../test/factories.js";
import { captureLogLines } from "../../test/log-lines.js";
import { liveRegisterResult } from "../../test/skills-fixtures.js";
import type { StreamDeliveryError } from "../../transport/delivery-router.js";
import { canonicalKeyOrder } from "../../util/canonical-key-order.js";
import { createAttachmentReader } from "../attachments/attachment-reader.js";
import { compactionPolicy } from "../context.js";
import type { AgentLoopResult, StepRunner, StreamingLoopOutcome } from "../loop.js";
import type { TranscriptRow } from "../store/index.js";
import type { StoredMessage } from "../stored-content.js";
import { defineTool, ToolRegistry } from "../tools.js";
import { baseDigest } from "../transcript-head.js";
import {
  type AgenticStageArgs,
  type AgenticStageDeps,
  runAgenticStage,
} from "./run-agentic-stage.js";
import { stageInboundKey } from "./stage-prompt.js";
import type { PipelineDefinition, Stage } from "./types.js";

const log = logger.child({ component: "test" });

const DEFINITION: PipelineDefinition = {
  name: "plan-then-build",
  trigger: { kind: "command", phrase: "plan then build" },
  stages: [
    {
      id: "draft",
      kind: "agentic",
      instructions: "Draft a plan.",
      tools: ["web_search", "start_pipeline"],
      output: { kind: "text" },
    },
    { id: "build", kind: "agentic", instructions: "Build it." },
  ],
};

function stageArgs(stage: Stage = expectDefined(DEFINITION.stages[0], "draft")): AgenticStageArgs {
  return {
    runId: "run-1",
    stageId: stage.id,
    iteration: 0,
    conversationId: "conv-1",
    definition: DEFINITION,
    stage,
    stageOutputs: {},
    inngestRunId: "inngest-run-1",
  };
}

/** The draft stage's loop result: a plan streamed and persisted, unless overridden. */
function planResult(overrides?: Partial<AgentLoopResult>): AgentLoopResult {
  return loopResult({
    text: "Here is the plan.",
    newMessages: [{ role: "assistant", content: [{ type: "text", text: "Here is the plan." }] }],
    model: "claude-sonnet-4-6",
    streamed: { text: "Here is the plan.", toolUseIds: [] },
    ...overrides,
  });
}

/** A stage loop that finished with {@link planResult}'s result. */
function planLoop(overrides?: Partial<AgentLoopResult>): StreamingLoopOutcome {
  return { kind: "finished", result: planResult(overrides) };
}

/** History rows written before heads: none carries one. */
function unheaded(rows: ReadonlyArray<StoredMessage & { id: string }>): TranscriptRow[] {
  return rows.map((row) => ({ ...row, transcriptHead: null }));
}

function toolNamed(name: string) {
  return defineTool({
    retry: "safe",
    name,
    description: name,
    schema: z.object({}),
    handler: async () => ok("ok"),
  });
}

/** Step runners that execute bodies inline and record the ids they were given. */
function recordingSteps() {
  const ids: string[] = [];
  const runner: StepRunner = (id, fn) => {
    ids.push(id);
    return fn();
  };
  return { ids, steps: { run: runner, stepRun: runner } };
}

/**
 * Step runners that memoize by id across calls, so a second `runAgenticStage`
 * over the same instance behaves as a re-invocation of the same run. `memo`
 * is exposed so a test can hand a replay what the server would return.
 */
function memoizingSteps() {
  const memo = new Map<string, unknown>();
  const runner: StepRunner = async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    if (memo.has(id)) return memo.get(id) as T;
    const result = await fn();
    memo.set(id, result);
    return result;
  };
  return { memo, steps: { run: runner, stepRun: runner } };
}

function providerReplying(...texts: string[]): LlmProvider {
  const chat = vi.fn();
  for (const text of texts) {
    chat.mockResolvedValueOnce({
      content: [{ type: "text", text }],
      stopReason: "end_turn",
      model: "claude-sonnet-4-6",
      usage: { inputTokens: 1, outputTokens: 1 },
    });
  }
  return {
    name: "test",
    chat,
    chatStream: vi.fn(),
    countTokens: vi.fn().mockResolvedValue(10),
    attachmentLimits: anthropicAttachmentLimits,
  };
}

async function harness(opts: { existingInbound?: { id: string; conversationId: string } } = {}) {
  const agentStore = mockAgentStore();
  // The factory's default profile, with every tool visible to it.
  const defaultProfile = expectDefined(
    await agentStore.getProfile(FAKE_TX, "profile-1"),
    "default profile",
  );
  vi.mocked(agentStore.getProfile).mockResolvedValue({ ...defaultProfile, toolSet: ["*"] });
  const transportStore = mockTransportStore({
    // Keyed on the stage cursor, so recovery only happens for the right key.
    findInboundByIdempotencyKey: vi
      .fn()
      .mockImplementation(async (_tx: unknown, key: string) =>
        key === stageInboundKey("run-1", "draft", 0) ? opts.existingInbound : undefined,
      ),
    persistInbound: vi.fn().mockResolvedValue({ id: "inbound-1" }),
  });
  const delivery = mockDeliveryHandle({ hasBatchTargets: vi.fn().mockReturnValue(true) });
  const deliveryRouter = mockDeliveryRouter({ prepare: vi.fn().mockResolvedValue(delivery) });
  const tools = new ToolRegistry();
  for (const name of ["web_search", "read_file", "start_pipeline"]) tools.register(toolNamed(name));
  const runStreamingAgentLoop = vi
    .fn<AgenticStageDeps["runStreamingAgentLoop"]>()
    .mockResolvedValue(planLoop());
  const provider = providerReplying();

  const deps: AgenticStageDeps = {
    runInTx: fakeRunInTx,
    publisher: mock<EventPublisher>(),
    agentStore,
    transportStore,
    resolveProvider: vi.fn().mockResolvedValue({ provider, limits: {} }),
    tools,
    memory: mockMemoryProvider(),
    promptSource: {
      assemble: vi.fn().mockResolvedValue("SYSTEM PROMPT"),
      configuration: vi.fn().mockResolvedValue("CONFIGURATION"),
    },
    fileWorkspace: mockFileWorkspace(),
    deliveryRouter,
    runStreamingAgentLoop,
    userTimezone: "UTC",
    attachmentReader: createAttachmentReader(mockAttachmentStore(), 24_000_000),
    prefixViolation: TEST_PREFIX_VIOLATION,
  };
  return { deps, agentStore, transportStore, delivery, deliveryRouter, runStreamingAgentLoop };
}

describe("runAgenticStage", () => {
  it("persists the stage prompt, runs the loop under the stage allowlist, and returns the text artifact", async () => {
    const h = await harness();
    const { steps } = recordingSteps();

    const outcome = await runAgenticStage(h.deps, stageArgs(), steps, log);

    expect(outcome).toEqual({
      kind: "completed",
      artifact: { kind: "text", text: "Here is the plan." },
    });

    const persisted = expectDefined(
      vi.mocked(h.transportStore.persistInbound).mock.calls[0],
      "persist",
    )[1];
    expect(persisted).toMatchObject({
      source: "pipeline",
      idempotencyKey: stageInboundKey("run-1", "draft", 0),
      conversationId: "conv-1",
      content: expect.stringContaining("Draft a plan."),
    });
    expect(h.agentStore.insertMessage).toHaveBeenCalledWith(expect.anything(), {
      conversationId: "conv-1",
      role: "user",
      content: persisted.content,
      profileId: "profile-1",
      model: "claude-sonnet-4-6",
      lastInboundMessageId: "inbound-1",
      firstInboundMessageId: null,
    });

    const loopParams = expectDefined(h.runStreamingAgentLoop.mock.calls[0], "loop call")[0];
    expect(loopParams.turnKey).toBe("inbound-1");
    expect(loopParams.transcript.system).toBe("SYSTEM PROMPT");
    // Keyed like a chat turn, but short: the narrowed tools below leave no
    // later chat turn a prefix to read.
    expect(loopParams.cache).toEqual({ key: "conv-1", retention: "short" });
    // Narrowed to the stage allowlist, with the pipeline tool dropped even
    // though the allowlist names it.
    expect(loopParams.tools.snapshot().map((t: { name: string }) => t.name)).toEqual([
      "web_search",
    ]);
    expect(loopParams.service.pipelines).toBeUndefined();

    expect(h.deliveryRouter.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "conv-1",
        streamKey: "inngest-run-1",
        routing: { kind: "broadcast" },
      }),
    );
    expect(h.delivery.finish).toHaveBeenCalled();
    expect(h.agentStore.insertMessages).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        conversationId: "conv-1",
        lastInboundMessageId: "inbound-1",
        lastMessageInputTokens: 10,
        lastMessageOutputTokens: 5,
      }),
    );
  });

  it("sends Strategy 1's intent on its counts and hands it to the loop", async () => {
    const h = await harness();
    vi.mocked(h.agentStore.getLastTokens).mockResolvedValue(undefined);
    const { provider } = await h.deps.resolveProvider("claude-sonnet-4-6");
    const { steps } = recordingSteps();

    await runAgenticStage(h.deps, stageArgs(), steps, log);

    const loopParams = expectDefined(h.runStreamingAgentLoop.mock.calls[0], "loop call")[0];
    // The stage's frozen limits: no row override, so the catalog's.
    const clearing = compactionPolicy(
      computeBudget(resolveLimits(loopParams.model)),
    ).clearToolResults;
    expect(loopParams.clearToolResults).toEqual(clearing);
    const counts = vi.mocked(provider.countTokens).mock.calls;
    expect(counts.length).toBeGreaterThan(0);
    for (const [params] of counts) expect(params.clearToolResults).toEqual(clearing);
  });

  it("sends the summarization fork the stage's prompt and tools with tool calls disabled and its own intent, counted under site stage", async () => {
    const add = vi.spyOn(promptServerMismatches, "add");
    const h = await harness();
    vi.mocked(h.agentStore.getLastTokens).mockResolvedValue(undefined);
    vi.mocked(h.agentStore.listMessages).mockResolvedValue(
      unheaded([
        { id: "m1", role: "user", content: "m1" },
        { id: "m2", role: "assistant", content: "r1" },
        { id: "m3", role: "user", content: "m2" },
        { id: "m4", role: "assistant", content: "r2" },
        { id: "m5", role: "user", content: "m3" },
        { id: "m6", role: "assistant", content: "r3" },
        { id: "m7", role: "user", content: "m4" },
        { id: "m8", role: "assistant", content: "r4" },
        { id: "msg-1", role: "user", content: "Draft a plan." },
      ]),
    );
    const { provider } = await h.deps.resolveProvider("claude-sonnet-4-6");
    // Past 80% of any budget, then under it once summarized.
    vi.mocked(provider.countTokens).mockResolvedValueOnce(100_000_000).mockResolvedValue(10);
    vi.mocked(provider.chat).mockResolvedValueOnce({
      content: [{ type: "text", text: "Summary of the run so far." }],
      stopReason: "end_turn",
      model: "claude-sonnet-4-6",
      usage: { inputTokens: 1, outputTokens: 1 },
      inputTransformations: [
        {
          type: "thinking_dropped",
          reason: "prefix_binding_mismatch",
          path: "messages.1.content.0",
        },
      ],
    });
    const { steps } = recordingSteps();

    try {
      await runAgenticStage(h.deps, stageArgs(), steps, log);

      const loopParams = expectDefined(h.runStreamingAgentLoop.mock.calls[0], "loop call")[0];
      const fork = expectDefined(vi.mocked(provider.chat).mock.calls[0], "summarization call")[0];
      // The summarization model is the stage's: the intent triggers at the
      // fork's budget, with the fork's output cap, where the stage's triggers
      // at 60% of the stage's compaction budget.
      const limits = resolveLimits(loopParams.model);
      const budget = computeBudget({
        ...limits,
        maxOutputTokens: Math.min(16_000, limits.maxOutputTokens),
      });
      expect(fork).toMatchObject({
        system: loopParams.transcript.system,
        tools: loopParams.tools.definitions(),
        toolChoice: "none",
        clearToolResults: {
          triggerTokens: budget,
          keep: 5,
          clearAtLeastTokens: Math.floor(budget * 0.1),
        },
      });
      expect(fork.tools?.map((t) => t.name)).toEqual(["web_search"]);
      expect(add.mock.calls).toEqual([
        [1, { type: "thinking_dropped", reason: "prefix_binding_mismatch", site: "stage" }],
      ]);
    } finally {
      add.mockRestore();
    }
  });

  describe("transcript heads", () => {
    // A spy left by a failing test would leak into the rest of the file.
    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** A stage loop whose one request carried a head. */
    function headedLoop(historyLength: number): StreamingLoopOutcome {
      return planLoop({
        requests: {
          base: baseDigest("SYSTEM PROMPT", []),
          historyLength,
          sent: [{ length: historyLength, digest: "f".repeat(64) }],
          diverged: false,
          violatedAt: null,
        },
      });
    }

    function replyHead(h: Awaited<ReturnType<typeof harness>>) {
      const [, params] = expectDefined(
        vi.mocked(h.agentStore.insertMessages).mock.calls[0],
        "insertMessages call",
      );
      return params.messages.at(-1)?.transcriptHead;
    }

    it("counts under site stage and heads the reply from the loaded history's start", async () => {
      const h = await harness();
      h.runStreamingAgentLoop.mockResolvedValue(headedLoop(1));
      const { steps } = recordingSteps();

      await runAgenticStage(h.deps, stageArgs(), steps, log);

      const loopParams = expectDefined(h.runStreamingAgentLoop.mock.calls[0], "loop call")[0];
      expect(loopParams.site).toBe("stage");
      expect(replyHead(h)).toMatchObject({ length: 2, historyStart: "msg-1", status: "intact" });
    });

    it("hands the loop its policy, heads the reply diverged and counts an in-turn violation once under site stage", async () => {
      const add = vi.spyOn(promptPrefixViolations, "add");
      const h = await harness();
      const violated = headedLoop(1);
      assertKind(violated, "finished");
      h.runStreamingAgentLoop.mockResolvedValue({
        kind: "finished",
        result: { ...violated.result, requests: { ...violated.result.requests, violatedAt: 1 } },
      });

      await runAgenticStage(
        { ...h.deps, prefixViolation: "reopen" },
        stageArgs(),
        recordingSteps().steps,
        log,
      );

      const loopParams = expectDefined(h.runStreamingAgentLoop.mock.calls[0], "loop call")[0];
      expect(loopParams.prefixViolation).toBe("reopen");
      expect(replyHead(h)).toMatchObject({ status: "diverged" });
      expect(add.mock.calls).toEqual([[1, { site: "stage" }]]);
    });

    it("counts no in-turn violation for a stage that wrote no rows", async () => {
      const add = vi.spyOn(promptPrefixViolations, "add");
      const h = await harness();
      const violated = headedLoop(1);
      assertKind(violated, "finished");
      h.runStreamingAgentLoop.mockResolvedValue({
        kind: "finished",
        result: {
          ...violated.result,
          newMessages: [],
          requests: { ...violated.result.requests, violatedAt: 1 },
        },
      });

      await runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);

      expect(add).not.toHaveBeenCalled();
    });

    it("leaves the transcript heads out of its load-turn-transcript memo", async () => {
      const h = await harness();
      const head = {
        length: 1,
        base: "a".repeat(64),
        historyStart: "m1",
        digest: "b".repeat(64),
        status: "intact" as const,
      };
      vi.mocked(h.agentStore.listMessages).mockResolvedValue([
        { id: "m1", role: "user", content: "earlier", transcriptHead: null },
        { id: "m2", role: "assistant", content: "reply", transcriptHead: head },
        { id: "msg-1", role: "user", content: "Draft a plan.", transcriptHead: null },
      ]);
      h.runStreamingAgentLoop.mockResolvedValue(headedLoop(3));
      const { memo, steps } = memoizingSteps();

      await runAgenticStage(h.deps, stageArgs(), steps, log);

      expect(memo.get("load-turn-transcript")).not.toHaveProperty("heads");
    });

    it("counts nothing for a stage whose requests all matched", async () => {
      const add = vi.spyOn(promptPrefixViolations, "add");
      const h = await harness();
      h.runStreamingAgentLoop.mockResolvedValue(headedLoop(1));

      await runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);

      expect(add).not.toHaveBeenCalled();
    });

    const STAGE_HISTORY = ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"];

    /** A stage over eight earlier messages whose compaction summarizes, as `summary` says. */
    async function summarizingStage(summary: {
      stopReason: StopReason;
      storeFails: false | Error;
    }): Promise<Awaited<ReturnType<typeof harness>>> {
      const h = await harness();
      vi.mocked(h.agentStore.getLastTokens).mockResolvedValue(undefined);
      vi.mocked(h.agentStore.listMessages).mockResolvedValue(
        unheaded([
          ...STAGE_HISTORY.map((id, i) => ({
            id,
            role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
            content: id,
          })),
          { id: "msg-1", role: "user", content: "Draft a plan." },
        ]),
      );
      const { provider } = await h.deps.resolveProvider("claude-sonnet-4-6");
      vi.mocked(provider.countTokens).mockResolvedValueOnce(100_000_000).mockResolvedValue(10);
      vi.mocked(provider.chat).mockResolvedValueOnce({
        content: [{ type: "text", text: "Summary of the run" }],
        stopReason: summary.stopReason,
        model: "claude-sonnet-4-6",
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      if (summary.storeFails) {
        vi.mocked(h.agentStore.insertOrRecoverSummary).mockRejectedValue(summary.storeFails);
      }
      h.runStreamingAgentLoop.mockResolvedValue(headedLoop(7));
      await runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);
      return h;
    }

    it("heads the reply compacted when its summary wasn't stored", async () => {
      // Cut at its output cap, so the stage uses it and stores nothing.
      const h = await summarizingStage({ stopReason: "max_tokens", storeFails: false });

      expect(h.agentStore.insertOrRecoverSummary).not.toHaveBeenCalled();
      expect(replyHead(h)).toMatchObject({ historyStart: "m1", status: "compacted" });
    });

    it("heads the reply compacted when storing its summary failed", async () => {
      const h = await summarizingStage({
        stopReason: "end_turn",
        storeFails: new Error("db down"),
      });

      expect(replyHead(h)).toMatchObject({ historyStart: "m1", status: "compacted" });
    });

    it("logs a summary step that failed for good without the statement's text", async () => {
      const warnings = captureLogLines("warn");

      await summarizingStage({
        stopReason: "end_turn",
        // As a replay rethrows it, rebuilt from what Inngest stored.
        storeFails: new StepError(
          "persist-summary",
          serializeError(failedStatement(["PLANTED-SUMMARY"], "40001")),
        ),
      });

      expect(warnings()).toContainEqual(
        expect.objectContaining({
          msg: "failed to persist stage conversation summary, continuing the stage",
          err: expect.objectContaining({ name: "StepError" }),
        }),
      );
      expect(JSON.stringify(warnings())).not.toContain("PLANTED");
    });

    it("heads the reply intact, from after the summary it stored", async () => {
      const h = await summarizingStage({ stopReason: "end_turn", storeFails: false });

      const [, stored] = expectDefined(
        vi.mocked(h.agentStore.insertOrRecoverSummary).mock.calls[0],
        "stored summary",
      );
      const start = expectDefined(
        STAGE_HISTORY[STAGE_HISTORY.indexOf(stored.throughMessageId) + 1],
        "history start",
      );
      expect(start).not.toBe("m1");
      expect(replyHead(h)).toMatchObject({ historyStart: start, status: "intact" });
    });
  });

  it("summarizes a view past 80% of the view cap without counting it", async () => {
    const h = await harness();
    // Past 80% of the view cap, within 80% of the request cap it leaves the wire room under.
    const huge = "x".repeat(Math.floor(MAX_REQUEST_BYTES * 0.8) - 20_000);
    expect(huge.length).toBeGreaterThan(MAX_VIEW_BYTES * 0.8);
    vi.mocked(h.agentStore.listMessages).mockResolvedValue(
      unheaded([
        { id: "m1", role: "user", content: huge },
        { id: "m2", role: "assistant", content: "r1" },
        { id: "m3", role: "user", content: "m2" },
        { id: "m4", role: "assistant", content: "r2" },
        { id: "m5", role: "user", content: "m3" },
        { id: "m6", role: "assistant", content: "r3" },
        { id: "m7", role: "user", content: "m4" },
        { id: "m8", role: "assistant", content: "r4" },
        { id: "msg-1", role: "user", content: "Draft a plan." },
      ]),
    );
    const { provider } = await h.deps.resolveProvider("claude-sonnet-4-6");
    // A 20 MB route, whose request cap `huge` is sized against.
    vi.spyOn(provider, "attachmentLimits").mockImplementation(openAICompatibleAttachmentLimits);
    vi.mocked(provider.chat).mockResolvedValueOnce({
      content: [{ type: "text", text: "Summary of the run so far." }],
      stopReason: "end_turn",
      model: "claude-sonnet-4-6",
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    const { steps } = recordingSteps();

    await runAgenticStage(h.deps, stageArgs(), steps, log);

    expect(provider.chat).toHaveBeenCalledOnce();
    for (const [params] of vi.mocked(provider.countTokens).mock.calls) {
      expect(JSON.stringify(params.messages)).not.toContain(huge);
    }
  });

  it("renders the core memory of the run conversation's user", async () => {
    const h = await harness();
    vi.mocked(h.agentStore.getConversation).mockResolvedValue({
      id: "conv-1",
      userId: "user-2",
      profileId: "profile-1",
      isPrivate: true,
      cooldownState: null,
      voiceMode: null,
    });
    const blocksByUser = new Map([
      ["user-1", [{ profileClass: null, key: "user_profile", content: "Name: Ana" }]],
      ["user-2", [{ profileClass: null, key: "user_profile", content: "Name: Ben" }]],
    ]);
    vi.mocked(h.agentStore.getCoreMemoryBlocks).mockImplementation(
      async (_tx, userId) => blocksByUser.get(userId) ?? [],
    );

    await runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);

    expect(h.deps.promptSource.assemble).toHaveBeenCalledWith(
      expect.objectContaining({
        coreMemory: {
          scope: { kind: "unclassed" },
          blocks: [{ profileClass: null, key: "user_profile", content: "Name: Ben" }],
        },
      }),
    );
  });

  it("delivers the stage's reply to batch targets, as its persisted message", async () => {
    const h = await harness();

    await runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);

    expect(h.delivery.deliverBatch).toHaveBeenCalledWith("Here is the plan.", {
      messageId: "msg-1",
    });
  });

  it("recovers an already-persisted stage prompt instead of writing it again", async () => {
    const h = await harness({
      existingInbound: { id: "inbound-earlier", conversationId: "conv-1" },
    });

    await runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);

    expect(h.transportStore.persistInbound).not.toHaveBeenCalled();
    expect(h.agentStore.insertMessage).not.toHaveBeenCalled();
    expect(expectDefined(h.runStreamingAgentLoop.mock.calls[0], "loop call")[0].turnKey).toBe(
      "inbound-earlier",
    );
    // The recovered prompt's message, found by its inbound, still gets its
    // turn context.
    expect(h.agentStore.findUserMessageByInbound).toHaveBeenCalledWith(
      expect.anything(),
      "conv-1",
      "inbound-earlier",
    );
    expect(h.agentStore.insertOrRecoverTurnContext).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ messageId: "msg-1" }),
    );
  });

  it("fails without retrying rather than run a recovered prompt whose message is missing", async () => {
    const h = await harness({
      existingInbound: { id: "inbound-earlier", conversationId: "conv-1" },
    });
    vi.mocked(h.agentStore.findUserMessageByInbound).mockResolvedValue(undefined);

    const failure = runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);

    await expect(failure).rejects.toBeInstanceOf(NonRetriableError);
    await expect(failure).rejects.toThrow(
      "conversation conv-1 has no prompt row on inbound-earlier",
    );
    expect(h.runStreamingAgentLoop).not.toHaveBeenCalled();
  });

  it("runs from the committed prompt row when persist-stage-prompt replays only its inbound id", async () => {
    // The step's memoized result is `{ inboundId }`; the message id and time
    // come from the row `load-turn-transcript` finds on that inbound.
    const h = await harness();
    const { memo, steps } = memoizingSteps();
    memo.set("persist-stage-prompt", { inboundId: "inbound-1" });

    const outcome = await runAgenticStage(h.deps, stageArgs(), steps, log);

    expect(outcome).toMatchObject({ kind: "completed" });
    expect(h.transportStore.persistInbound).not.toHaveBeenCalled();
    expect(h.agentStore.insertMessage).not.toHaveBeenCalled();
    expect(h.agentStore.findUserMessageByInbound).toHaveBeenCalledWith(
      expect.anything(),
      "conv-1",
      "inbound-1",
    );
    expect(h.agentStore.insertOrRecoverTurnContext).toHaveBeenCalledTimes(1);
    expect(h.agentStore.insertOrRecoverTurnContext).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ messageId: "msg-1" }),
    );
  });

  it("leads the stage's message with a stored turn context: the time and a text reply", async () => {
    const h = await harness();

    await runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);

    const [, stored] = expectDefined(
      vi.mocked(h.agentStore.insertOrRecoverTurnContext).mock.calls[0],
      "insertOrRecoverTurnContext call",
    );
    expect(stored).toEqual({
      messageId: "msg-1",
      rendered:
        "<turn_context>\nCurrent time: Friday, September 25, 2026, 08:14 (UTC)\n\nReply modality: text\n</turn_context>\n\n",
      context: {
        recalledMemories: [],
        voiceMode: false,
        channelTypes: [],
        announcedCoreMemoryBlocks: [],
      },
    });
    const loopParams = expectDefined(h.runStreamingAgentLoop.mock.calls[0], "loop call")[0];
    expect(loopParams.transcript.messages.at(-1)?.content).toEqual([
      { type: "text", text: stored.rendered },
      { type: "text", text: "hello" },
    ]);
    // Stage prompts run no auto-recall.
    expect(h.deps.memory.recall).not.toHaveBeenCalled();
  });

  it("warns on the stage's logger when the history it sends needs a repair", async () => {
    const h = await harness();
    // A stray tool_result, as an earlier bug could have stored: the stage's
    // transcript drops it when it opens.
    vi.mocked(h.agentStore.listMessages).mockResolvedValue(
      unheaded([
        {
          id: "m1",
          role: "user",
          content: [
            { type: "tool_result", toolUseId: "ghost", content: "stray" },
            { type: "text", text: "hi" },
          ],
        },
        { id: "m2", role: "assistant", content: "hello" },
        { id: "msg-1", role: "user", content: "Draft a plan." },
      ]),
    );
    const stageLog = mock<Logger>();

    await runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, stageLog);

    expect(stageLog.warn).toHaveBeenCalledWith(
      expect.objectContaining({ repairCount: 1 }),
      "transcript history invariants repaired",
    );
  });

  it("names the delivery channels, and announces no core memory in its own system prompt", async () => {
    const h = await harness();
    vi.mocked(h.transportStore.getActiveChannelTypes).mockResolvedValue(["telegram", "web"]);
    vi.mocked(h.agentStore.getCoreMemoryUpdateTimes).mockResolvedValue([
      { profileClass: null, key: "identity", updatedAt: new Date() },
    ]);

    await runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);

    const [, stored] = expectDefined(
      vi.mocked(h.agentStore.insertOrRecoverTurnContext).mock.calls[0],
      "insertOrRecoverTurnContext call",
    );
    expect(stored.context.channelTypes).toEqual(["telegram", "web"]);
    expect(stored.rendered).toContain("Reply modality: text\nDelivery channels: telegram, web\n");
    expect(stored.context.announcedCoreMemoryBlocks).toEqual([]);
    expect(h.agentStore.insertOrRecoverSystemPromptSnapshot).not.toHaveBeenCalled();
  });

  it("plans the same step ids on every invocation", async () => {
    const first = recordingSteps();
    const second = recordingSteps();

    await runAgenticStage((await harness()).deps, stageArgs(), first.steps, log);
    await runAgenticStage((await harness()).deps, stageArgs(), second.steps, log);

    expect(first.ids).toEqual(second.ids);
    expect(first.ids).toEqual(
      expect.arrayContaining([
        "load-stage-context",
        "persist-stage-prompt",
        "load-turn-transcript",
        "freeze-core-memory-scope",
        "freeze-turn-inputs",
        "assemble-prompt",
        "freeze-model-limits",
        "load-last-tokens",
        "render-turn-context",
        "persist-new-messages",
        "batch-delivery",
        "extract-artifact",
      ]),
    );
  });

  it("reads and writes core memory in the scope it froze", async () => {
    const h = await harness();
    h.runStreamingAgentLoop.mockImplementation(async ({ service }) => {
      await service.coreMemory.update("preferences", "Dice");
      return planLoop();
    });
    const { memo, steps } = memoizingSteps();
    memo.set("freeze-core-memory-scope", {
      kind: "classed",
      profileClass: "game",
      restricted: false,
    });

    await runAgenticStage(h.deps, stageArgs(), steps, log);

    expect(h.agentStore.getCoreMemoryBlocks).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
      "game",
    );
    expect(h.agentStore.upsertCoreMemoryBlock).toHaveBeenCalledWith(expect.anything(), {
      userId: "user-1",
      profileClass: "game",
      key: "preferences",
      content: "Dice",
    });
  });

  it("keeps the limits it froze when a catalog refresh lands between invocations", async () => {
    const h = await harness();
    const { steps } = memoizingSteps();
    await runAgenticStage(h.deps, stageArgs(), steps, log);

    installLiveCatalog({
      entries: { "claude-sonnet-4-6": { contextWindow: 200_000, maxOutputTokens: 1_234 } },
      fetchedAt: new Date("2026-09-28T06:17:00.000Z"),
    });
    try {
      await runAgenticStage(h.deps, stageArgs(), steps, log);
    } finally {
      installLiveCatalog(null);
    }

    const maxTokens = h.runStreamingAgentLoop.mock.calls.map(([params]) => params.maxTokens);
    expect(maxTokens).toEqual([64_000, 64_000]);
  });

  it("offers no core-memory tools in a stage without core memory", async () => {
    const h = await harness();
    h.deps.tools.register(toolNamed("core_memory_update"));
    const { memo, steps } = memoizingSteps();
    memo.set("freeze-core-memory-scope", { kind: "none" });
    // A stage with no allowlist, so only the scope can take the tool away.
    const build = expectDefined(DEFINITION.stages[1], "build");

    await runAgenticStage(h.deps, stageArgs(build), steps, log);

    const [params] = expectDefined(h.runStreamingAgentLoop.mock.calls[0], "loop call");
    const offered = params.tools.definitions().map((d: ToolDefinition) => d.name);
    expect(offered).not.toContain("core_memory_update");
    expect(offered).toContain("web_search");
  });

  it("sends the tools it froze on every invocation when a skill stops loading", async () => {
    const h = await harness();
    const skillRunner = mock<SkillRunner>();
    skillRunner.listToolDefs
      .mockResolvedValueOnce([
        {
          name: "echo",
          description: "echo a number",
          inputs: { type: "object", properties: {} },
          tier: "wasm",
          riskTier: "notify",
          gitSha: "abc1234",
        },
      ])
      .mockResolvedValue([]);
    h.deps.skillRunner = skillRunner;
    const stage: Stage = {
      id: "draft",
      kind: "agentic",
      instructions: "Draft a plan.",
      tools: ["web_search", "echo"],
      output: { kind: "text" },
    };
    const { steps } = memoizingSteps();

    await runAgenticStage(h.deps, stageArgs(stage), steps, log);
    await runAgenticStage(h.deps, stageArgs(stage), steps, log);

    const [first, second] = h.runStreamingAgentLoop.mock.calls.map(([params]): ToolDefinition[] =>
      params.tools.definitions(),
    );
    expect(first?.map((d) => d.name)).toEqual(["web_search", "echo"]);
    expect(second).toEqual(first);
  });

  describe("skills run as the run conversation's user", () => {
    async function stageWithEcho() {
      const h = await harness();
      vi.mocked(h.agentStore.getConversation).mockResolvedValue({
        id: "conv-1",
        userId: "user-2",
        profileId: "profile-7",
        isPrivate: true,
        cooldownState: null,
        voiceMode: null,
      });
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
      skillRunner.register.mockResolvedValue(liveRegisterResult());
      h.deps.skillRunner = skillRunner;
      const stage: Stage = {
        id: "draft",
        kind: "agentic",
        instructions: "Draft a plan.",
        tools: ["echo"],
        output: { kind: "text" },
      };
      await runAgenticStage(h.deps, stageArgs(stage), recordingSteps().steps, log);
      const [params] = expectDefined(h.runStreamingAgentLoop.mock.calls[0], "loop call");
      return { skillRunner, params };
    }

    it("invokes a skill as that user, through the stage's scoped service", async () => {
      const { skillRunner, params } = await stageWithEcho();

      await expectDefined(params.tools.get("echo"), "echo tool").handler({}, params.service);

      expect(skillRunner.invoke).toHaveBeenCalledWith(
        expect.objectContaining({
          runAs: { userId: "user-2", profileId: "profile-7", service: params.service },
        }),
      );
    });

    it("registers a skill with that user and profile as its origin", async () => {
      const { skillRunner, params } = await stageWithEcho();

      await expectDefined(params.service.skills, "skills service").register({
        branch: "skill/echo",
      });

      expect(skillRunner.register).toHaveBeenCalledWith({
        branch: "skill/echo",
        origin: { kind: "conversation", userId: "user-2", profileId: "profile-7" },
      });
    });
  });

  it("sends byte-identical tools when replayed from the server's copy of its frozen table", async () => {
    // The server returns memoized step output with object keys sorted at every
    // depth (as `canonicalKeyOrder` does) and strings unchanged. A table
    // returned as an object fails this; one returned as JSON text passes.
    const h = await harness();
    const { memo, steps } = memoizingSteps();

    await runAgenticStage(h.deps, stageArgs(), steps, log);
    memo.set("freeze-turn-inputs", canonicalKeyOrder(memo.get("freeze-turn-inputs")));
    await runAgenticStage(h.deps, stageArgs(), steps, log);

    const [first, second] = h.runStreamingAgentLoop.mock.calls.map(([params]): ToolDefinition[] =>
      params.tools.definitions(),
    );
    // Non-vacuous: the schemas are not already in the server's key order.
    const schemas = expectDefined(first, "first invocation's tools").map((d) => d.parameters);
    expect(JSON.stringify(canonicalKeyOrder(schemas))).not.toBe(JSON.stringify(schemas));
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("fails the stage when the loop degrades, after persisting what it produced", async () => {
    const h = await harness();
    h.runStreamingAgentLoop.mockResolvedValue(
      planLoop({ text: "", degraded: { reason: "iteration_cap", subtype: null } }),
    );

    const outcome = await runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);

    expect(outcome).toEqual({
      kind: "failed",
      failure: { reason: "turn_degraded", detail: "iteration_cap" },
    });
    expect(h.agentStore.insertMessages).toHaveBeenCalled();
    // Nothing to deliver: a degraded turn's text is empty.
    expect(h.delivery.deliverBatch).not.toHaveBeenCalled();
  });

  it("fails a stage that degraded before keeping anything without writing an empty batch", async () => {
    // A degrade on the first iteration keeps nothing, and the store refuses
    // an empty insert: writing it would fail the step instead of the stage.
    const h = await harness();
    h.runStreamingAgentLoop.mockResolvedValue(
      planLoop({
        text: "",
        newMessages: [],
        streamed: { text: "", toolUseIds: [] },
        degraded: { reason: "model returned an empty turn", subtype: "empty_end_turn" },
      }),
    );
    const steps = recordingSteps();

    const outcome = await runAgenticStage(h.deps, stageArgs(), steps.steps, log);

    expect(outcome).toEqual({
      kind: "failed",
      failure: { reason: "turn_degraded", detail: "model returned an empty turn" },
    });
    expect(h.agentStore.insertMessages).not.toHaveBeenCalled();
    expect(steps.ids).toContain("persist-new-messages");
  });

  // The degrade dropped the iteration that streamed this output — here a tool
  // call cut off at the output cap, which never ran — so the stage's sessions
  // must not keep showing it.
  it("retracts a degraded turn's dropped output before closing the stream", async () => {
    const h = await harness();
    h.runStreamingAgentLoop.mockResolvedValue(
      planLoop({
        text: "",
        newMessages: [],
        streamed: { text: "Writing it now.", toolUseIds: ["t1"] },
        degraded: {
          reason: "reply hit the output token limit during a tool call",
          subtype: "max_tokens",
        },
      }),
    );
    const steps = recordingSteps();

    await runAgenticStage(h.deps, stageArgs(), steps.steps, log);

    expect(h.delivery.push).toHaveBeenCalledWith({
      type: "retract",
      text: "Writing it now.",
      toolUseIds: ["t1"],
    });
    expect(steps.ids).toContain("retract-degraded-output");
    const pushed = vi.mocked(h.delivery.push).mock.invocationCallOrder.at(-1) ?? 0;
    const finished = vi.mocked(h.delivery.finish).mock.invocationCallOrder[0] ?? 0;
    expect(pushed).toBeLessThan(finished);
  });

  it("pushes no retraction when a degraded turn persists everything it streamed", async () => {
    const h = await harness();
    h.runStreamingAgentLoop.mockResolvedValue(
      planLoop({ text: "", degraded: { reason: "iteration_cap", subtype: null } }),
    );
    const steps = recordingSteps();

    await runAgenticStage(h.deps, stageArgs(), steps.steps, log);

    expect(h.delivery.push).not.toHaveBeenCalledWith(expect.objectContaining({ type: "retract" }));
    expect(steps.ids).not.toContain("retract-degraded-output");
  });

  it("fails the stage when the reply was cut off at the output cap, after persisting and delivering it", async () => {
    // A truncated reply is still what the user was streamed, so it lands in
    // the transcript and reaches batch targets — but it is not the stage's
    // output, and extracting an artifact from half a document would hand
    // the next stage a result that looks finished.
    const h = await harness();
    const partial = "Here is the pl\n\n[Reply cut off: it reached the model's output limit.]";
    h.runStreamingAgentLoop.mockResolvedValue(planLoop({ text: partial, truncated: true }));
    const steps = recordingSteps();

    const outcome = await runAgenticStage(h.deps, stageArgs(), steps.steps, log);

    expect(outcome).toEqual({
      kind: "failed",
      failure: { reason: "turn_truncated", detail: null },
    });
    expect(h.agentStore.insertMessages).toHaveBeenCalled();
    expect(h.delivery.deliverBatch).toHaveBeenCalledWith(partial, { messageId: "msg-1" });
    expect(steps.ids).not.toContain("extract-artifact");
  });

  it("fails the stage when its json artifact doesn't satisfy the declared schema", async () => {
    const h = await harness();
    const provider = providerReplying('{"title": 1}', '{"title": 2}');
    h.deps.resolveProvider = vi.fn().mockResolvedValue({ provider, limits: {} });
    const stage: Stage = {
      id: "build",
      kind: "agentic",
      instructions: "Build it.",
      output: {
        kind: "json",
        schema: { type: "object", required: ["title"], properties: { title: { type: "string" } } },
      },
    };

    const outcome = await runAgenticStage(h.deps, stageArgs(stage), recordingSteps().steps, log);

    assertKind(outcome, "failed");
    expect(outcome.failure).toEqual({
      reason: "artifact_invalid",
      detail: expect.stringContaining("/title must be string"),
    });
  });

  it("aborts delivery and rethrows when the loop throws", async () => {
    const h = await harness();
    const boom = new Error("stream reset");
    h.runStreamingAgentLoop.mockRejectedValue(boom);

    await expect(runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log)).rejects.toBe(
      boom,
    );
    expect(h.delivery.abort).toHaveBeenCalledWith("stream reset");
    expect(h.agentStore.insertMessages).not.toHaveBeenCalled();
  });

  it("fails without retries when its loop ends turn_failed, which a stage never asks for", async () => {
    const h = await harness();
    h.runStreamingAgentLoop.mockResolvedValue({ kind: "turn_failed" });

    const failure = runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);

    await expect(failure).rejects.toBeInstanceOf(NonRetriableError);
    expect(h.delivery.abort).toHaveBeenCalled();
    expect(h.agentStore.insertMessages).not.toHaveBeenCalled();
  });

  describe("stream delivery failures", () => {
    const deliveryFailed: StreamDeliveryError = {
      failures: [{ sessionId: "session-tg", reason: "telegram: chat not found" }],
    };

    it("keeps a deterministic loop error non-retriable when the abort fails", async () => {
      const h = await harness();
      const badRequest = Object.assign(new Error("Bad Request"), { status: 400 });
      h.runStreamingAgentLoop.mockRejectedValue(badRequest);
      vi.mocked(h.delivery.abort).mockResolvedValue(err(deliveryFailed));

      const failure = runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);

      await expect(failure).rejects.toBeInstanceOf(NonRetriableError);
      await expect(failure).rejects.toHaveProperty("cause", badRequest);
    });

    it("delivers the stage's persisted reply through a durable step when a stream fails at finish", async () => {
      const h = await harness();
      vi.mocked(h.delivery.finish).mockResolvedValue(err(deliveryFailed));
      const { steps, ids } = recordingSteps();

      const outcome = await runAgenticStage(h.deps, stageArgs(), steps, log);

      expect(outcome.kind).toBe("completed");
      expect(h.delivery.abort).not.toHaveBeenCalled();
      expect(h.agentStore.insertMessages).toHaveBeenCalled();
      expect(h.delivery.deliverUnstreamed).toHaveBeenCalledExactlyOnceWith(
        ["session-tg"],
        planResult().text,
      );
      expect(ids).toContain("finish-stream");
      expect(ids.indexOf("redeliver-unstreamed")).toBeGreaterThan(
        ids.indexOf("persist-new-messages"),
      );
    });

    it("redelivers nothing when every stream finished", async () => {
      const h = await harness();

      await runAgenticStage(h.deps, stageArgs(), recordingSteps().steps, log);

      expect(h.delivery.deliverUnstreamed).not.toHaveBeenCalled();
    });
  });
});
