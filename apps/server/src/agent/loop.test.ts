import { ok } from "neverthrow";
import type { Logger } from "pino";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import { anthropicAttachmentLimits } from "../llm/attachment-limits.js";
import { ProviderProtocolError, ToolArgsCutOffError } from "../llm/errors.js";
import { RefusalError } from "../llm/fallback.js";
import type { LlmProvider } from "../llm/provider.js";
import type {
  ChatStreamFrame,
  ContentBlock,
  ContentFrame,
  InputTransformation,
  Message,
  StopReason,
  StreamEvent,
  Usage,
} from "../llm/types.js";
import { logger } from "../logger.js";
import { expectDefined } from "../test/assertions.js";
import {
  doneFrame,
  mockFilesService,
  mockProvider as providerWith,
  scriptedStream,
  testTranscript,
} from "../test/factories.js";
import { runTurnLoop, type TurnLoopParams, type TurnLoopResult } from "../test/run-turn-loop.js";
import { runLlmIteration, toolCallKey } from "./loop.js";
import { freshBudgets } from "./repair.js";
import type { Service } from "./service.js";
import { defineTool, reject, type ToolOutcome, ToolRegistry } from "./tools.js";
import { baseDigest, rowHeads, TranscriptHasher } from "./transcript-head.js";

function stubService(): Service {
  return {
    memory: {
      recall: vi.fn().mockResolvedValue({ memories: [] }),
      retain: vi.fn().mockResolvedValue(undefined),
      reflect: vi.fn().mockResolvedValue({ answer: "" }),
      stageRetain: vi.fn().mockResolvedValue(undefined),
    },
    files: mockFilesService(),
    coreMemory: {
      get: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue(undefined),
    },
  };
}

interface LoopOverrides
  extends Omit<TurnLoopParams, "model" | "service" | "turnLogger" | "transcript"> {
  /** The history, opened as a transcript under the system prompt "sys". */
  messages: Message[];
  turnLogger?: Logger;
}

/** The loop over a scripted stream: `runLlmIteration` and `loop/control.ts` composed. */
function testLoop({ messages, ...params }: LoopOverrides): Promise<TurnLoopResult> {
  const turnLogger = params.turnLogger ?? logger;
  return runTurnLoop({
    model: "test",
    service: stubService(),
    ...params,
    turnLogger,
    transcript: testTranscript({ system: "sys", tools: params.tools, messages, log: turnLogger }),
  });
}

// --- Streaming agent loop tests ---

interface MockStreamTurn {
  events: ContentFrame[];
  stopReason: StopReason;
  usage?: Usage;
}

/** A provider stream that yields the turn's events, then its `done` frame. */
function turnStream(turn: MockStreamTurn): AsyncGenerator<ChatStreamFrame> {
  return scriptedStream(
    turn.events,
    doneFrame(turn.stopReason, turn.usage ?? { inputTokens: 10, outputTokens: 5 }),
  );
}

function mockStreamProvider(turns: MockStreamTurn[]): LlmProvider {
  const chatStream = vi.fn();
  for (const turn of turns) {
    chatStream.mockReturnValueOnce(turnStream(turn));
  }
  return {
    name: "mock-stream",
    chat: vi.fn(),
    chatStream,
    countTokens: vi.fn(),
    attachmentLimits: anthropicAttachmentLimits,
  };
}

describe("the turn loop", () => {
  it("streams text and returns result", async () => {
    const provider = mockStreamProvider([
      {
        events: [
          { type: "text_delta", text: "Hello" },
          { type: "text_delta", text: " world" },
        ],
        stopReason: "end_turn",
      },
    ]);
    const tools = new ToolRegistry();
    const collected: StreamEvent[] = [];

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools,
      onEvent: async (e) => {
        collected.push(e);
      },
    });

    expect(result.text).toBe("Hello world");
    expect(result.iterations).toBe(1);
    expect(collected).toEqual([
      { type: "text_delta", text: "Hello" },
      { type: "text_delta", text: " world" },
    ]);
  });

  it("handles tool use across turns", async () => {
    const provider = mockStreamProvider([
      {
        events: [
          { type: "text_delta", text: "Let me search." },
          { type: "tool_start", id: "t1", name: "echo", input: { text: "ping" } },
        ],
        stopReason: "tool_use",
      },
      {
        events: [{ type: "text_delta", text: "Got: pong" }],
        stopReason: "end_turn",
      },
    ]);

    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "echo",
        description: "echoes",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );

    const collected: StreamEvent[] = [];

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "echo ping" }],
      tools,
      onEvent: async (e) => {
        collected.push(e);
      },
    });

    expect(result.text).toBe("Got: pong");
    expect(result.iterations).toBe(2);

    // Events: text_delta, tool_start, tool_result, text_delta
    const types = collected.map((e) => e.type);
    expect(types).toEqual(["text_delta", "tool_start", "tool_result", "text_delta"]);

    // tool_result should have the handler's output
    const toolResult = collected.find((e) => e.type === "tool_result");
    expect(toolResult).toMatchObject({
      type: "tool_result",
      name: "echo",
      output: "pong from ping",
    });
  });

  it("answers a call to an unknown tool with an error result the model recovers from", async () => {
    // The model calls one of a tool's parameters as a tool of its own, reads
    // the error, and retries with the parameter where it belongs.
    const scripted = mockStreamProvider([
      {
        events: [{ type: "tool_start", id: "t1", name: "aspectRatio", input: { value: "16:9" } }],
        stopReason: "tool_use",
      },
      {
        events: [
          {
            type: "tool_start",
            id: "t2",
            name: "generate_image",
            input: { prompt: "a lighthouse", aspectRatio: "16:9" },
          },
        ],
        stopReason: "tool_use",
      },
      { events: [{ type: "text_delta", text: "Here it is." }], stopReason: "end_turn" },
    ]);
    // Each request's last message, read when it is sent: the loop keeps
    // appending to the array it passes.
    const lastSent: unknown[] = [];
    const provider: LlmProvider = {
      ...scripted,
      chatStream: (params) => {
        lastSent.push(params.messages.at(-1));
        return scripted.chatStream(params);
      },
    };
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "generate_image",
        description: "draws",
        schema: z.object({ prompt: z.string(), aspectRatio: z.enum(["1:1", "16:9"]).optional() }),
        handler: async (input) => ok(`drew ${input.prompt} at ${input.aspectRatio}`),
      }),
    );
    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "draw a lighthouse, widescreen" }],
      tools,
    });

    const unknownResult = {
      type: "tool_result",
      toolUseId: "t1",
      content: 'Error: unknown tool "aspectRatio"',
      isError: true,
    };
    expect(result.messages[2]?.content).toEqual([unknownResult]);
    // The next request carries the error back to the model.
    expect(lastSent[1]).toEqual({ role: "user", content: [unknownResult] });
    expect(result.messages[4]?.content).toEqual([
      { type: "tool_result", toolUseId: "t2", content: "drew a lighthouse at 16:9" },
    ]);
    expect(result.text).toBe("Here it is.");
    expect(result.iterations).toBe(3);
    // The unknown call runs no handler, so it plans no step.
  });

  // A tool call at the end of a capped turn is the block the cap cut off:
  // its arguments still validate once jsonrepair closes them, so running it
  // would act on truncated input. It is answered instead, and the model gets
  // to retry it smaller inside the same turn.
  it("answers a tool call cut off at the output cap instead of running it", async () => {
    const provider = mockStreamProvider([
      {
        events: [
          { type: "text_delta", text: "Writing it now." },
          { type: "tool_start", id: "t1", name: "write", input: { content: "the first ha" } },
        ],
        stopReason: "max_tokens",
      },
      { events: [{ type: "text_delta", text: "I'll split it up." }], stopReason: "end_turn" },
    ]);
    const handler = vi.fn(async () => ok("written"));
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "write",
        description: "write",
        schema: z.object({ content: z.string() }),
        handler,
      }),
    );
    const collected: StreamEvent[] = [];

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "write the essay to a file" }],
      tools,
      onEvent: async (e) => {
        collected.push(e);
      },
    });

    expect(handler).not.toHaveBeenCalled();
    expect(result.degraded).toBeUndefined();
    expect(result.truncated).toBeUndefined();
    expect(result.iterations).toBe(2);
    expect(result.text).toBe("I'll split it up.");
    const answer = expectDefined(result.newMessages[1], "tool result turn");
    expect(answer.role).toBe("user");
    expect(answer.content).toEqual([
      {
        type: "tool_result",
        toolUseId: "t1",
        isError: true,
        content: expect.stringMatching(/`write` were cut off at the model's output limit/),
      },
    ]);
    // The user sees the failed card, not a silent drop.
    expect(collected).toContainEqual(
      expect.objectContaining({ type: "tool_result", name: "write", isError: true }),
    );
  });

  it("runs the intact calls of a capped iteration and answers only the cut-off one", async () => {
    const provider = mockStreamProvider([
      {
        events: [
          { type: "tool_start", id: "t0", name: "look", input: {} },
          { type: "tool_start", id: "t1", name: "write", input: { content: "half" } },
        ],
        stopReason: "max_tokens",
      },
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const look = vi.fn(async () => ok("looked"));
    const write = vi.fn(async () => ok("written"));
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "look",
        description: "look",
        schema: z.object({}),
        handler: look,
      }),
    );
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "write",
        description: "write",
        schema: z.object({ content: z.string() }),
        handler: write,
      }),
    );

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "look then write" }],
      tools,
    });

    expect(look).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    const answer = expectDefined(result.newMessages[1], "tool result turn");
    expect(answer.content).toEqual([
      { type: "tool_result", toolUseId: "t0", content: "looked" },
      expect.objectContaining({ type: "tool_result", toolUseId: "t1", isError: true }),
    ]);
  });

  it("degrades a second cut-off tool call in the same turn, once the budget is spent", async () => {
    const capped = {
      events: [{ type: "tool_start" as const, id: "t1", name: "write", input: { content: "x" } }],
      stopReason: "max_tokens" as const,
    };
    const provider = mockStreamProvider([capped, { ...capped, events: [...capped.events] }]);
    const write = vi.fn(async () => ok("written"));
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "write",
        description: "write",
        schema: z.object({ content: z.string() }),
        handler: write,
      }),
    );

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "write it" }],
      tools,
    });

    expect(write).not.toHaveBeenCalled();
    expect(result.iterations).toBe(2);
    expect(result.degraded).toEqual({
      reason: "reply hit the output token limit during a tool call",
      subtype: "max_tokens",
    });
    // The first iteration's answered call is real history and stays; the
    // degrading iteration is dropped.
    expect(result.newMessages).toHaveLength(2);
  });

  it("runs the complete calls of a turn the cap cut off mid-sentence", async () => {
    const provider = mockStreamProvider([
      {
        events: [
          { type: "tool_start", id: "t1", name: "look", input: {} },
          { type: "text_delta", text: "Now let me summar" },
        ],
        stopReason: "max_tokens",
      },
      { events: [{ type: "text_delta", text: "Here is the summary." }], stopReason: "end_turn" },
    ]);
    const look = vi.fn(async () => ok("looked"));
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "look",
        description: "look",
        schema: z.object({}),
        handler: look,
      }),
    );

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "look and summarize" }],
      tools,
    });

    expect(look).toHaveBeenCalledOnce();
    expect(result.truncated).toBeUndefined();
    expect(result.degraded).toBeUndefined();
    expect(result.text).toBe("Here is the summary.");
  });

  // The reply is the answer and was already streamed, so it stays — but
  // it's marked as cut off everywhere it is read, and the result says so.
  it("keeps a text reply that stopped at max_tokens and marks it as truncated", async () => {
    const provider = mockStreamProvider([
      {
        events: [
          { type: "text_delta", text: "Step one: install. " },
          { type: "text_delta", text: "Step two: conf" },
        ],
        stopReason: "max_tokens",
      },
    ]);
    const collected: StreamEvent[] = [];

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "walk me through it" }],
      tools: new ToolRegistry(),
      onEvent: async (e) => {
        collected.push(e);
      },
      maxTokens: 4096,
    });

    const notice = "\n\n[Reply cut off: it reached the model's output limit.]";
    expect(result.truncated).toBe(true);
    expect(result.degraded).toBeUndefined();
    expect(result.newMessages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "Step one: install. Step two: conf" },
          { type: "text", text: notice, harness: "truncation_notice" },
        ],
      },
    ]);
    expect(result.text).toBe(`Step one: install. Step two: conf${notice}`);
    // The notice streams after the partial, and the ledger shows both.
    expect(collected.at(-1)).toEqual({ type: "text_delta", text: notice });
    expect(result.streamed.text).toBe(`Step one: install. Step two: conf${notice}`);
  });

  it("marks a max_tokens reply as truncated after earlier tool iterations, which stay persisted", async () => {
    const provider = mockStreamProvider([
      {
        events: [{ type: "tool_start", id: "t1", name: "echo", input: {} }],
        stopReason: "tool_use",
      },
      { events: [{ type: "text_delta", text: "The results show" }], stopReason: "max_tokens" },
    ]);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "echo",
        description: "echo",
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "echo then summarize" }],
      tools,
    });

    expect(result.truncated).toBe(true);
    expect(result.iterations).toBe(2);
    expect(result.newMessages.slice(0, 2)).toEqual([
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "echo", input: {} }] },
      { role: "user", content: [{ type: "tool_result", toolUseId: "t1", content: "ok" }] },
    ]);
    expect(result.text).toMatch(/^The results show\n\n\[Reply cut off/);
  });

  it("degrades a max_tokens turn that produced no text instead of persisting a blank answer", async () => {
    const provider = mockStreamProvider([{ events: [], stopReason: "max_tokens" }]);

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "think hard" }],
      tools: new ToolRegistry(),
    });

    expect(result.degraded).toEqual({
      reason: "reply hit the output token limit before producing any text",
      subtype: "max_tokens",
    });
    expect(result.truncated).toBeUndefined();
    expect(result.newMessages).toEqual([]);
  });

  // A tool_use kept without its result is an orphan every later request sends.
  it("executes tool_use even when stream reports stop_reason: end_turn", async () => {
    const provider = mockStreamProvider([
      {
        events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "hi" } }],
        stopReason: "end_turn",
      },
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "echo" }],
      tools,
    });

    expect(result.iterations).toBe(2);
    // Assistant tool_use must be paired with the user tool_result before the
    // final assistant text — no orphan can land in newMessages.
    expect(result.newMessages).toHaveLength(3);
    expect(result.newMessages[0]).toEqual({
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: "echo", input: { text: "hi" } }],
    });
    expect(result.newMessages[1]).toEqual({
      role: "user",
      content: [{ type: "tool_result", toolUseId: "t1", content: "pong from hi" }],
    });
  });

  it("propagates a mid-stream provider error", async () => {
    const failure = Object.assign(new Error("upstream 502"), { status: 502 });
    async function* failing(): AsyncGenerator<ChatStreamFrame> {
      yield { type: "text_delta", text: "partial" };
      throw failure;
    }
    const provider: LlmProvider = {
      name: "failing-stream",
      chat: vi.fn(),
      countTokens: vi.fn(),
      attachmentLimits: anthropicAttachmentLimits,
      chatStream: () => failing(),
    };

    await expect(
      testLoop({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
      }),
    ).rejects.toBe(failure);
  });

  it("returns the provider stream when a delivery push throws, so the request is aborted", async () => {
    const cleanup = vi.fn();
    async function* stream(): AsyncGenerator<ChatStreamFrame> {
      try {
        yield { type: "text_delta", text: "one" };
        yield { type: "text_delta", text: "two" };
        yield doneFrame("end_turn", { inputTokens: 1, outputTokens: 1 });
      } finally {
        cleanup();
      }
    }
    const provider: LlmProvider = {
      name: "mock-stream",
      chat: vi.fn(),
      countTokens: vi.fn(),
      attachmentLimits: anthropicAttachmentLimits,
      chatStream: () => stream(),
    };
    const pushFailed = new Error("push failed");

    await expect(
      testLoop({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
        onEvent: async () => {
          throw pushFailed;
        },
      }),
    ).rejects.toBe(pushFailed);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("fails an iteration whose stream ends without a done frame", async () => {
    async function* truncated(): AsyncGenerator<ChatStreamFrame> {
      yield { type: "text_delta", text: "partial" };
    }
    const provider: LlmProvider = {
      name: "truncated-stream",
      chat: vi.fn(),
      countTokens: vi.fn(),
      attachmentLimits: anthropicAttachmentLimits,
      chatStream: () => truncated(),
    };

    await expect(
      testLoop({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
      }),
    ).rejects.toThrow("truncated-stream stream ended without a done frame");
  });

  it.each<[string, ChatStreamFrame]>([
    ["content", { type: "text_delta", text: "more" }],
    ["another done frame", doneFrame("end_turn", { inputTokens: 2, outputTokens: 2 })],
  ])("fails an iteration whose stream sends %s after its done frame", async (_label, late) => {
    async function* overrun(): AsyncGenerator<ChatStreamFrame> {
      yield { type: "text_delta", text: "reply" };
      yield doneFrame("end_turn", { inputTokens: 1, outputTokens: 1 });
      yield late;
    }
    const collected: StreamEvent[] = [];
    const provider: LlmProvider = {
      name: "overrun-stream",
      chat: vi.fn(),
      countTokens: vi.fn(),
      attachmentLimits: anthropicAttachmentLimits,
      chatStream: () => overrun(),
    };

    await expect(
      testLoop({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
        onEvent: async (e) => {
          collected.push(e);
        },
      }),
    ).rejects.toThrow("overrun-stream stream sent a frame after its done frame");
    expect(collected).toEqual([{ type: "text_delta", text: "reply" }]);
  });

  it("captures thinking_delta into content blocks but does not forward to onEvent", async () => {
    const provider = mockStreamProvider([
      {
        events: [
          { type: "thinking_delta", thinking: "Let me think...", signature: "sig" },
          { type: "text_delta", text: "Answer" },
        ],
        stopReason: "end_turn",
      },
    ]);
    const tools = new ToolRegistry();
    const collected: StreamEvent[] = [];

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "think" }],
      tools,
      onEvent: async (e) => {
        collected.push(e);
      },
    });

    // thinking_delta NOT forwarded to onEvent
    expect(collected).toEqual([{ type: "text_delta", text: "Answer" }]);

    // But thinking block IS in the message content
    const lastAssistant = result.messages[result.messages.length - 1]!;
    expect(lastAssistant.content).toEqual([
      { type: "thinking", thinking: "Let me think...", signature: "sig" },
      { type: "text", text: "Answer" },
    ]);
  });
});

describe("the streamed ledger", () => {
  it("reports the streamed ledger from live iterations", async () => {
    const provider = mockStreamProvider([
      {
        events: [
          { type: "text_delta", text: "Let me check. " },
          { type: "tool_start", id: "t1", name: "echo", input: { text: "hi" } },
        ],
        stopReason: "tool_use",
      },
      { events: [{ type: "text_delta", text: "Done." }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    expect(result.streamed).toEqual({ text: "Let me check. Done.", toolUseIds: ["t1"] });
  });
});

describe("cache intent", () => {
  const INTENT = { key: "conv-1", retention: "short" } as const;

  function echoTools(): ToolRegistry {
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "echo",
        description: "echoes",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );
    return tools;
  }

  it("carries the intent into the non-streaming replay", async () => {
    const { provider, chatCalls, streamCalls } = repairStreamProvider([
      {
        kind: "throw",
        error: new ProviderProtocolError("tool args failed to parse", new SyntaxError("x")),
      },
      {
        kind: "stream",
        events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "hi" } }],
        stopReason: "tool_use",
      },
      { kind: "stream", events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);

    await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: echoTools(),
      cache: INTENT,
    });

    expect(chatCalls.map((params) => params.cache)).toEqual([INTENT]);
    expect(streamCalls.map((params) => params.cache)).toEqual([INTENT, INTENT]);
  });
});

describe("Strategy 1 edit intent", () => {
  const CLEARING = { triggerTokens: 120_000, keep: 5, clearAtLeastTokens: 20_000 };

  function echoTools(): ToolRegistry {
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "echo",
        description: "echoes",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );
    return tools;
  }

  it("carries the intent into the non-streaming replay", async () => {
    const { provider, chatCalls, streamCalls } = repairStreamProvider([
      {
        kind: "throw",
        error: new ProviderProtocolError("tool args failed to parse", new SyntaxError("x")),
      },
      {
        kind: "stream",
        events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "hi" } }],
        stopReason: "tool_use",
      },
      { kind: "stream", events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);

    await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: echoTools(),
      clearToolResults: CLEARING,
    });

    expect(chatCalls.map((p) => p.clearToolResults)).toEqual([CLEARING]);
    expect(streamCalls.map((p) => p.clearToolResults)).toEqual([CLEARING, CLEARING]);
  });
});

// --- Class C in-loop repair ---
//
// Repair-test scenarios need both the stream content and the `done` frame's
// `stopReason` the classifier reads, plus the option to make a stream throw
// before completion. `repairStreamProvider` exposes that surface as a small
// builder so tests stay declarative.

type RepairTurn =
  | { kind: "stream"; events: ContentFrame[]; stopReason: StopReason }
  | { kind: "throw"; error: unknown };

function repairStreamProvider(turns: ReadonlyArray<RepairTurn>): {
  provider: LlmProvider;
  chatCalls: Array<Parameters<LlmProvider["chat"]>[0]>;
  streamCalls: Array<Parameters<LlmProvider["chatStream"]>[0]>;
} {
  const chatCalls: Array<Parameters<LlmProvider["chat"]>[0]> = [];
  const streamCalls: Array<Parameters<LlmProvider["chatStream"]>[0]> = [];
  let cursor = 0;
  const chatStream = vi.fn((params: Parameters<LlmProvider["chatStream"]>[0]) => {
    // Snapshot messages at call time — the loop holds a single mutable
    // array reference and mutates it across iterations; without the
    // structuredClone, assertions on streamCalls[i].messages see the
    // FINAL state, not the per-iteration state.
    streamCalls.push({ ...params, messages: structuredClone(params.messages) });
    const turn = turns[cursor++];
    if (!turn) throw new Error(`repairStreamProvider: ran out of turns (cursor=${cursor})`);
    if (turn.kind === "throw") {
      const err = turn.error;
      // Generator throws on first `next()` instead of yielding.
      // biome-ignore lint/correctness/useYield: intentional throw-only generator
      return (async function* (): AsyncGenerator<ChatStreamFrame> {
        throw err;
      })();
    }
    return turnStream(turn);
  });
  const chat = vi.fn(async (params: Parameters<LlmProvider["chat"]>[0]) => {
    chatCalls.push(params);
    // Walk the same cursor so a `kind: "stream"` entry placed AFTER a
    // throw acts as the stream-replay's non-streaming response.
    const turn = turns[cursor++];
    if (!turn)
      throw new Error(`repairStreamProvider: ran out of turns for chat() (cursor=${cursor})`);
    if (turn.kind !== "stream") {
      throw new Error("repairStreamProvider: chat() called but next turn is not a stream entry");
    }
    const content: ContentBlock[] = [];
    let currentText = "";
    for (const e of turn.events) {
      if (e.type === "text_delta") currentText += e.text;
      else if (e.type === "tool_start") {
        if (currentText) {
          content.push({ type: "text", text: currentText });
          currentText = "";
        }
        content.push({ type: "tool_use", id: e.id, name: e.name, input: e.input });
      }
    }
    if (currentText) content.push({ type: "text", text: currentText });
    return {
      content,
      stopReason: turn.stopReason,
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  });
  const provider: LlmProvider = {
    name: "repair-mock",
    chat,
    chatStream,
    countTokens: vi.fn(),
    attachmentLimits: anthropicAttachmentLimits,
  };
  return { provider, chatCalls, streamCalls };
}

describe("in-loop model-misbehavior repair", () => {
  it("empty end_turn → continuation prompt → next iteration completes; the prompt persists and replays unchanged", async () => {
    const { provider, streamCalls } = repairStreamProvider([
      { kind: "stream", events: [], stopReason: "end_turn" },
      {
        kind: "stream",
        events: [{ type: "text_delta", text: "ok now" }],
        stopReason: "end_turn",
      },
      {
        kind: "stream",
        events: [{ type: "text_delta", text: "next reply" }],
        stopReason: "end_turn",
      },
    ]);
    const collected: StreamEvent[] = [];

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async (e) => {
        collected.push(e);
      },
    });

    expect(result.text).toBe("ok now");
    expect(result.iterations).toBe(2);
    expect(result.degraded).toBeUndefined();
    // Two LLM stream calls.
    expect(streamCalls).toHaveLength(2);
    // The continuation prompt the second iteration sent is the message the
    // turn persists, ahead of the reply bound to it.
    const continuation: Message = {
      role: "user",
      content: [{ type: "text", text: "Please complete your response.", harness: "continuation" }],
    };
    const secondCallMessages = streamCalls[1]?.messages ?? [];
    expect(secondCallMessages).toEqual([{ role: "user", content: "hi" }, continuation]);
    expect(result.newMessages).toEqual([
      continuation,
      { role: "assistant", content: [{ type: "text", text: "ok now" }] },
    ]);

    // The next turn, loaded from those rows, replays the request the reply
    // was bound to unchanged and appends to it.
    const history: Message[] = [{ role: "user", content: "hi" }, ...result.newMessages];
    await testLoop({
      provider,
      messages: [...history, { role: "user", content: "and then?" }],
      tools: new ToolRegistry(),
    });
    expect(streamCalls[2]?.messages.slice(0, history.length)).toEqual(history);
  });

  it("empty end_turn twice → degrade with empty_end_turn subtype", async () => {
    const { provider } = repairStreamProvider([
      { kind: "stream", events: [], stopReason: "end_turn" },
      { kind: "stream", events: [], stopReason: "end_turn" },
    ]);

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
    });

    expect(result.degraded).toEqual({
      reason: "model returned an empty turn",
      subtype: "empty_end_turn",
    });
    expect(result.iterations).toBe(2);
    // Neither empty reply persists, and so neither does the continuation
    // prompt: no kept reply is bound to it, and the turn must not end on it.
    expect(result.newMessages).toEqual([]);
  });

  it("an empty end_turn on the last allowed iteration persists no continuation prompt", async () => {
    // The prompt is pushed, the iteration cap ends the loop before any
    // request carries it, and the degrade must not persist it.
    const { provider, streamCalls } = repairStreamProvider([
      { kind: "stream", events: [], stopReason: "end_turn" },
    ]);

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      maxIterations: 1,
    });

    expect(streamCalls).toHaveLength(1);
    expect(result.degraded).toEqual({ reason: "iteration_cap", subtype: null });
    expect(result.newMessages).toEqual([]);
  });

  it("stream truncation (ProviderProtocolError) → non-streaming replay → success", async () => {
    const protocolErr = new ProviderProtocolError(
      "tool args failed to parse",
      new SyntaxError("unexpected token"),
    );
    const { provider, chatCalls, streamCalls } = repairStreamProvider([
      { kind: "throw", error: protocolErr },
      {
        kind: "stream",
        events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "hi" } }],
        stopReason: "tool_use",
      },
      {
        kind: "stream",
        events: [{ type: "text_delta", text: "done" }],
        stopReason: "end_turn",
      },
    ]);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );
    const turnLogger = mock<Logger>();
    const collected: StreamEvent[] = [];

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools,
      onEvent: async (e) => {
        collected.push(e);
      },
      turnLogger,
    });

    expect(result.degraded).toBeUndefined();
    expect(result.text).toBe("done");
    // Iteration count: the failed-stream + non-streaming-replay is ONE
    // iteration (replay supplies the content the stream couldn't), then
    // the follow-up iteration that produces the final text. Two total.
    expect(result.iterations).toBe(2);
    // chat() was called once for the replay; chatStream() called for
    // the initial throw + the final-text iteration.
    expect(chatCalls).toHaveLength(1);
    expect(streamCalls).toHaveLength(2);
    // The recovered tool_start was forwarded onto the stream so
    // streaming delivery sees the tool_use that the failed stream never
    // emitted.
    expect(collected.some((e) => e.type === "tool_start" && e.id === "t1")).toBe(true);
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent.repair",
        subtype: "stream_truncation",
        instructions: { kind: "stream_replay" },
      }),
      expect.any(String),
    );
  });

  it("transport-layer error during stream replay propagates untouched (not classified as degrade)", async () => {
    const protocolErr1 = new ProviderProtocolError("first", new Error("boom"));
    const { provider } = repairStreamProvider([{ kind: "throw", error: protocolErr1 }]);
    // Override chat() to also throw a Class A error — the design says
    // Class A handling resumes if the replay itself fails. The error
    // must propagate to the caller (NOT be caught and turned into
    // degrade — that's Class A's job).
    const replayErr = Object.assign(new Error("upstream 502"), { status: 502 });
    (provider.chat as ReturnType<typeof vi.fn>).mockReset();
    (provider.chat as ReturnType<typeof vi.fn>).mockRejectedValue(replayErr);

    await expect(
      testLoop({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
      }),
    ).rejects.toBe(replayErr);
  });

  it("ProviderProtocolError during stream replay → degrade with stream_truncation subtype", async () => {
    // First streaming attempt throws a parse error → repair consumes the
    // stream-truncation budget and invokes chat() for the replay. The
    // replay ALSO throws ProviderProtocolError (model still couldn't emit
    // clean tool-arg JSON). Per design/agent-resilience.md, this maps to
    // a degrade with the matching subtype — NOT an `errored` off-ramp.
    const streamErr = new ProviderProtocolError("first", new Error("boom"));
    const replayErr = new ProviderProtocolError("replay-too", new Error("still bad"));
    const { provider } = repairStreamProvider([{ kind: "throw", error: streamErr }]);
    (provider.chat as ReturnType<typeof vi.fn>).mockReset();
    (provider.chat as ReturnType<typeof vi.fn>).mockRejectedValue(replayErr);
    const turnLogger = mock<Logger>();

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      turnLogger,
    });

    expect(result.degraded).toEqual({
      reason: "non-streaming replay still could not parse tool-call arguments",
      subtype: "stream_truncation",
    });
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "agent.degrade", subtype: "stream_truncation" }),
      expect.any(String),
    );
  });

  it("tool arguments cut off at the output cap → max_tokens degrade, no replay", async () => {
    // Unfinished JSON, not malformed: a replay sends the same request into
    // the same cap and re-bills the whole input for nothing.
    const cutOff = new ToolArgsCutOffError(new ProviderProtocolError("first", new Error("eof")));
    const { provider, chatCalls } = repairStreamProvider([{ kind: "throw", error: cutOff }]);

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "write the essay to a file" }],
      tools: new ToolRegistry(),
    });

    expect(chatCalls).toHaveLength(0);
    expect(result.degraded).toEqual({
      reason: "reply hit the output token limit during a tool call",
      subtype: "max_tokens",
    });
    expect(result.newMessages).toEqual([]);
  });

  it("stream replay whose arguments are cut off at the cap → max_tokens degrade", async () => {
    const streamErr = new ProviderProtocolError("first", new Error("boom"));
    const replayErr = new ToolArgsCutOffError(
      new ProviderProtocolError("replay", new Error("eof")),
    );
    const { provider } = repairStreamProvider([{ kind: "throw", error: streamErr }]);
    vi.mocked(provider.chat).mockReset();
    vi.mocked(provider.chat).mockRejectedValue(replayErr);

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
    });

    expect(result.degraded).toEqual({
      reason: "non-streaming replay hit the output token limit during a tool call",
      subtype: "max_tokens",
    });
  });

  // A replay that parses still reaches the post-stream classifier: its
  // trailing tool call is the one the cap cut off, so it is answered rather
  // than run, exactly as on the streaming path.
  it("stream replay that stops at max_tokens with a tool call → answered, never run", async () => {
    const { provider, chatCalls } = repairStreamProvider([
      { kind: "throw", error: new ProviderProtocolError("first", new Error("boom")) },
      {
        kind: "stream",
        events: [{ type: "tool_start", id: "t1", name: "write", input: { content: "half" } }],
        stopReason: "max_tokens",
      },
      {
        kind: "stream",
        events: [{ type: "text_delta", text: "smaller next time" }],
        stopReason: "end_turn",
      },
    ]);
    const handler = vi.fn(async () => ok("written"));
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "write",
        description: "write",
        schema: z.object({ content: z.string() }),
        handler,
      }),
    );

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "write it" }],
      tools,
    });

    expect(chatCalls).toHaveLength(1);
    expect(handler).not.toHaveBeenCalled();
    expect(result.degraded).toBeUndefined();
    expect(result.text).toBe("smaller next time");
    const answer = expectDefined(result.newMessages[1], "tool result turn");
    expect(answer.content).toEqual([
      expect.objectContaining({ type: "tool_result", toolUseId: "t1", isError: true }),
    ]);
  });

  it("stream replay that stops at max_tokens with text → kept and marked as truncated", async () => {
    const { provider } = repairStreamProvider([
      { kind: "throw", error: new ProviderProtocolError("first", new Error("boom")) },
      {
        kind: "stream",
        events: [{ type: "text_delta", text: "The answer starts here" }],
        stopReason: "max_tokens",
      },
    ]);
    const collected: StreamEvent[] = [];

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "explain" }],
      tools: new ToolRegistry(),
      onEvent: async (e) => {
        collected.push(e);
      },
    });

    const notice = "\n\n[Reply cut off: it reached the model's output limit.]";
    expect(result.truncated).toBe(true);
    expect(result.newMessages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "The answer starts here" },
          { type: "text", text: notice, harness: "truncation_notice" },
        ],
      },
    ]);
    // The replay's own text never streams; the notice still does.
    expect(collected).toEqual([{ type: "text_delta", text: notice }]);
  });

  it("RefusalError during stream replay → degrade with refusal subtype", async () => {
    // First streaming attempt throws a parse error → repair invokes
    // chat() for the replay. The replay throws RefusalError (model
    // refused the policy-light path of the non-streaming retry).
    // Maps to degrade with the refusal subtype, not `errored`.
    const streamErr = new ProviderProtocolError("first", new Error("boom"));
    const replayRefusal = new RefusalError("policy");
    const { provider } = repairStreamProvider([{ kind: "throw", error: streamErr }]);
    (provider.chat as ReturnType<typeof vi.fn>).mockReset();
    (provider.chat as ReturnType<typeof vi.fn>).mockRejectedValue(replayRefusal);
    const turnLogger = mock<Logger>();

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      turnLogger,
    });

    expect(result.degraded).toEqual({
      reason: "model refused the non-streaming replay",
      subtype: "refusal",
    });
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "agent.degrade", subtype: "refusal" }),
      expect.any(String),
    );
  });

  it("two consecutive ProviderProtocolErrors → degrade after budget exhausted", async () => {
    const err1 = new ProviderProtocolError("first", new Error("boom"));
    const err2 = new ProviderProtocolError("second", new Error("boom"));
    const { provider } = repairStreamProvider([
      { kind: "throw", error: err1 },
      // The first error consumes the budget and triggers a non-streaming
      // replay via chat(). Make chat() succeed cleanly, then have the
      // SECOND streaming iteration throw a fresh ProviderProtocolError —
      // budget exhausted, degrade.
      {
        kind: "stream",
        events: [{ type: "tool_start", id: "t1", name: "echo", input: {} }],
        stopReason: "tool_use",
      },
      { kind: "throw", error: err2 },
    ]);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "echo",
        description: "echo",
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools,
    });

    expect(result.degraded).toEqual({
      reason: "streamed tool-call arguments could not be parsed",
      subtype: "stream_truncation",
    });
  });

  it("anthropic-style refusal stopReason → immediate degrade, no repair attempt", async () => {
    const { provider, streamCalls } = repairStreamProvider([
      { kind: "stream", events: [], stopReason: "refusal" },
    ]);

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "naughty" }],
      tools: new ToolRegistry(),
    });

    expect(result.degraded).toEqual({
      reason: "model returned a policy refusal",
      subtype: "refusal",
    });
    // Exactly one LLM call — refusal does not consume continuation budget.
    expect(streamCalls).toHaveLength(1);
    expect(result.iterations).toBe(1);
  });

  it("context_overflow stopReason with no content → immediate degrade, no continuation prompt", async () => {
    // The dangerous shape: an overflow that emitted nothing. Read as an
    // empty `end_turn` it would earn a continuation prompt, which appends
    // tokens to a window that just overflowed; read as `max_tokens` it would
    // degrade with the wrong subtype and advice. Neither happens — one stream
    // call, then a `context_overflow` degrade.
    const { provider, streamCalls } = repairStreamProvider([
      { kind: "stream", events: [], stopReason: "context_overflow" },
    ]);

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "the tenth turn of a huge conversation" }],
      tools: new ToolRegistry(),
    });

    expect(result.degraded).toEqual({
      reason: "request exceeded the model's context window",
      subtype: "context_overflow",
    });
    expect(streamCalls).toHaveLength(1);
    expect(result.iterations).toBe(1);
    // Nothing persistable: no blank assistant message, no synthetic prompt.
    expect(result.newMessages).toHaveLength(0);
    expect(result.text).toBe("");
  });

  it("context_overflow stopReason with partial content → degrade; the fragment is not persisted", async () => {
    const { provider } = repairStreamProvider([
      {
        kind: "stream",
        events: [{ type: "text_delta", text: "Here are the first three of the ten items you as" }],
        stopReason: "context_overflow",
      },
    ]);

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "list ten things" }],
      tools: new ToolRegistry(),
    });

    expect(result.degraded).toEqual({
      reason: "request exceeded the model's context window",
      subtype: "context_overflow",
    });
    // A truncated answer must not land in history looking complete — the
    // orchestrator's apology replaces it.
    expect(result.newMessages).toHaveLength(0);
    expect(result.text).toBe("");
  });

  it("context_overflow degrades even mid-turn, with completed tool iterations still persisted", async () => {
    // Overflow can arrive after real work has landed. The prior iteration's
    // tool_use / tool_result pair completed and stays; only the overflowing
    // iteration is dropped.
    const { provider } = repairStreamProvider([
      {
        kind: "stream",
        events: [{ type: "tool_start", id: "t1", name: "echo", input: {} }],
        stopReason: "tool_use",
      },
      { kind: "stream", events: [], stopReason: "context_overflow" },
    ]);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "echo",
        description: "echo",
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "echo then answer" }],
      tools,
    });

    expect(result.degraded?.subtype).toBe("context_overflow");
    expect(result.iterations).toBe(2);
    expect(result.newMessages).toEqual([
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "echo", input: {} }] },
      { role: "user", content: [{ type: "tool_result", toolUseId: "t1", content: "ok" }] },
    ]);
  });

  it("openai-compat RefusalError thrown from stream → degrade with refusal subtype", async () => {
    // FallbackLlmProvider treats RefusalError as non-retriable (per
    // isRetriableProviderError) and propagates it through `chatStream`
    // — the loop catches it and the classifier routes to degrade.
    const refusal = new RefusalError("policy violation");
    const { provider } = repairStreamProvider([{ kind: "throw", error: refusal }]);
    const turnLogger = mock<Logger>();

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "naughty" }],
      tools: new ToolRegistry(),
      turnLogger,
    });

    expect(result.degraded).toEqual({
      reason: "model refused the request",
      subtype: "refusal",
    });
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "agent.degrade", subtype: "refusal" }),
      expect.any(String),
    );
  });

  it("budgets are independent: empty_end_turn fires then stream_truncation fires, both repair", async () => {
    const protocolErr = new ProviderProtocolError("oops", new Error("boom"));
    const { provider } = repairStreamProvider([
      // iteration 1: empty end_turn → repair via continuation prompt
      { kind: "stream", events: [], stopReason: "end_turn" },
      // iteration 2: stream throws → repair via non-streaming replay
      { kind: "throw", error: protocolErr },
      // chat() replay for iteration 2: tool_use, then iteration 3 completes
      {
        kind: "stream",
        events: [{ type: "tool_start", id: "t1", name: "echo", input: {} }],
        stopReason: "tool_use",
      },
      {
        kind: "stream",
        events: [{ type: "text_delta", text: "done" }],
        stopReason: "end_turn",
      },
    ]);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "echo",
        description: "echo",
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools,
    });

    expect(result.degraded).toBeUndefined();
    expect(result.text).toBe("done");
  });

  it("persistence boundary: the tool round persists; failing iterations and the prompt between them do not", async () => {
    // iteration 1: tool_use; iteration 2: empty end_turn (fails); iteration 3: empty end_turn (degrade)
    const { provider } = repairStreamProvider([
      {
        kind: "stream",
        events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "x" } }],
        stopReason: "tool_use",
      },
      { kind: "stream", events: [], stopReason: "end_turn" },
      { kind: "stream", events: [], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools,
    });

    expect(result.degraded?.subtype).toBe("empty_end_turn");
    // The successful tool round persists. Neither empty assistant from
    // iterations 2 and 3 does, and so neither does the continuation prompt
    // between them, which no kept reply answers.
    expect(result.newMessages).toEqual([
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "echo", input: { text: "x" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", toolUseId: "t1", content: "pong from x" }],
      },
    ]);
  });

  it("does not classify unrelated stream errors as model-misbehavior repairs", async () => {
    // A bare error with no Class C signal must propagate untouched —
    // it's Class A / B and the orchestrator translates it into the
    // appropriate retry decision.
    const transientErr = Object.assign(new Error("upstream 502"), { status: 502 });
    const { provider } = repairStreamProvider([{ kind: "throw", error: transientErr }]);

    await expect(
      testLoop({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
      }),
    ).rejects.toBe(transientErr);
  });
});

// --- Loop pathology fingerprint (Class D) ---

describe("loop-pathology fingerprint", () => {
  function readOnlyTool() {
    return defineTool({
      retry: "safe",
      requires: "any_turn",
      name: "read_file",
      description: "read a file",
      schema: z.object({ path: z.string() }),
      sideEffectful: false,
      handler: async (input) => ok(`contents of ${input.path}`),
    });
  }

  function writeTool() {
    return defineTool({
      retry: "safe",
      requires: "any_turn",
      name: "write_file",
      description: "write a file",
      schema: z.object({ path: z.string() }),
      sideEffectful: true,
      handler: async (input) => ok(`wrote ${input.path}`),
    });
  }

  function toolUseTurn(toolName: string, id: string, input: unknown): MockStreamTurn {
    return {
      events: [{ type: "tool_start", id, name: toolName, input }],
      stopReason: "tool_use",
    };
  }

  it("consecutive trigger: three identical side-effect-free iterations → stuck_loop", async () => {
    const provider = mockStreamProvider([
      toolUseTurn("read_file", "t1", { path: "x.txt" }),
      toolUseTurn("read_file", "t2", { path: "x.txt" }),
      toolUseTurn("read_file", "t3", { path: "x.txt" }),
    ]);
    const tools = new ToolRegistry();
    tools.register(readOnlyTool());

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    expect(result.degraded).toEqual({ reason: "stuck_loop", subtype: "stuck_loop" });
    // Exactly three iterations — the trip fires at the end of iteration 3
    // before another LLM call is made.
    expect(result.iterations).toBe(3);
  });

  it("a side-effectful tool call resets the consecutive counter — three identical iterations do NOT trip", async () => {
    // Run the same iteration 4 times: an iteration with a write tool
    // produces a side effect; the consecutive counter must reset around
    // it so even though we see four identical fingerprints, no three
    // are consecutive among the side-effect-free runs.
    const provider = mockStreamProvider([
      toolUseTurn("write_file", "t1", { path: "x.txt" }),
      toolUseTurn("write_file", "t2", { path: "x.txt" }),
      toolUseTurn("write_file", "t3", { path: "x.txt" }),
      // Fourth iteration completes with end_turn so the loop exits
      // cleanly instead of running out of turns.
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    tools.register(writeTool());

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    // No trip — the loop completed naturally.
    expect(result.degraded).toBeUndefined();
    expect(result.text).toBe("done");
    expect(result.iterations).toBe(4);
  });

  it("mixed-side-effect iteration: one read + one write resets the consecutive counter", async () => {
    // Each iteration emits a read AND a write. `iterationHadSideEffect`
    // returns true if ANY tool call in the iteration had a side effect,
    // so the write makes the iteration count as progress and the
    // consecutive counter never accumulates — three identical iterations
    // must NOT trip stuck_loop.
    function mixedTurn(readId: string, writeId: string): MockStreamTurn {
      return {
        events: [
          { type: "tool_start", id: readId, name: "read_file", input: { path: "x.txt" } },
          { type: "tool_start", id: writeId, name: "write_file", input: { path: "x.txt" } },
        ],
        stopReason: "tool_use",
      };
    }
    const provider = mockStreamProvider([
      mixedTurn("r1", "w1"),
      mixedTurn("r2", "w2"),
      mixedTurn("r3", "w3"),
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    tools.register(readOnlyTool());
    tools.register(writeTool());

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    expect(result.degraded).toBeUndefined();
    expect(result.text).toBe("done");
    expect(result.iterations).toBe(4);
  });

  it("cumulative trigger: alternating A, B, A, B, A → stuck_loop_cumulative", async () => {
    // Two interleaved fingerprints; neither reaches three consecutive
    // but `A` accumulates five total side-effect-free occurrences and
    // trips the cumulative limit.
    const provider = mockStreamProvider([
      toolUseTurn("read_file", "t1", { path: "A" }),
      toolUseTurn("read_file", "t2", { path: "B" }),
      toolUseTurn("read_file", "t3", { path: "A" }),
      toolUseTurn("read_file", "t4", { path: "B" }),
      toolUseTurn("read_file", "t5", { path: "A" }),
      toolUseTurn("read_file", "t6", { path: "B" }),
      toolUseTurn("read_file", "t7", { path: "A" }),
      toolUseTurn("read_file", "t8", { path: "B" }),
      toolUseTurn("read_file", "t9", { path: "A" }),
    ]);
    const tools = new ToolRegistry();
    tools.register(readOnlyTool());

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    expect(result.degraded).toEqual({
      reason: "stuck_loop",
      subtype: "stuck_loop_cumulative",
    });
    // A appears at iterations 1, 3, 5, 7, 9 — the fifth occurrence trips
    // the cumulative limit at iteration 9.
    expect(result.iterations).toBe(9);
  });

  it("varying args (a.txt, b.txt, c.txt) do NOT trip — different fingerprints", async () => {
    // Three side-effect-free iterations against different paths is
    // legitimate read-only exploration, not a stuck loop. The
    // fingerprint must include args; name-only hashing would false-
    // positive on this sequence.
    const provider = mockStreamProvider([
      toolUseTurn("read_file", "t1", { path: "a.txt" }),
      toolUseTurn("read_file", "t2", { path: "b.txt" }),
      toolUseTurn("read_file", "t3", { path: "c.txt" }),
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    tools.register(readOnlyTool());

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "explore" }],
      tools,
    });

    expect(result.degraded).toBeUndefined();
    expect(result.text).toBe("done");
    expect(result.iterations).toBe(4);
  });

  it("identical tool calls with differing assistant text prefixes still match — text excluded from the hash", async () => {
    // Two iterations emit the same read_file call but with different
    // hedging preambles before the tool_use. The fingerprint excludes
    // text, so the same fingerprint accumulates across both iterations.
    // Add a third identical iteration with NO text to push past the
    // three-consecutive threshold.
    const provider = mockStreamProvider([
      {
        events: [
          { type: "text_delta", text: "Let me check… " },
          { type: "tool_start", id: "t1", name: "read_file", input: { path: "x" } },
        ],
        stopReason: "tool_use",
      },
      {
        events: [
          { type: "text_delta", text: "Hmm, let me re-read. " },
          { type: "tool_start", id: "t2", name: "read_file", input: { path: "x" } },
        ],
        stopReason: "tool_use",
      },
      toolUseTurn("read_file", "t3", { path: "x" }),
    ]);
    const tools = new ToolRegistry();
    tools.register(readOnlyTool());

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "check" }],
      tools,
    });

    expect(result.degraded).toEqual({ reason: "stuck_loop", subtype: "stuck_loop" });
    expect(result.iterations).toBe(3);
  });

  it("parallel-tool emission order does not move the fingerprint — sort-stable", async () => {
    // Two iterations emit the same two tool calls in opposite orders.
    // The third iteration matches one of them. All three must hash to
    // the same fingerprint and trip the consecutive threshold.
    const provider = mockStreamProvider([
      {
        events: [
          { type: "tool_start", id: "t1a", name: "read_file", input: { path: "a" } },
          { type: "tool_start", id: "t1b", name: "list_files", input: { path: "/" } },
        ],
        stopReason: "tool_use",
      },
      {
        events: [
          { type: "tool_start", id: "t2a", name: "list_files", input: { path: "/" } },
          { type: "tool_start", id: "t2b", name: "read_file", input: { path: "a" } },
        ],
        stopReason: "tool_use",
      },
      {
        events: [
          { type: "tool_start", id: "t3a", name: "read_file", input: { path: "a" } },
          { type: "tool_start", id: "t3b", name: "list_files", input: { path: "/" } },
        ],
        stopReason: "tool_use",
      },
    ]);
    const tools = new ToolRegistry();
    tools.register(readOnlyTool());
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "list_files",
        description: "list",
        schema: z.object({ path: z.string() }),
        sideEffectful: false,
        handler: async (input) => ok(`listing of ${input.path}`),
      }),
    );

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    expect(result.degraded).toEqual({ reason: "stuck_loop", subtype: "stuck_loop" });
    expect(result.iterations).toBe(3);
  });

  it("tool without sideEffectful flag defaults to true (fail-safe) — does NOT trip", async () => {
    // A tool declared with no `sideEffectful` field defaults to "yes,
    // side-effectful" at the consumer level. Three identical iterations
    // with such a tool must NOT trip the consecutive trigger — that's
    // the fail-safe guarantee third-party tools depend on.
    const unflaggedTool = defineTool({
      retry: "safe",
      requires: "any_turn",
      name: "mystery",
      description: "no flag",
      schema: z.object({}),
      handler: async () => ok("ok"),
    });
    expect(unflaggedTool.sideEffectful).toBeUndefined();

    const provider = mockStreamProvider([
      toolUseTurn("mystery", "t1", {}),
      toolUseTurn("mystery", "t2", {}),
      toolUseTurn("mystery", "t3", {}),
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    tools.register(unflaggedTool);

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    expect(result.degraded).toBeUndefined();
    expect(result.iterations).toBe(4);
  });

  it("errored tool calls (no real side effect) still count toward the fingerprint counter", async () => {
    // An iteration whose tool handler throws produces an isError
    // tool_result — no real side effect on the world. The "free upside"
    // path: identical malformed-args sequences should trip Class D
    // rather than burning to the iteration cap. The tool is declared
    // sideEffectful: true (its successful path WOULD affect state) so
    // this also proves the side-effect gate looks at isError, not the
    // spec flag in isolation.
    const erroringTool = defineTool({
      retry: "safe",
      requires: "any_turn",
      name: "writer",
      description: "writes",
      schema: z.object({ path: z.string() }),
      sideEffectful: true,
      handler: async () => {
        throw new Error("write failed");
      },
    });
    const provider = mockStreamProvider([
      toolUseTurn("writer", "t1", { path: "x" }),
      toolUseTurn("writer", "t2", { path: "x" }),
      toolUseTurn("writer", "t3", { path: "x" }),
    ]);
    const tools = new ToolRegistry();
    tools.register(erroringTool);

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    expect(result.degraded).toEqual({ reason: "stuck_loop", subtype: "stuck_loop" });
    expect(result.iterations).toBe(3);
  });

  it("persistence boundary: trip iteration's tool_use + tool_result pair is NOT persisted; prior identical iterations ARE", async () => {
    // Class D consecutive trip on iteration 3. The first two iterations
    // produced their own (identical, side-effect-free) tool_use +
    // tool_result pairs that lived to completion — they ARE persisted.
    // The third iteration is the one whose response triggered the
    // degrade and per design/agent-resilience.md → Persistence boundary
    // on a degraded turn, must NOT be persisted.
    const provider = mockStreamProvider([
      toolUseTurn("read_file", "t1", { path: "x.txt" }),
      toolUseTurn("read_file", "t2", { path: "x.txt" }),
      toolUseTurn("read_file", "t3", { path: "x.txt" }),
    ]);
    const tools = new ToolRegistry();
    tools.register(readOnlyTool());

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    expect(result.degraded).toEqual({ reason: "stuck_loop", subtype: "stuck_loop" });
    // Iterations 1 and 2: assistant tool_use + user tool_result each.
    // Iteration 3 (the trip) contributes nothing to newMessages.
    expect(result.newMessages).toHaveLength(4);
    expect(result.newMessages[0]).toEqual({
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: "read_file", input: { path: "x.txt" } }],
    });
    expect(result.newMessages[1]).toEqual({
      role: "user",
      content: [{ type: "tool_result", toolUseId: "t1", content: "contents of x.txt" }],
    });
    expect(result.newMessages[2]).toEqual({
      role: "assistant",
      content: [{ type: "tool_use", id: "t2", name: "read_file", input: { path: "x.txt" } }],
    });
    expect(result.newMessages[3]).toEqual({
      role: "user",
      content: [{ type: "tool_result", toolUseId: "t2", content: "contents of x.txt" }],
    });
    // Negative assertion: the trip iteration's id (t3) appears in no
    // persisted message — neither as tool_use nor as tool_result.
    const serialized = JSON.stringify(result.newMessages);
    expect(serialized).not.toContain("t3");
  });
});

// --- Volume-cluster trigger (Class D, per-tool budget) ---

describe("volume-cluster trigger", () => {
  function budgetedTool(name: string, budget: number, sideEffectful = false) {
    return defineTool({
      retry: "safe",
      requires: "any_turn",
      name,
      description: `mock ${name}`,
      schema: z.object({ q: z.string() }),
      parallelSafe: true,
      sideEffectful,
      invocationBudget: budget,
      handler: async (input) => ok(`result for ${input.q}`),
    });
  }

  function toolUseTurn(toolName: string, id: string, input: unknown): MockStreamTurn {
    return {
      events: [{ type: "tool_start", id, name: toolName, input }],
      stopReason: "tool_use",
    };
  }

  it("budget=2 admits the first 2 iterations, intercepts the 3rd batch with synthetic tool_result", async () => {
    // Three sequential iterations each call the same budgeted tool —
    // three batches. The first two execute; the third batch intercepts
    // before the handler runs. budget counts iterations (batches), not
    // individual calls.
    const provider = mockStreamProvider([
      toolUseTurn("img", "t1", { q: "a" }),
      toolUseTurn("img", "t2", { q: "b" }),
      toolUseTurn("img", "t3", { q: "c" }),
      // Fourth turn: model gives up and replies in text after seeing the intercept.
      { events: [{ type: "text_delta", text: "ok" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    // Real-tool handler that ran for "a" and "b" appears as a successful
    // tool_result; t3's synthetic is `isError: true`.
    tools.register(budgetedTool("img", 2));

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    expect(result.degraded).toBeUndefined();
    expect(result.iterations).toBe(4);
    // Pull out tool_result blocks across the persisted history.
    const toolResults = result.newMessages
      .filter((m) => m.role === "user")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b.type === "tool_result");
    expect(toolResults).toHaveLength(3);
    const byId = new Map(
      toolResults.map((r) => [
        (r as { toolUseId: string }).toolUseId,
        r as { toolUseId: string; isError?: boolean; content: unknown },
      ]),
    );
    expect(byId.get("t1")?.isError).toBeUndefined();
    expect(byId.get("t2")?.isError).toBeUndefined();
    expect(byId.get("t3")?.isError).toBe(true);
    // Synthetic carries the intercepted tool_use's id (Anthropic pairing).
    expect(byId.get("t3")?.toolUseId).toBe("t3");
    // The nudge is tagged harness-authored; real results carry no tag.
    expect(byId.get("t3")).toMatchObject({ harness: "volume_nudge" });
    expect(byId.get("t1")).not.toHaveProperty("harness");
  });

  it("counter persists across mixed-outcome sequences — successes do not reset", async () => {
    // Same budget=2 but the first two calls succeed; the 3rd would still
    // be intercepted. A failure-only counter would mistakenly reset on
    // each success — this pins the volume framing.
    const provider = mockStreamProvider([
      toolUseTurn("img", "t1", { q: "a" }),
      toolUseTurn("img", "t2", { q: "b" }),
      toolUseTurn("img", "t3", { q: "c" }),
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    tools.register(budgetedTool("img", 2)); // handler always succeeds

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    expect(result.degraded).toBeUndefined();
    const toolResults = result.newMessages
      .filter((m) => m.role === "user")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b.type === "tool_result");
    // 2 successes + 1 intercept (the 3rd call's synthetic isError).
    expect(toolResults.filter((r) => "isError" in r && r.isError === true)).toHaveLength(1);
    expect(toolResults.filter((r) => !("isError" in r && r.isError === true))).toHaveLength(2);
  });

  it("different tools have independent counters — exceeding one budget doesn't penalize another", async () => {
    // img budget=2, search budget=5. Three img calls in a row — third
    // intercepts. A subsequent search call must execute, not get caught
    // by img's exhausted budget.
    const provider = mockStreamProvider([
      toolUseTurn("img", "t1", { q: "a" }),
      toolUseTurn("img", "t2", { q: "b" }),
      toolUseTurn("img", "t3", { q: "c" }),
      toolUseTurn("search", "s1", { q: "x" }),
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    tools.register(budgetedTool("img", 2));
    tools.register(budgetedTool("search", 5));

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    const toolResults = result.newMessages
      .filter((m) => m.role === "user")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b.type === "tool_result");
    const byId = new Map(toolResults.map((r) => [(r as { toolUseId: string }).toolUseId, r]));
    expect(byId.get("t3")).toMatchObject({ isError: true });
    // search ran normally — not intercepted, not isError.
    const s1 = byId.get("s1");
    expect(s1).toBeDefined();
    expect((s1 as { isError?: boolean }).isError).toBeUndefined();
  });

  it("turn scope is initialLength-bounded — prior-turn tool_uses do not contribute to this turn's batch counter", async () => {
    // The turn-boundary test above proves the counter resets between
    // turns. This one pins that the history's own tool_uses don't count
    // either: only what the turn appended does, so its first `img` call
    // is batch 1, not batch 3.
    const priorMessages: Message[] = [
      { role: "user", content: "earlier request" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "prior1", name: "img", input: { q: "p1" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", toolUseId: "prior1", content: "ok" }],
      },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "prior2", name: "img", input: { q: "p2" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", toolUseId: "prior2", content: "ok" }],
      },
      { role: "user", content: "now go" },
    ];

    const provider = mockStreamProvider([
      toolUseTurn("img", "new1", { q: "new" }),
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    tools.register(budgetedTool("img", 2));

    const result = await testLoop({
      provider,
      messages: priorMessages,
      tools,
    });

    // new1 is the first `img` batch of this turn, so it is not intercepted.
    const toolResults = result.newMessages
      .filter((m) => m.role === "user")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b.type === "tool_result");
    const new1 = toolResults.find((r) => (r as { toolUseId: string }).toolUseId === "new1");
    expect(new1).toBeDefined();
    expect((new1 as { isError?: boolean }).isError).toBeUndefined();
  });

  it("single iteration with N parallel calls is one batch — all admit regardless of N vs budget", async () => {
    // User-requested batch: "generate 10 images" in one shot. budget=2.
    // The model emits 10 parallel-safe img tool_uses in one iteration.
    // Per-batch counter: this is 1 batch (the model made one decision
    // to call img with 10 args). All 10 execute. The cluster trigger
    // targets the across-iteration decision loop, not within-iteration
    // parallelism.
    const parallelBlocks = Array.from({ length: 10 }, (_, i) => ({
      type: "tool_start" as const,
      id: `p${i + 1}`,
      name: "img",
      input: { q: `image ${i + 1}` },
    }));
    const provider = mockStreamProvider([
      { events: parallelBlocks, stopReason: "tool_use" },
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    tools.register(budgetedTool("img", 2));

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "generate 10 images" }],
      tools,
    });

    expect(result.degraded).toBeUndefined();
    const toolResults = result.newMessages
      .filter((m) => m.role === "user")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b.type === "tool_result");
    expect(toolResults).toHaveLength(10);
    // All 10 ran — none have isError set.
    const errors = toolResults.filter(
      (r) => "isError" in r && (r as { isError?: boolean }).isError === true,
    );
    expect(errors).toHaveLength(0);
  });

  it("parallel batch intercept: all blocks of the over-budget batch get the synthetic tool_result", async () => {
    // Two prior iterations consumed the budget (=2). A third iteration
    // emits 3 parallel calls — the WHOLE batch intercepts (all 3),
    // and the model receives three synthetic isError tool_results.
    const provider = mockStreamProvider([
      toolUseTurn("img", "t1", { q: "a" }),
      toolUseTurn("img", "t2", { q: "b" }),
      {
        events: [
          { type: "tool_start", id: "p1", name: "img", input: { q: "c" } },
          { type: "tool_start", id: "p2", name: "img", input: { q: "d" } },
          { type: "tool_start", id: "p3", name: "img", input: { q: "e" } },
        ],
        stopReason: "tool_use",
      },
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    tools.register(budgetedTool("img", 2));

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    expect(result.degraded).toBeUndefined();
    const toolResults = result.newMessages
      .filter((m) => m.role === "user")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b.type === "tool_result");
    const byId = new Map(toolResults.map((r) => [(r as { toolUseId: string }).toolUseId, r]));
    expect((byId.get("t1") as { isError?: boolean }).isError).toBeUndefined();
    expect((byId.get("t2") as { isError?: boolean }).isError).toBeUndefined();
    // All three parallel blocks in the over-budget batch intercept.
    expect(byId.get("p1")).toMatchObject({ isError: true });
    expect(byId.get("p2")).toMatchObject({ isError: true });
    expect(byId.get("p3")).toMatchObject({ isError: true });
  });

  it("composes with the fingerprint: cluster intercept → repeat-args → stuck_loop degrade", async () => {
    // budget=2 admits 2 calls of img(args=A). Iter 3 emits img(args=A)
    // again — INTERCEPTED (not executed). Iter 4 and 5 also emit
    // img(args=A) — also intercepted. The fingerprint sees three
    // consecutive iterations with the same (name, args) hash and no
    // side effect (intercepts are isError: true). consecutiveCount
    // reaches 3 and the loop degrades on stuck_loop.
    const provider = mockStreamProvider([
      toolUseTurn("img", "t1", { q: "same" }),
      toolUseTurn("img", "t2", { q: "same" }),
      toolUseTurn("img", "t3", { q: "same" }), // intercepted (count=3)
      toolUseTurn("img", "t4", { q: "same" }), // intercepted (count=4)
      toolUseTurn("img", "t5", { q: "same" }), // intercepted (count=5)
    ]);
    const tools = new ToolRegistry();
    // sideEffectful: true so the first two successful runs reset the
    // consecutive counter; once interception kicks in, all iterations
    // are isError: true → no side effect → fingerprint accumulates.
    tools.register(budgetedTool("img", 2, true));

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    // Iterations 1, 2 succeed. Iter 3 intercept = no side effect, fp
    // consecutive=1. Iter 4 = consecutive=2. Iter 5 = consecutive=3
    // → stuck_loop trip.
    expect(result.degraded).toEqual({ reason: "stuck_loop", subtype: "stuck_loop" });
  });

  it("an unknown tool is answered with its own error, not budgeted", async () => {
    const provider = mockStreamProvider([
      toolUseTurn("nope", "u1", { q: "x" }),
      { events: [{ type: "text_delta", text: "k" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry(); // empty

    await testLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });
  });
});

// Every turn after the first reloads the transcript from `messages.content`,
// whose store boundary returns a tool_use input with sorted keys at every
// depth. The loop has to append the same bytes within the turn, or each later
// request re-sends that call differently and the prompt cache misses from it
// on. See design/prompt-caching.md → Canonical Tool Inputs.
describe("canonical tool inputs", () => {
  /** The model's emission order, unsorted at both depths. */
  function emittedInput(): Record<string, unknown> {
    return {
      prompt: "a cat",
      model: "flux",
      options: { seed: 7, guidance_scale: 3, loras: [{ weight: 1, path: "x" }] },
      aspect_ratio: "1:1",
    };
  }
  const CANONICAL =
    '{"aspect_ratio":"1:1","model":"flux","options":{"guidance_scale":3,"loras":[{"path":"x","weight":1}],"seed":7},"prompt":"a cat"}';

  function recordingTool(): { tools: ToolRegistry; received: unknown[] } {
    const received: unknown[] = [];
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "generate_image",
        description: "draws",
        schema: z.record(z.string(), z.unknown()),
        handler: async (input) => {
          received.push(input);
          return ok("ok");
        },
      }),
    );
    return { tools, received };
  }

  /** The first tool_use block's `input`, serialized as it goes on the wire. */
  function serializedInput(content: Message["content"] | undefined): string {
    const block = Array.isArray(content) ? content.find((b) => b.type === "tool_use") : undefined;
    if (block?.type !== "tool_use") throw new Error("expected a tool_use block");
    return JSON.stringify(block.input);
  }

  it("streams a tool call into the transcript in canonical key order", async () => {
    const { provider, streamCalls } = repairStreamProvider([
      {
        kind: "stream",
        events: [{ type: "tool_start", id: "t1", name: "generate_image", input: emittedInput() }],
        stopReason: "tool_use",
      },
      { kind: "stream", events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const { tools, received } = recordingTool();

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "draw a cat" }],
      tools,
    });

    // The request that follows the call within the turn, and the message
    // persisted for every later turn, carry the same canonical bytes.
    const followUp = expectDefined(streamCalls[1], "follow-up request");
    expect(serializedInput(followUp.messages[1]?.content)).toBe(CANONICAL);
    expect(serializedInput(result.newMessages[0]?.content)).toBe(CANONICAL);
    // The handler gets the transcript's block: the values the model sent, in
    // canonical key order.
    expect(received.map((input) => JSON.stringify(input))).toEqual([CANONICAL]);
  });

  it("puts a tool call recovered by the non-streaming replay in canonical key order", async () => {
    const { provider, chatCalls, streamCalls } = repairStreamProvider([
      {
        kind: "throw",
        error: new ProviderProtocolError("tool args failed to parse", new SyntaxError("bad")),
      },
      {
        kind: "stream",
        events: [{ type: "tool_start", id: "t1", name: "generate_image", input: emittedInput() }],
        stopReason: "tool_use",
      },
      { kind: "stream", events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const { tools, received } = recordingTool();

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "draw a cat" }],
      tools,
    });

    expect(chatCalls).toHaveLength(1);
    const followUp = expectDefined(streamCalls[1], "follow-up request");
    expect(serializedInput(followUp.messages[1]?.content)).toBe(CANONICAL);
    expect(serializedInput(result.newMessages[0]?.content)).toBe(CANONICAL);
    expect(received.map((input) => JSON.stringify(input))).toEqual([CANONICAL]);
  });
});
describe("tool rejections", () => {
  const REJECTION = "path x is outside the workspace";

  function streamedToolUse(toolName: string, id: string, input: unknown): MockStreamTurn {
    return { events: [{ type: "tool_start", id, name: toolName, input }], stopReason: "tool_use" };
  }

  function writer(handler: () => Promise<ToolOutcome>) {
    return defineTool({
      retry: "safe",
      requires: "any_turn",
      name: "writer",
      description: "writes",
      schema: z.object({ path: z.string() }),
      sideEffectful: true,
      handler,
    });
  }

  it("counts a rejected side-effectful call as no progress, so repeating it trips Class D", async () => {
    const tools = new ToolRegistry();
    tools.register(writer(async () => reject(REJECTION)));
    const events: StreamEvent[] = [];

    const result = await testLoop({
      provider: mockStreamProvider([
        streamedToolUse("writer", "t1", { path: "x" }),
        streamedToolUse("writer", "t2", { path: "x" }),
        streamedToolUse("writer", "t3", { path: "x" }),
      ]),
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async (event) => {
        events.push(event);
      },
    });

    expect(result.degraded).toEqual({ reason: "stuck_loop", subtype: "stuck_loop" });
    expect(result.iterations).toBe(3);
    const streamed = events.filter((e) => e.type === "tool_result");
    expect(streamed).toHaveLength(3);
    for (const event of streamed) {
      expect(event).toEqual({
        type: "tool_result",
        name: "writer",
        output: `Error: ${REJECTION}`,
        isError: true,
      });
    }
  });
});

describe("transcript heads", () => {
  const SYSTEM = "sys";

  function echoTools(): ToolRegistry {
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );
    return tools;
  }

  const DROPPED_FOR_PREFIX: InputTransformation = {
    type: "thinking_dropped",
    reason: "prefix_binding_mismatch",
    path: "messages.1.content.0",
  };
  /** The degraded off-ramp's apology, as `degradedReply` appends it to the persisted rows. */
  const APOLOGY: Message = { role: "assistant", content: [{ type: "text", text: "Sorry." }] };

  it.each<{ name: string; turns: RepairTurn[]; apology: boolean }>([
    {
      name: "a plain reply",
      turns: [
        { kind: "stream", events: [{ type: "text_delta", text: "hi" }], stopReason: "end_turn" },
      ],
      apology: false,
    },
    {
      name: "a tool turn",
      turns: [
        {
          kind: "stream",
          events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "a" } }],
          stopReason: "tool_use",
        },
        { kind: "stream", events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
      ],
      apology: false,
    },
    {
      name: "a reply after the continuation prompt",
      turns: [
        { kind: "stream", events: [], stopReason: "end_turn" },
        { kind: "stream", events: [{ type: "text_delta", text: "ok" }], stopReason: "end_turn" },
      ],
      apology: false,
    },
    {
      name: "a reply cut off at the output cap, with its notice",
      turns: [
        {
          kind: "stream",
          events: [{ type: "text_delta", text: "Once" }],
          stopReason: "max_tokens",
        },
      ],
      apology: false,
    },
    {
      name: "a degraded reply after a tool round",
      turns: [
        {
          kind: "stream",
          events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "a" } }],
          stopReason: "tool_use",
        },
        { kind: "throw", error: new RefusalError("policy") },
      ],
      apology: true,
    },
    {
      name: "a degraded reply to a continuation prompt it doesn't persist",
      turns: [
        { kind: "stream", events: [], stopReason: "end_turn" },
        { kind: "throw", error: new RefusalError("policy") },
      ],
      apology: true,
    },
  ])(
    "heads $name with the head the next request sends over the persisted rows",
    async ({ turns, apology }) => {
      const tools = echoTools();
      const history: Message[] = [{ role: "user", content: "go" }];

      const result = await testLoop({
        provider: repairStreamProvider(turns).provider,
        messages: [...history],
        tools,
      });

      expect(result.degraded !== undefined).toBe(apology);
      const rows = apology ? [...result.newMessages, APOLOGY] : result.newMessages;
      const heads = rowHeads(result.requests, rows, {
        historyStart: "m1",
        compacted: false,
      });
      // As a later turn loads them: the history, then the rows.
      const transcript = [...history, ...rows];
      const base = baseDigest(SYSTEM, tools.definitions());
      const expected = rows.map((row, i) =>
        row.role === "assistant"
          ? {
              ...new TranscriptHasher().head(base, transcript.slice(0, history.length + i + 1)),
              base,
              historyStart: "m1",
              status: "intact",
            }
          : null,
      );
      expect(heads).toEqual(expected);
      expect(heads.filter((h) => h !== null).length).toBeGreaterThan(0);
    },
  );

  it("reads the transformations the non-streaming replay of a broken stream reports", async () => {
    const provider: LlmProvider = {
      name: "mock",
      // biome-ignore lint/correctness/useYield: a stream that fails before its first frame
      chatStream: vi.fn(async function* (): AsyncGenerator<ChatStreamFrame> {
        throw new ProviderProtocolError("bad tool JSON", new Error("parse"));
      }),
      chat: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "recovered" }],
        stopReason: "end_turn",
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
        inputTransformations: [DROPPED_FOR_PREFIX],
      }),
      countTokens: vi.fn(),
      attachmentLimits: anthropicAttachmentLimits,
    };

    const result = await testLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
    });

    expect(result.text).toBe("recovered");
    expect(result.requests.diverged).toBe(true);
  });
});

describe("runLlmIteration", () => {
  const params = {
    model: "m",
    system: "s",
    messages: [{ role: "user" as const, content: "hi" }],
    maxTokens: 64,
  };
  const protocolError = () =>
    new ProviderProtocolError("tool args failed to parse", new SyntaxError("x"));

  it("rethrows a stream's failure once the signal aborted, never classifying it", async () => {
    const controller = new AbortController();
    const failure = protocolError();
    const chat = vi.fn();
    // biome-ignore lint/correctness/useYield: a stream that fails before its first frame
    const chatStream = vi.fn(async function* () {
      controller.abort(new Error("cancelled"));
      throw failure;
    });

    await expect(
      runLlmIteration(
        providerWith({ chatStream, chat }),
        params,
        async () => undefined,
        freshBudgets(),
        logger,
        { signal: controller.signal },
      ),
    ).rejects.toBe(failure);
    expect(chat).not.toHaveBeenCalled();
  });

  it("rethrows the replay's failure once the signal aborted, never degrading on it", async () => {
    const controller = new AbortController();
    const refusal = new RefusalError("refused");
    // biome-ignore lint/correctness/useYield: a stream that fails before its first frame
    const chatStream = vi.fn(async function* () {
      throw protocolError();
    });
    const chat = vi.fn(async () => {
      controller.abort(new Error("cancelled"));
      throw refusal;
    });

    await expect(
      runLlmIteration(
        providerWith({ chatStream, chat }),
        params,
        async () => undefined,
        freshBudgets(),
        logger,
        { signal: controller.signal },
      ),
    ).rejects.toBe(refusal);
  });
});

describe("toolCallKey", () => {
  const writer = defineTool({
    retry: "safe",
    requires: "any_turn",
    name: "writer",
    description: "writes",
    schema: z.object({ path: z.string(), options: z.object({ mode: z.string() }).optional() }),
    handler: async () => ok("written"),
  });
  const at = { iteration: 1, position: 0 };
  const call = (input: unknown, id = "t1") => ({
    type: "tool_use" as const,
    id,
    name: "writer",
    input,
  });

  it("gives a re-run of a call its key, whatever id the model gave it", () => {
    const key = toolCallKey("turn-1", at, writer, call({ path: "a" }));
    expect(key).toMatch(/^turn-1:i1:p0:[0-9a-f]{16}$/);
    expect(toolCallKey("turn-1", at, writer, call({ path: "a" }, "t2"))).toBe(key);
  });

  it.each([
    ["another turn", "turn-2", at, { path: "a" }],
    ["a later iteration", "turn-1", { iteration: 2, position: 0 }, { path: "a" }],
    ["another position", "turn-1", { iteration: 1, position: 1 }, { path: "a" }],
    ["other arguments", "turn-1", at, { path: "b" }],
  ])("gives %s a key of its own", (_name, turn, coordinates, input) => {
    expect(toolCallKey(turn, coordinates, writer, call(input))).not.toBe(
      toolCallKey("turn-1", at, writer, call({ path: "a" })),
    );
  });

  it("digests the arguments the handler sees, not their encoding", () => {
    const key = toolCallKey("turn-1", at, writer, call({ path: "a", options: { mode: "x" } }));
    const encoded = call({ path: "a", options: '{"mode":"x"}', dropped: 1 });
    expect(toolCallKey("turn-1", at, writer, encoded)).toBe(key);
  });

  it("digests raw arguments the schema refuses", () => {
    const refused = toolCallKey("turn-1", at, writer, call({ path: 1 }));
    expect(refused).toMatch(/^turn-1:i1:p0:/);
    expect(refused).not.toBe(toolCallKey("turn-1", at, writer, call({ path: 2 })));
  });
});
