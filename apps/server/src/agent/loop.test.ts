import { ok } from "neverthrow";
import type { Logger } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
  LlmResponse,
  Message,
  StopReason,
  StreamEvent,
  Usage,
} from "../llm/types.js";
import { logger } from "../logger.js";
import { promptServerMismatches } from "../metrics.js";
import { expectDefined, expectFinished } from "../test/assertions.js";
import {
  doneFrame,
  mockFilesService,
  mockProvider as providerWith,
  scriptedStream,
  TEST_PREFIX_VIOLATION,
  testTranscript,
} from "../test/factories.js";
import { captureLogLines } from "../test/log-lines.js";
import { type OtelHarness, setupOtelHarness } from "../test/otel-harness.js";
import type {
  AgentLoopParams,
  AgentLoopResult,
  StepRunner,
  StreamingAgentLoopParams,
  StreamingLoopOutcome,
} from "./loop.js";
import { runAgentLoop, runLlmIteration, runStreamingAgentLoop } from "./loop.js";
import { freshBudgets } from "./repair.js";
import type { Service } from "./service.js";
import {
  defineTool,
  reject,
  type ToolCallContext,
  type ToolOutcome,
  ToolRegistry,
} from "./tools.js";
import { baseDigest, PrefixViolationError, rowHeads, TranscriptHasher } from "./transcript-head.js";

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

function mockProvider(responses: LlmResponse[]): LlmProvider {
  const chat = vi.fn();
  for (const r of responses) {
    chat.mockResolvedValueOnce(r);
  }
  return {
    name: "mock",
    chat,
    chatStream() {
      throw new Error("chatStream not implemented in mock");
    },
    countTokens: vi.fn(),
    attachmentLimits: anthropicAttachmentLimits,
  };
}

function textResponse(text: string): LlmResponse {
  return {
    content: [{ type: "text", text }],
    stopReason: "end_turn",
    model: "mock-model",
    usage: { inputTokens: 10, outputTokens: 5 },
  };
}

function toolUseResponse(toolName: string, toolId: string, input: unknown): LlmResponse {
  return {
    content: [{ type: "tool_use", id: toolId, name: toolName, input }],
    stopReason: "tool_use",
    model: "mock-model",
    usage: { inputTokens: 10, outputTokens: 5 },
  };
}

// Fields these tests almost never vary. Defaulted by `testRunAgentLoop` /
// `testRunStreamingAgentLoop` so each call only states what's behaviourally
// relevant (provider, tools, messages, plus the variant onEvent / mock
// turnLogger / etc.). Overriding any of them just means setting it in
// the override object. The history is given as `messages`, which the helpers
// open a transcript on under the system prompt "sys".
type LoopDefaultable = "model" | "service" | "turnId" | "turnLogger";
type LoopOverrides = Omit<AgentLoopParams, LoopDefaultable | "transcript"> &
  Partial<Pick<AgentLoopParams, LoopDefaultable>> & { messages: Message[] };
type StreamingLoopDefaultable = LoopDefaultable | "site" | "prefixViolation";
type StreamingLoopOverrides = Omit<
  StreamingAgentLoopParams,
  StreamingLoopDefaultable | "transcript"
> &
  Partial<Pick<StreamingAgentLoopParams, StreamingLoopDefaultable>> & { messages: Message[] };

function testRunAgentLoop(overrides: LoopOverrides): Promise<AgentLoopResult> {
  const { messages, ...params } = overrides;
  const turnLogger = params.turnLogger ?? logger;
  return runAgentLoop({
    model: "test",
    service: stubService(),
    turnId: null,
    ...params,
    turnLogger,
    transcript: testTranscript({ system: "sys", tools: params.tools, messages, log: turnLogger }),
  });
}

function testStreamingLoopOutcome(
  overrides: StreamingLoopOverrides,
): Promise<StreamingLoopOutcome> {
  const { messages, ...params } = overrides;
  const turnLogger = params.turnLogger ?? logger;
  return runStreamingAgentLoop({
    site: "iteration",
    prefixViolation: TEST_PREFIX_VIOLATION,
    model: "test",
    service: stubService(),
    turnId: null,
    ...params,
    turnLogger,
    transcript: testTranscript({ system: "sys", tools: params.tools, messages, log: turnLogger }),
  });
}

/** A streaming loop that has to finish: the result it finished with. */
function testRunStreamingAgentLoop(overrides: StreamingLoopOverrides): Promise<AgentLoopResult> {
  return testStreamingLoopOutcome(overrides).then(expectFinished);
}

/**
 * Inngest-cache stand-in: a cached id resolves without running the body, and
 * a body that runs caches its result. `calls` records every id in order. The
 * cache is untyped the way Inngest's state store is, so the cast to `T`
 * mirrors the SDK handing back whatever JSON it stored.
 */
function cachingStepRun(cache: Map<string, unknown>): {
  stepRun: StepRunner;
  calls: ReadonlyArray<string>;
} {
  const calls: string[] = [];
  const stepRun: StepRunner = async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    calls.push(id);
    if (cache.has(id)) return cache.get(id) as T;
    const fresh = await fn();
    cache.set(id, fresh);
    return fresh;
  };
  return { stepRun, calls };
}

describe("runAgentLoop", () => {
  it("returns text on single-turn end_turn", async () => {
    const provider = mockProvider([textResponse("Hello!")]);
    const tools = new ToolRegistry();

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "Hi" }],
      tools,
    });

    expect(result.text).toBe("Hello!");
    expect(result.iterations).toBe(1);
    expect(result.model).toBe("mock-model");
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(provider.chat).toHaveBeenCalledOnce();
  });

  it("executes tool calls and continues", async () => {
    const provider = mockProvider([
      toolUseResponse("echo", "tool-1", { text: "ping" }),
      textResponse("Got: pong"),
    ]);

    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echoes",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "echo ping" }],
      tools,
    });

    expect(result.text).toBe("Got: pong");
    expect(result.iterations).toBe(2);
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 10 });

    // Result messages: [user, assistant(tool_use), user(tool_result), assistant(text)]
    expect(result.messages).toHaveLength(4);
    expect(result.messages[2]!.role).toBe("user");
    expect(result.messages[2]!.content).toEqual([
      { type: "tool_result", toolUseId: "tool-1", content: "pong from ping" },
    ]);
  });

  it("handles unknown tool gracefully", async () => {
    const provider = mockProvider([
      toolUseResponse("nonexistent", "tool-1", {}),
      textResponse("Sorry, that tool doesn't exist"),
    ]);

    const tools = new ToolRegistry();

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "use magic" }],
      tools,
    });

    expect(result.iterations).toBe(2);
    expect(result.messages[2]!.content).toEqual([
      {
        type: "tool_result",
        toolUseId: "tool-1",
        content: 'Error: unknown tool "nonexistent"',
        isError: true,
      },
    ]);
  });

  it("handles tool handler errors gracefully", async () => {
    const provider = mockProvider([
      toolUseResponse("fail_tool", "tool-1", {}),
      textResponse("Tool failed, sorry"),
    ]);

    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "fail_tool",
        description: "always fails",
        schema: z.object({}),
        handler: async () => {
          throw new Error("boom");
        },
      }),
    );

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "fail" }],
      tools,
    });

    expect(result.iterations).toBe(2);
    expect(result.messages[2]!.content).toEqual([
      { type: "tool_result", toolUseId: "tool-1", content: "Error: boom", isError: true },
    ]);
  });

  it("handles multiple simultaneous tool calls", async () => {
    const provider = mockProvider([
      {
        content: [
          { type: "tool_use", id: "t1", name: "a", input: {} },
          { type: "tool_use", id: "t2", name: "b", input: {} },
        ],
        stopReason: "tool_use",
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      textResponse("Both done"),
    ]);

    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "a",
        description: "a",
        schema: z.object({}),
        handler: async () => ok("result-a"),
      }),
    );
    tools.register(
      defineTool({
        retry: "safe",
        name: "b",
        description: "b",
        schema: z.object({}),
        handler: async () => ok("result-b"),
      }),
    );

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "do both" }],
      tools,
    });

    expect(result.text).toBe("Both done");
    expect(result.messages[2]!.content).toEqual([
      { type: "tool_result", toolUseId: "t1", content: "result-a" },
      { type: "tool_result", toolUseId: "t2", content: "result-b" },
    ]);
  });

  it("stops at maxIterations", async () => {
    // Provider always returns tool_use — loop should stop after 2 iterations
    const provider = mockProvider([
      toolUseResponse("echo", "t1", {}),
      toolUseResponse("echo", "t2", {}),
      toolUseResponse("echo", "t3", {}),
    ]);

    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echo",
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "loop" }],
      tools,
      maxIterations: 2,
    });

    expect(result.iterations).toBe(2);
    expect(provider.chat).toHaveBeenCalledTimes(2);
  });

  // Regression: model emits a tool_use block but reports stop_reason: end_turn
  // (or max_tokens, or anything other than tool_use). Before the fix the loop
  // returned at iteration 1 with the orphan persisted; tools were never run
  // and the next turn poisoned the message array on the API side. Drive flow
  // off content presence, not stop_reason.
  it("executes tool_use even when stop_reason is end_turn", async () => {
    const provider = mockProvider([
      {
        content: [{ type: "tool_use", id: "t1", name: "echo", input: { text: "hi" } }],
        stopReason: "end_turn",
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      textResponse("done"),
    ]);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "echo" }],
      tools,
    });

    expect(result.iterations).toBe(2);
    // Pair-closing tool_result must follow the tool_use; no orphan tool_use
    // should be in newMessages without a matching tool_result.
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

  it("executes tool_use even when stop_reason is max_tokens", async () => {
    const provider = mockProvider([
      {
        content: [{ type: "tool_use", id: "t1", name: "echo", input: {} }],
        stopReason: "max_tokens",
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      textResponse("done"),
    ]);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echo",
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "echo" }],
      tools,
    });

    expect(result.iterations).toBe(2);
    expect(result.newMessages[1]).toEqual({
      role: "user",
      content: [{ type: "tool_result", toolUseId: "t1", content: "ok" }],
    });
  });

  it("does not send tools param when registry is empty", async () => {
    const provider = mockProvider([textResponse("No tools here")]);
    const tools = new ToolRegistry();

    await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools,
    });

    const callArgs = vi.mocked(provider.chat).mock.calls[0]![0];
    expect(callArgs.tools).toBeUndefined();
  });

  it("does not mutate the original messages array", async () => {
    const provider = mockProvider([textResponse("done")]);
    const tools = new ToolRegistry();
    const original = [{ role: "user" as const, content: "hi" }];

    await testRunAgentLoop({
      provider,
      messages: original,
      tools,
    });

    expect(original).toHaveLength(1);
  });

  it("passes service to tool handler", async () => {
    let receivedService: Service | undefined;
    const svc = stubService();

    const provider = mockProvider([toolUseResponse("spy", "t1", {}), textResponse("done")]);

    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "spy",
        description: "captures service",
        schema: z.object({}),
        handler: async (_input, service) => {
          receivedService = service;
          return ok("ok");
        },
      }),
    );

    await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "spy" }],
      tools,
      service: svc,
    });

    expect(receivedService).toBe(svc);
  });

  // --- Parallel tool fan-out ---
  //
  // Barrier-style handlers prove real concurrency: each handler waits on a
  // shared promise that only resolves after N peers have started, so
  // sequential execution would deadlock.
  it("fans out parallelSafe tools concurrently", async () => {
    const provider = mockProvider([
      {
        content: [
          { type: "tool_use", id: "t1", name: "gen", input: { n: 1 } },
          { type: "tool_use", id: "t2", name: "gen", input: { n: 2 } },
          { type: "tool_use", id: "t3", name: "gen", input: { n: 3 } },
        ],
        stopReason: "tool_use",
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      textResponse("Three done"),
    ]);

    let started = 0;
    let releaseStartBarrier!: () => void;
    const allStarted = new Promise<void>((resolve) => {
      releaseStartBarrier = resolve;
    });

    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "gen",
        description: "gen",
        schema: z.object({ n: z.number() }),
        parallelSafe: true,
        handler: async (input) => {
          started++;
          if (started === 3) releaseStartBarrier();
          await allStarted;
          return ok(`out-${input.n}`);
        },
      }),
    );

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "gen three" }],
      tools,
    });

    expect(result.messages[2]!.content).toEqual([
      { type: "tool_result", toolUseId: "t1", content: "out-1" },
      { type: "tool_result", toolUseId: "t2", content: "out-2" },
      { type: "tool_result", toolUseId: "t3", content: "out-3" },
    ]);
  });

  // [safe, safe, unsafe, safe, safe] → fan out → unsafe → fan out.
  it("coalesces consecutive parallelSafe runs around unsafe entries", async () => {
    const provider = mockProvider([
      {
        content: [
          { type: "tool_use", id: "s1", name: "safe", input: { n: 1 } },
          { type: "tool_use", id: "s2", name: "safe", input: { n: 2 } },
          { type: "tool_use", id: "u", name: "unsafe", input: {} },
          { type: "tool_use", id: "s3", name: "safe", input: { n: 3 } },
          { type: "tool_use", id: "s4", name: "safe", input: { n: 4 } },
        ],
        stopReason: "tool_use",
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      textResponse("Done"),
    ]);

    function makeBarrier(expected: number): {
      enter: () => Promise<void>;
    } {
      let started = 0;
      let release!: () => void;
      const ready = new Promise<void>((r) => {
        release = r;
      });
      return {
        enter: async () => {
          started++;
          if (started === expected) release();
          await ready;
        },
      };
    }
    const groupA = makeBarrier(2);
    const groupB = makeBarrier(2);
    const order: string[] = [];

    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "safe",
        description: "safe",
        schema: z.object({ n: z.number() }),
        parallelSafe: true,
        handler: async (input) => {
          const barrier = input.n <= 2 ? groupA : groupB;
          await barrier.enter();
          order.push(`safe-${input.n}`);
          return ok(`out-${input.n}`);
        },
      }),
    );
    tools.register(
      defineTool({
        retry: "safe",
        name: "unsafe",
        description: "unsafe",
        schema: z.object({}),
        handler: async () => {
          order.push("unsafe");
          return ok("u");
        },
      }),
    );

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "mixed" }],
      tools,
    });

    expect(result.messages[2]!.content).toEqual([
      { type: "tool_result", toolUseId: "s1", content: "out-1" },
      { type: "tool_result", toolUseId: "s2", content: "out-2" },
      { type: "tool_result", toolUseId: "u", content: "u" },
      { type: "tool_result", toolUseId: "s3", content: "out-3" },
      { type: "tool_result", toolUseId: "s4", content: "out-4" },
    ]);
    const unsafeIdx = order.indexOf("unsafe");
    expect(unsafeIdx).toBe(2);
    expect(new Set(order.slice(0, 2))).toEqual(new Set(["safe-1", "safe-2"]));
    expect(new Set(order.slice(3))).toEqual(new Set(["safe-3", "safe-4"]));
  });

  it("runs back-to-back unsafe tools strictly sequentially", async () => {
    const provider = mockProvider([
      {
        content: [
          { type: "tool_use", id: "u1", name: "step", input: { tag: "first" } },
          { type: "tool_use", id: "u2", name: "step", input: { tag: "second" } },
        ],
        stopReason: "tool_use",
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      textResponse("done"),
    ]);

    let active = 0;
    let maxConcurrent = 0;
    const order: string[] = [];
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "step",
        description: "side-effecting step",
        schema: z.object({ tag: z.string() }),
        handler: async (input) => {
          active++;
          maxConcurrent = Math.max(maxConcurrent, active);
          await new Promise((r) => setTimeout(r, 5));
          order.push(input.tag);
          active--;
          return ok(`done-${input.tag}`);
        },
      }),
    );

    await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "two writes" }],
      tools,
    });

    expect(maxConcurrent).toBe(1);
    expect(order).toEqual(["first", "second"]);
  });

  // [safe, unknown, safe] with a 2-barrier on the safes. Coalescing requires
  // treating unknown tools as parallelSafe; if unknown were treated as unsafe
  // the groups would be [[safe], [unknown], [safe]] — each safe alone — and
  // the barrier would never release.
  it("coalesces unknown tools with adjacent parallelSafe entries", async () => {
    const provider = mockProvider([
      {
        content: [
          { type: "tool_use", id: "s1", name: "safe", input: {} },
          { type: "tool_use", id: "x1", name: "ghost", input: {} },
          { type: "tool_use", id: "s2", name: "safe", input: {} },
        ],
        stopReason: "tool_use",
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      textResponse("done"),
    ]);

    let started = 0;
    let releaseBarrier!: () => void;
    const ready = new Promise<void>((r) => {
      releaseBarrier = r;
    });

    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "safe",
        description: "safe",
        schema: z.object({}),
        parallelSafe: true,
        handler: async () => {
          started++;
          if (started === 2) releaseBarrier();
          await ready;
          return ok("ok");
        },
      }),
    );

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "safe + ghost + safe" }],
      tools,
    });

    expect(result.messages[2]!.content).toEqual([
      { type: "tool_result", toolUseId: "s1", content: "ok" },
      {
        type: "tool_result",
        toolUseId: "x1",
        content: 'Error: unknown tool "ghost"',
        isError: true,
      },
      { type: "tool_result", toolUseId: "s2", content: "ok" },
    ]);
  });
});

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

describe("runStreamingAgentLoop", () => {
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

    const result = await testRunStreamingAgentLoop({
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
        name: "echo",
        description: "echoes",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );

    const collected: StreamEvent[] = [];

    const result = await testRunStreamingAgentLoop({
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
        name: "generate_image",
        description: "draws",
        schema: z.object({ prompt: z.string(), aspectRatio: z.enum(["1:1", "16:9"]).optional() }),
        durable: true,
        handler: async (input) => ok(`drew ${input.prompt} at ${input.aspectRatio}`),
      }),
    );
    const stepIds: string[] = [];
    const stepRun: StepRunner = async (id, fn) => {
      stepIds.push(id);
      return fn();
    };

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "draw a lighthouse, widescreen" }],
      tools,
      onEvent: async () => {},
      stepRun,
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
    expect(stepIds.filter((id) => id.startsWith("tool-"))).toHaveLength(1);
  });

  it("emits onEvent for every event in order", async () => {
    const provider = mockStreamProvider([
      {
        events: [
          { type: "text_delta", text: "A" },
          { type: "text_delta", text: "B" },
          { type: "text_delta", text: "C" },
        ],
        stopReason: "end_turn",
      },
    ]);
    const tools = new ToolRegistry();
    const order: string[] = [];

    await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools,
      onEvent: async (e) => {
        if (e.type === "text_delta") order.push(e.text);
      },
    });

    expect(order).toEqual(["A", "B", "C"]);
  });

  it("does not mutate the original messages array", async () => {
    const provider = mockStreamProvider([
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry();
    const original = [{ role: "user" as const, content: "hi" }];

    await testRunStreamingAgentLoop({
      provider,
      messages: original,
      tools,
      onEvent: async () => {},
    });

    expect(original).toHaveLength(1);
  });

  it("respects maxIterations", async () => {
    const provider = mockStreamProvider([
      {
        events: [{ type: "tool_start", id: "t1", name: "echo", input: {} }],
        stopReason: "tool_use",
      },
      {
        events: [{ type: "tool_start", id: "t2", name: "echo", input: {} }],
        stopReason: "tool_use",
      },
      {
        events: [{ type: "tool_start", id: "t3", name: "echo", input: {} }],
        stopReason: "tool_use",
      },
    ]);

    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echo",
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "loop" }],
      tools,
      maxIterations: 2,
      onEvent: async () => {},
    });

    expect(result.iterations).toBe(2);
    expect(provider.chatStream).toHaveBeenCalledTimes(2);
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
        name: "write",
        description: "write",
        schema: z.object({ content: z.string() }),
        handler,
      }),
    );
    const turnLogger = mock<Logger>();
    const collected: StreamEvent[] = [];

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "write the essay to a file" }],
      tools,
      onEvent: async (e) => {
        collected.push(e);
      },
      turnLogger,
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
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "agent.repair", subtype: "max_tokens" }),
      expect.any(String),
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
        name: "look",
        description: "look",
        schema: z.object({}),
        handler: look,
      }),
    );
    tools.register(
      defineTool({
        retry: "safe",
        name: "write",
        description: "write",
        schema: z.object({ content: z.string() }),
        handler: write,
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "look then write" }],
      tools,
      onEvent: async () => {},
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
        name: "write",
        description: "write",
        schema: z.object({ content: z.string() }),
        handler: write,
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "write it" }],
      tools,
      onEvent: async () => {},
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
        name: "look",
        description: "look",
        schema: z.object({}),
        handler: look,
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "look and summarize" }],
      tools,
      onEvent: async () => {},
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
    const turnLogger = mock<Logger>();

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "walk me through it" }],
      tools: new ToolRegistry(),
      onEvent: async (e) => {
        collected.push(e);
      },
      maxTokens: 4096,
      turnLogger,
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
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "agent.truncated", maxTokens: 4096 }),
      expect.any(String),
    );
  });

  it("logs the truncation only once its notice has been delivered", async () => {
    // The log line counts delivered notices: a push that fails takes the
    // step with it, and the retry would otherwise log the same turn twice.
    const provider = mockStreamProvider([
      { events: [{ type: "text_delta", text: "Partial" }], stopReason: "max_tokens" },
    ]);
    const turnLogger = mock<Logger>();
    const boom = new Error("socket closed");

    await expect(
      testRunStreamingAgentLoop({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
        onEvent: async (event) => {
          if (event.type === "text_delta" && event.text.includes("cut off")) throw boom;
        },
        turnLogger,
      }),
    ).rejects.toBe(boom);

    expect(turnLogger.warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "agent.truncated" }),
      expect.any(String),
    );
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
        name: "echo",
        description: "echo",
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "echo then summarize" }],
      tools,
      onEvent: async () => {},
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "think hard" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
    });

    expect(result.degraded).toEqual({
      reason: "reply hit the output token limit before producing any text",
      subtype: "max_tokens",
    });
    expect(result.truncated).toBeUndefined();
    expect(result.newMessages).toEqual([]);
  });

  // Regression: streamed tool_use accompanied by stop_reason: end_turn.
  // Same orphan-persistence bug as runAgentLoop, but in the production hot
  // path (handle-message uses runStreamingAgentLoop). Before the fix the loop
  // appended an assistant message containing only tool_use and returned;
  // handle-message then persisted that orphan to the messages table.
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
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "echo" }],
      tools,
      onEvent: async () => {},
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
      testRunStreamingAgentLoop({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
        onEvent: async () => {},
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
      testRunStreamingAgentLoop({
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
      testRunStreamingAgentLoop({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
        onEvent: async () => {},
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
      testRunStreamingAgentLoop({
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

    const result = await testRunStreamingAgentLoop({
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

describe("tool durability (stepRun)", () => {
  it("wraps a durable tool in stepRun with a deterministic step id", async () => {
    const provider = mockProvider([
      toolUseResponse("paid", "toolu_01ABC", { q: "hi" }),
      textResponse("done"),
    ]);

    let handlerCalls = 0;
    const tools = new ToolRegistry();
    tools.register({
      retry: "safe",
      name: "paid",
      description: "expensive",
      inputSchema: { type: "object" },
      durable: true,
      handler: async () => {
        handlerCalls++;
        return ok("paid-result");
      },
    });

    const stepRunCalls: Array<{ id: string }> = [];
    const stepRun: StepRunner = async (id, fn) => {
      stepRunCalls.push({ id });
      return fn();
    };

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      stepRun,
    });

    expect(stepRunCalls).toEqual([{ id: "tool-iter1-0" }]);
    expect(handlerCalls).toBe(1);
    // Handler ran *inside* the wrapper — its output flows through as tool_result.
    expect(result.messages[2]!.content).toEqual([
      { type: "tool_result", toolUseId: "toolu_01ABC", content: "paid-result" },
    ]);
  });

  it("hands each tool call a key scoped to the turn, its slot and its arguments", async () => {
    // Turn token + the step id's own coordinates + a digest of the call. The
    // coordinates are what make an infrastructure re-execution — which by
    // construction reuses the step id — distinguishable from the model asking
    // again at a later iteration.
    const seen: Array<string | undefined> = [];
    const tools = new ToolRegistry();
    tools.register({
      retry: "safe",
      name: "paid",
      description: "expensive",
      inputSchema: { type: "object" },
      durable: true,
      parallelSafe: true,
      handler: async (_input, _service, ctx) => {
        seen.push(ctx?.idempotencyKey);
        return ok("ok");
      },
    });

    await testRunAgentLoop({
      provider: mockProvider([
        {
          content: [
            { type: "tool_use", id: "toolu_A", name: "paid", input: {} },
            { type: "tool_use", id: "toolu_B", name: "paid", input: { q: 1 } },
          ],
          stopReason: "tool_use",
          model: "test",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
        textResponse("done"),
      ]),
      messages: [{ role: "user", content: "go" }],
      tools,
      turnKey: "inbound-42",
    });

    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatch(/^inbound-42:i1:p0:[0-9a-f]{16}$/);
    expect(seen[1]).toMatch(/^inbound-42:i1:p1:[0-9a-f]{16}$/);
  });

  it("gives the model's retry of a failed call a fresh key", async () => {
    // `tool-iter*` steps take no Inngest retries by design — a fresh tool_use
    // from the model IS the retry channel. A key that ignored the call's
    // coordinates would collapse that retry into the first attempt, and a
    // domain that had recorded the failure would replay it instead of
    // running. This is the scenario that decides the coordinates stay in.
    const seenKeys: string[] = [];
    const tools = new ToolRegistry();
    tools.register({
      retry: "safe",
      name: "paid",
      description: "expensive",
      inputSchema: { type: "object" },
      durable: true,
      handler: async (_input, _service, ctx) => {
        if (ctx) seenKeys.push(ctx.idempotencyKey);
        return ok("ok");
      },
    });

    await testRunAgentLoop({
      provider: mockProvider([
        toolUseResponse("paid", "toolu_A", { q: "same" }),
        // The model tries the identical call again a turn later.
        toolUseResponse("paid", "toolu_B", { q: "same" }),
        textResponse("done"),
      ]),
      messages: [{ role: "user", content: "go" }],
      tools,
      turnKey: "inbound-42",
    });

    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[1]).not.toBe(seenKeys[0]);
    expect(seenKeys[0]).toContain(":i1:p0:");
    expect(seenKeys[1]).toContain(":i2:p0:");
  });

  it("keys a call on its arguments, not just its slot", async () => {
    // The digest covers what the coordinates cannot: a re-delivery replays
    // with an empty step cache and the model re-decides, so a *different*
    // call can land at the same coordinate.
    const keyFor = async (input: Record<string, unknown>): Promise<string | undefined> => {
      let key: string | undefined;
      const tools = new ToolRegistry();
      tools.register({
        retry: "safe",
        name: "paid",
        description: "expensive",
        inputSchema: { type: "object" },
        durable: true,
        handler: async (_input, _service, ctx) => {
          key = ctx?.idempotencyKey;
          return ok("ok");
        },
      });
      await testRunAgentLoop({
        provider: mockProvider([toolUseResponse("paid", "toolu_X", input), textResponse("done")]),
        messages: [{ role: "user", content: "go" }],
        tools,
        turnKey: "inbound-42",
      });
      return key;
    };

    const a = await keyFor({ goal: "refactor A", repo: "cogmo" });
    expect(await keyFor({ goal: "refactor A", repo: "cogmo" })).toBe(a);
    // Argument order must not matter — a false mismatch mints a duplicate.
    expect(await keyFor({ repo: "cogmo", goal: "refactor A" })).toBe(a);
    expect(await keyFor({ goal: "refactor B", repo: "cogmo" })).not.toBe(a);
  });

  it("digests the normalized arguments, not the raw provider payload", async () => {
    // `defineTool` coerces stringified nested args and drops fields the
    // schema doesn't declare, so two deliveries can phrase one request
    // differently and still reach the handler identically. Digesting the raw
    // payload would read those as distinct calls and mint a second task.
    const schema = z.object({ goal: z.string() });
    const keyFor = async (input: Record<string, unknown>): Promise<string | undefined> => {
      let key: string | undefined;
      const tools = new ToolRegistry();
      tools.register(
        defineTool({
          retry: "safe",
          name: "paid",
          description: "expensive",
          schema,
          durable: true,
          handler: async (_input, _service, ctx) => {
            key = ctx?.idempotencyKey;
            return ok("ok");
          },
        }),
      );
      await testRunAgentLoop({
        provider: mockProvider([toolUseResponse("paid", "toolu_X", input), textResponse("done")]),
        messages: [{ role: "user", content: "go" }],
        tools,
        turnKey: "inbound-42",
      });
      return key;
    };

    const plain = await keyFor({ goal: "ship it" });
    // Same request carrying a field the schema drops.
    expect(await keyFor({ goal: "ship it", stray: 1 })).toBe(plain);
    // Still discriminates on the arguments that survive normalization.
    expect(await keyFor({ goal: "ship something else" })).not.toBe(plain);
  });

  it("hands each call the turn's id, no attempt and a signal nothing aborts", async () => {
    const seen: Array<ToolCallContext | undefined> = [];
    const tools = new ToolRegistry();
    tools.register({
      retry: "safe",
      name: "paid",
      description: "expensive",
      inputSchema: { type: "object" },
      durable: true,
      handler: async (_input, _service, ctx) => {
        seen.push(ctx);
        return ok("ok");
      },
    });

    await testRunAgentLoop({
      provider: mockProvider([toolUseResponse("paid", "toolu_X", {}), textResponse("done")]),
      messages: [{ role: "user", content: "go" }],
      tools,
      turnKey: "inbound-42",
      turnId: "turn-7",
    });

    const ctx = expectDefined(seen[0], "call context");
    expect(ctx.turnId).toBe("turn-7");
    expect(ctx.attempt).toBeNull();
    expect(ctx.signal).toBeInstanceOf(AbortSignal);
    expect(ctx.signal.aborted).toBe(false);
  });

  it("omits the call context when the caller supplies no turn key", async () => {
    // Outside a retrying context there is nothing stable to key on, and a
    // fabricated key would be worse than none: it would look like a
    // dedup guarantee while re-rolling on every run.
    const provider = mockProvider([
      toolUseResponse("paid", "toolu_01ABC", {}),
      textResponse("done"),
    ]);

    const seen: Array<unknown> = [];
    const tools = new ToolRegistry();
    tools.register({
      retry: "safe",
      name: "paid",
      description: "expensive",
      inputSchema: { type: "object" },
      durable: true,
      handler: async (_input, _service, ctx) => {
        seen.push(ctx);
        return ok("ok");
      },
    });

    await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      // no turnKey
    });

    expect(seen).toEqual([undefined]);
  });

  it("runs a durable tool directly when no stepRun is provided", async () => {
    const provider = mockProvider([toolUseResponse("paid", "toolu_02", {}), textResponse("done")]);

    let handlerCalls = 0;
    const tools = new ToolRegistry();
    tools.register({
      retry: "safe",
      name: "paid",
      description: "expensive",
      inputSchema: { type: "object" },
      durable: true,
      handler: async () => {
        handlerCalls++;
        return ok("paid-result");
      },
    });

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      // no stepRun
    });

    expect(handlerCalls).toBe(1);
    expect(result.messages[2]!.content).toEqual([
      { type: "tool_result", toolUseId: "toolu_02", content: "paid-result" },
    ]);
  });

  it("does not invoke stepRun for non-durable tools", async () => {
    const provider = mockProvider([toolUseResponse("cheap", "toolu_03", {}), textResponse("done")]);

    const tools = new ToolRegistry();
    tools.register({
      retry: "safe",
      name: "cheap",
      description: "free",
      inputSchema: { type: "object" },
      // durable omitted — defaults to not durable
      handler: async () => ok("cheap-result"),
    });

    // `vi.fn<StepRunner>` can't carry StepRunner's generic signature, so
    // record invocations by hand.
    const stepRunIds: string[] = [];
    const stepRun: StepRunner = async (id, fn) => {
      stepRunIds.push(id);
      return fn();
    };

    await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      stepRun,
    });

    expect(stepRunIds).toEqual([]);
  });

  it("uses distinct step ids when the same durable tool is called twice", async () => {
    const provider = mockProvider([
      {
        content: [
          { type: "tool_use", id: "toolu_A", name: "paid", input: {} },
          { type: "tool_use", id: "toolu_B", name: "paid", input: {} },
        ],
        stopReason: "tool_use",
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      textResponse("done"),
    ]);

    const tools = new ToolRegistry();
    tools.register({
      retry: "safe",
      name: "paid",
      description: "expensive",
      inputSchema: { type: "object" },
      durable: true,
      handler: async () => ok("ok"),
    });

    const ids: string[] = [];
    const stepRun: StepRunner = async (id, fn) => {
      ids.push(id);
      return fn();
    };

    await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      stepRun,
    });

    expect(ids).toEqual(["tool-iter1-0", "tool-iter1-1"]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("applies durability in the streaming loop as well", async () => {
    const provider = mockStreamProvider([
      {
        events: [{ type: "tool_start", id: "toolu_stream", name: "paid", input: {} }],
        stopReason: "tool_use",
      },
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);

    const tools = new ToolRegistry();
    tools.register({
      retry: "safe",
      name: "paid",
      description: "expensive",
      inputSchema: { type: "object" },
      durable: true,
      handler: async () => ok("stream-result"),
    });

    const stepRunCalls: string[] = [];
    const stepRun: StepRunner = async (id, fn) => {
      stepRunCalls.push(id);
      return fn();
    };

    await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
      stepRun,
    });

    // Each LLM iteration is its own durable step, as is the iteration's
    // tool_result emission, alongside the durable tool handler — see
    // design/crash-recovery.md → Durable LLM iterations.
    expect(stepRunCalls).toEqual([
      "llm-iter1",
      "tool-iter1-0",
      "emit-tool-results-iter1",
      "llm-iter2",
    ]);
  });

  it("emits identical step ids across attempts even when the LLM mints different tool_use ids", async () => {
    // A step id must never derive from model output. Fresh `tool_use_id`s
    // appear whenever an LLM call re-runs — a crash mid-`llm-iter<N>` step,
    // or this non-streaming loop, which has no iteration steps at all. An
    // id keyed on them would miss the planner's pinned hash and fail the
    // run with "Could not find step <hash> to run; timed out".
    function makeProvider(toolUseId: string) {
      return mockProvider([toolUseResponse("paid", toolUseId, { q: "hi" }), textResponse("done")]);
    }

    function makeTools() {
      const tools = new ToolRegistry();
      tools.register({
        retry: "safe",
        name: "paid",
        description: "expensive",
        inputSchema: { type: "object" },
        durable: true,
        handler: async () => ok("paid-result"),
      });
      return tools;
    }

    const attempt0Ids: string[] = [];
    await testRunAgentLoop({
      provider: makeProvider("toolu_attempt0"),
      messages: [{ role: "user", content: "go" }],
      tools: makeTools(),
      stepRun: async (id, fn) => {
        attempt0Ids.push(id);
        return fn();
      },
    });

    const attempt1Ids: string[] = [];
    await testRunAgentLoop({
      provider: makeProvider("toolu_attempt1_FRESH"),
      messages: [{ role: "user", content: "go" }],
      tools: makeTools(),
      stepRun: async (id, fn) => {
        attempt1Ids.push(id);
        return fn();
      },
    });

    expect(attempt0Ids).toEqual(attempt1Ids);
    expect(attempt0Ids).toEqual(["tool-iter1-0"]);
  });

  it("returns a cached step result even when attempt 1 picks a different tool at the same position", async () => {
    // The accepted trade-off of position-based step ids: if attempt 0
    // cached `tool-iter1-0` for tool A and attempt 1's fresh LLM call
    // emits tool B at the same position, Inngest replays the cached A
    // result against B's `tool_use`. The Anthropic pairing invariant
    // (every tool_use answered by a tool_result with matching id) still
    // holds because `toolUseId` is rebuilt from the current attempt's
    // block; the *content* is from the prior tool. This pins the
    // behavior so a future change that silently restores LLM-driven
    // step ids — and accidentally "fixes" this mismatch by deadlocking
    // on retry — fails here. See design/crash-recovery.md.
    const tools = new ToolRegistry();
    tools.register({
      retry: "safe",
      name: "read_a",
      description: "read A",
      inputSchema: { type: "object" },
      durable: true,
      handler: async () => ok("contents-of-A"),
    });
    tools.register({
      retry: "safe",
      name: "read_b",
      description: "read B",
      inputSchema: { type: "object" },
      durable: true,
      handler: async () => ok("contents-of-B"),
    });

    // Attempt 0 cached read_a's result at position 0; the cache returns it
    // regardless of what the handler body would do.
    const { stepRun } = cachingStepRun(
      new Map<string, unknown>([["tool-iter1-0", "contents-of-A"]]),
    );

    const result = await testRunAgentLoop({
      // Attempt 1: the model emits read_b at position 0 (different tool
      // than attempt 0 would have cached). The id is fresh too.
      provider: mockProvider([
        toolUseResponse("read_b", "toolu_attempt1_B", {}),
        textResponse("done"),
      ]),
      messages: [{ role: "user", content: "go" }],
      tools,
      stepRun,
    });

    const toolResult = (result.messages[2]!.content as ContentBlock[])[0];
    expect(toolResult).toEqual({
      type: "tool_result",
      // Current attempt's tool_use_id — pairing invariant preserved.
      toolUseId: "toolu_attempt1_B",
      // Cached content from attempt 0's read_a — the documented mismatch.
      content: "contents-of-A",
    });
  });
});

describe("durable LLM iterations (stepRun)", () => {
  it("serves a cached iteration without calling the provider or re-emitting", async () => {
    // The core of the durable-iteration contract: on an Inngest replay the
    // cached `llm-iter<N>` outcome must reproduce the iteration without a
    // provider call (no re-billing) and without re-emitting stream events
    // (no duplicate preambles on the user's screen).
    const cache = new Map<string, unknown>([
      [
        "llm-iter1",
        {
          kind: "drained",
          content: [{ type: "text", text: "Hello world" }],
          stopReason: "end_turn",
          model: "mock-model",
          usage: { inputTokens: 10, outputTokens: 5 },
          repaired: null,
          emitted: { text: "Hello world", toolUseIds: [] },
        },
      ],
    ]);
    const { stepRun } = cachingStepRun(cache);
    const chatStream = vi.fn(() => {
      throw new Error("provider must not be called for a cached iteration");
    });
    const provider: LlmProvider = {
      name: "mock",
      chat: vi.fn(),
      chatStream,
      countTokens: vi.fn(),
      attachmentLimits: anthropicAttachmentLimits,
    };
    const collected: StreamEvent[] = [];

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async (e) => {
        collected.push(e);
      },
      stepRun,
    });

    expect(chatStream).not.toHaveBeenCalled();
    expect(collected).toEqual([]);
    expect(result.text).toBe("Hello world");
    // The ledger comes from the cached outcome, not from live emission.
    expect(result.streamed).toEqual({ text: "Hello world", toolUseIds: [] });
  });

  it("returns a cached degrade outcome without calling the provider", async () => {
    const cache = new Map<string, unknown>([
      [
        "llm-iter1",
        {
          kind: "degrade",
          reason: "model refused the request",
          subtype: "refusal",
          emitted: { text: "partial", toolUseIds: [] },
        },
      ],
    ]);
    const { stepRun } = cachingStepRun(cache);
    const chatStream = vi.fn(() => {
      throw new Error("provider must not be called for a cached iteration");
    });
    const provider: LlmProvider = {
      name: "mock",
      chat: vi.fn(),
      chatStream,
      countTokens: vi.fn(),
      attachmentLimits: anthropicAttachmentLimits,
    };

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
      stepRun,
    });

    expect(chatStream).not.toHaveBeenCalled();
    expect(result.degraded).toEqual({ reason: "model refused the request", subtype: "refusal" });
    // The degrade's pre-throw emission feeds the ledger so the
    // orchestrator's retraction still names it on a replay.
    expect(result.streamed).toEqual({ text: "partial", toolUseIds: [] });
  });

  it("pushes the truncation notice from its own step, once across replays", async () => {
    // The live invocation emits the notice inside `truncation-notice-iter1`;
    // a replay with that step cached must persist the same message without
    // pushing the notice again — or logging the truncation a second time.
    const cache = new Map<string, unknown>();
    const provider = mockStreamProvider([
      { events: [{ type: "text_delta", text: "Chapter one begins" }], stopReason: "max_tokens" },
    ]);
    const live = cachingStepRun(cache);
    const liveEvents: StreamEvent[] = [];
    const liveLogger = mock<Logger>();

    const first = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "write a novel" }],
      tools: new ToolRegistry(),
      onEvent: async (e) => {
        liveEvents.push(e);
      },
      stepRun: live.stepRun,
      turnLogger: liveLogger,
    });

    expect(live.calls).toEqual(["llm-iter1", "truncation-notice-iter1"]);
    const notices = liveEvents.filter((e) => e.type === "text_delta" && e.text.includes("cut off"));
    expect(notices).toHaveLength(1);
    expect(liveLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "agent.truncated" }),
      expect.any(String),
    );

    const replay = cachingStepRun(cache);
    const replayEvents: StreamEvent[] = [];
    const replayLogger = mock<Logger>();
    const second = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "write a novel" }],
      tools: new ToolRegistry(),
      onEvent: async (e) => {
        replayEvents.push(e);
      },
      stepRun: replay.stepRun,
      turnLogger: replayLogger,
    });

    expect(replay.calls).toEqual(["llm-iter1", "truncation-notice-iter1"]);
    expect(replayEvents).toEqual([]);
    expect(replayLogger.warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "agent.truncated" }),
      expect.any(String),
    );
    expect(provider.chatStream).toHaveBeenCalledTimes(1);
    expect(second.newMessages).toEqual(first.newMessages);
    expect(second.streamed).toEqual(first.streamed);
    expect(second.truncated).toBe(true);
  });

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
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
    });

    expect(result.streamed).toEqual({ text: "Let me check. Done.", toolUseIds: ["t1"] });
  });

  it("suppresses tool_result re-emission when the iteration's emission step is cached", async () => {
    // Replay shape: iteration 1's drain, its durable tool, AND the
    // iteration's emission step are all cached; iteration 2 runs live. No
    // tool_result event may re-reach the delivery layer (a generate_image
    // card would re-send its photo), while the live iteration streams
    // normally.
    const cache = new Map<string, unknown>([
      [
        "llm-iter1",
        {
          kind: "drained",
          content: [{ type: "tool_use", id: "toolu_1", name: "paid", input: {} }],
          stopReason: "tool_use",
          model: "mock-model",
          usage: { inputTokens: 10, outputTokens: 5 },
          repaired: null,
          emitted: { text: "", toolUseIds: ["toolu_1"] },
        },
      ],
      ["tool-iter1-0", "cached-tool-output"],
      ["emit-tool-results-iter1", null],
    ]);
    const { stepRun } = cachingStepRun(cache);
    const handler = vi.fn().mockResolvedValue("fresh-tool-output");
    const tools = new ToolRegistry();
    tools.register({
      retry: "safe",
      name: "paid",
      description: "expensive",
      inputSchema: { type: "object" },
      durable: true,
      handler,
    });
    // Only iteration 2 streams live.
    const provider = mockStreamProvider([
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const collected: StreamEvent[] = [];

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async (e) => {
        collected.push(e);
      },
      stepRun,
    });

    expect(handler).not.toHaveBeenCalled();
    // No tool_result event re-emitted for the cached iteration; the live
    // iteration's text still streams.
    expect(collected).toEqual([{ type: "text_delta", text: "done" }]);
    // The cached tool output still reaches the transcript.
    const toolTurn = expectDefined(result.newMessages[1], "tool_result turn");
    expect(toolTurn.content).toEqual([
      { type: "tool_result", toolUseId: "toolu_1", content: "cached-tool-output" },
    ]);
    expect(result.text).toBe("done");
  });

  it("delivers tool_result events for durable tools executed via parallel fan-out", async () => {
    // Inngest refuses in-request execution when a Promise.all group plans
    // two or more steps (engine getEarlyExecRunStep: exactly one
    // unfulfilled step) — each body runs in a targeted request whose
    // continuation never reaches the emission code, and the first
    // invocation to get past the Promise.all has every tool step
    // memoized. That invocation is the ONLY one that can deliver the
    // events, so the emission step (not yet cached) must emit there — an
    // emission gated on "did the handler body run in this invocation"
    // would drop the events forever.
    const cache = new Map<string, unknown>([
      [
        "llm-iter1",
        {
          kind: "drained",
          content: [
            { type: "tool_use", id: "toolu_a", name: "paid", input: { q: "a" } },
            { type: "tool_use", id: "toolu_b", name: "paid", input: { q: "b" } },
          ],
          stopReason: "tool_use",
          model: "mock-model",
          usage: { inputTokens: 10, outputTokens: 5 },
          repaired: null,
          emitted: { text: "", toolUseIds: ["toolu_a", "toolu_b"] },
        },
      ],
      ["tool-iter1-0", "result-a"],
      ["tool-iter1-1", "result-b"],
    ]);
    const { stepRun } = cachingStepRun(cache);
    const handler = vi.fn().mockResolvedValue("fresh");
    const tools = new ToolRegistry();
    tools.register({
      retry: "safe",
      name: "paid",
      description: "expensive",
      inputSchema: { type: "object" },
      durable: true,
      parallelSafe: true,
      handler,
    });
    const provider = mockStreamProvider([
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const collected: StreamEvent[] = [];

    await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async (e) => {
        collected.push(e);
      },
      stepRun,
    });

    expect(handler).not.toHaveBeenCalled();
    const toolResults = collected.filter((e) => e.type === "tool_result");
    expect(toolResults).toEqual([
      { type: "tool_result", name: "paid", output: "result-a" },
      { type: "tool_result", name: "paid", output: "result-b" },
    ]);
  });

  it("does not re-emit a non-durable tool_result when the emission step is cached", async () => {
    // Non-durable handlers re-execute on every invocation by design, but
    // their tool_result events must not re-reach the delivery layer — the
    // web adapter forwards every frame, so a bare-body emission would
    // duplicate the card once per re-invocation.
    const cache = new Map<string, unknown>([
      [
        "llm-iter1",
        {
          kind: "drained",
          content: [{ type: "tool_use", id: "toolu_1", name: "echo", input: { text: "hi" } }],
          stopReason: "tool_use",
          model: "mock-model",
          usage: { inputTokens: 10, outputTokens: 5 },
          repaired: null,
          emitted: { text: "", toolUseIds: ["toolu_1"] },
        },
      ],
      ["emit-tool-results-iter1", null],
    ]);
    const { stepRun } = cachingStepRun(cache);
    const handler = vi.fn(async (input: { text: string }) => ok(`pong from ${input.text}`));
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler,
      }),
    );
    const provider = mockStreamProvider([
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const collected: StreamEvent[] = [];

    await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async (e) => {
        collected.push(e);
      },
      stepRun,
    });

    // The handler genuinely re-ran (at-least-once by design)...
    expect(handler).toHaveBeenCalledTimes(1);
    // ...but its event did not re-reach the delivery layer.
    expect(collected).toEqual([{ type: "text_delta", text: "done" }]);
  });

  it("recomputes repair budgets deterministically from cached outcomes", async () => {
    // Attempt 0 consumed the single stream_truncation budget inside
    // llm-iter1 (cached outcome says `repaired`). On replay the loop must
    // decrement the budget from the cache so a live iteration 2 hitting
    // another ProviderProtocolError degrades instead of repairing again —
    // budget state diverging between attempts would change the step graph
    // and kill the run with step-not-found.
    const cache = new Map<string, unknown>([
      [
        "llm-iter1",
        {
          kind: "drained",
          content: [{ type: "tool_use", id: "toolu_1", name: "echo", input: { text: "hi" } }],
          stopReason: "tool_use",
          model: "mock-model",
          usage: { inputTokens: 10, outputTokens: 5 },
          repaired: "stream_truncation",
          emitted: { text: "", toolUseIds: ["toolu_1"] },
        },
      ],
    ]);
    const { stepRun } = cachingStepRun(cache);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );
    const protocolErr = new ProviderProtocolError(
      "tool args failed to parse",
      new SyntaxError("bad json"),
    );
    const { provider, chatCalls } = repairStreamProvider([{ kind: "throw", error: protocolErr }]);

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
      stepRun,
    });

    expect(result.degraded).toEqual({
      reason: "streamed tool-call arguments could not be parsed",
      subtype: "stream_truncation",
    });
    // No non-streaming replay attempted — the budget was already spent.
    expect(chatCalls).toHaveLength(0);
  });
});

describe("turnFailed check", () => {
  function echoTools(): ToolRegistry {
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echoes",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );
    return tools;
  }

  /** A first iteration that streams a preamble and calls `echo`. */
  const TOOL_TURN: MockStreamTurn = {
    events: [
      { type: "text_delta", text: "Let me check. " },
      { type: "tool_start", id: "t1", name: "echo", input: { text: "ping" } },
    ],
    stopReason: "tool_use",
  };

  it("stops before the first iteration's provider call when the check holds", async () => {
    const provider = mockStreamProvider([
      { events: [{ type: "text_delta", text: "late reply" }], stopReason: "end_turn" },
    ]);
    const collected: StreamEvent[] = [];

    const outcome = await testStreamingLoopOutcome({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async (e) => {
        collected.push(e);
      },
      turnFailed: async () => true,
    });

    expect(outcome).toEqual({ kind: "turn_failed" });
    expect(provider.chatStream).not.toHaveBeenCalled();
    expect(collected).toEqual([]);
  });

  it("asks before every iteration and stops at the first that holds", async () => {
    const provider = mockStreamProvider([
      TOOL_TURN,
      { events: [{ type: "text_delta", text: "late reply" }], stopReason: "end_turn" },
    ]);
    const turnFailed = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const collected: StreamEvent[] = [];

    const outcome = await testStreamingLoopOutcome({
      provider,
      messages: [{ role: "user", content: "echo ping" }],
      tools: echoTools(),
      onEvent: async (e) => {
        collected.push(e);
      },
      turnFailed,
    });

    expect(outcome).toEqual({ kind: "turn_failed" });
    expect(turnFailed).toHaveBeenCalledTimes(2);
    expect(provider.chatStream).toHaveBeenCalledTimes(1);
    // The first iteration and its tool streamed; the second never started.
    expect(collected.map((e) => e.type)).toEqual(["text_delta", "tool_start", "tool_result"]);
  });

  it("runs the turn to its reply while the check doesn't hold", async () => {
    // Non-vacuity check for the tests above.
    const provider = mockStreamProvider([
      TOOL_TURN,
      { events: [{ type: "text_delta", text: "Got: pong" }], stopReason: "end_turn" },
    ]);
    const turnFailed = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);

    const outcome = await testStreamingLoopOutcome({
      provider,
      messages: [{ role: "user", content: "echo ping" }],
      tools: echoTools(),
      onEvent: async () => {},
      turnFailed,
    });

    expect(turnFailed).toHaveBeenCalledTimes(2);
    expect(expectFinished(outcome).text).toBe("Got: pong");
  });

  it("asks inside the iteration's step, so a stored verdict is not asked again", async () => {
    const cache = new Map<string, unknown>();
    const first = cachingStepRun(cache);
    const turnFailed = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
    const provider = mockStreamProvider([]);
    const run = (stepRun: StepRunner) =>
      testStreamingLoopOutcome({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
        onEvent: async () => {},
        stepRun,
        turnFailed,
      });

    await run(first.stepRun);
    expect(first.calls).toEqual(["llm-iter1"]);
    expect(cache.get("llm-iter1")).toEqual({ kind: "turn_failed" });

    // A replay: the stored verdict stops the loop even though the check
    // would now answer differently.
    turnFailed.mockClear();
    turnFailed.mockResolvedValue(false);
    const replayed = await run(cachingStepRun(cache).stepRun);

    expect(replayed).toEqual({ kind: "turn_failed" });
    expect(turnFailed).not.toHaveBeenCalled();
    expect(provider.chatStream).not.toHaveBeenCalled();
  });

  it("does not ask again for an iteration whose drained outcome is stored", async () => {
    const cache = new Map<string, unknown>([
      [
        "llm-iter1",
        {
          kind: "drained",
          content: [{ type: "text", text: "cached reply" }],
          stopReason: "end_turn",
          model: "mock-model",
          usage: { inputTokens: 10, outputTokens: 5 },
          repaired: null,
          emitted: { text: "cached reply", toolUseIds: [] },
        },
      ],
    ]);
    const turnFailed = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);

    const outcome = await testStreamingLoopOutcome({
      provider: mockStreamProvider([]),
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
      stepRun: cachingStepRun(cache).stepRun,
      turnFailed,
    });

    expect(turnFailed).not.toHaveBeenCalled();
    expect(expectFinished(outcome).text).toBe("cached reply");
  });

  it("fails the iteration when the check throws, before any provider call", async () => {
    const provider = mockStreamProvider([
      { events: [{ type: "text_delta", text: "reply" }], stopReason: "end_turn" },
    ]);

    await expect(
      testStreamingLoopOutcome({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
        onEvent: async () => {},
        turnFailed: async () => {
          throw new Error("connection refused");
        },
      }),
    ).rejects.toThrow("connection refused");
    expect(provider.chatStream).not.toHaveBeenCalled();
  });
});

// The cap is per-model and set by the caller. Reasoning shares it, so a
// cap sized for reply text alone truncates a turn that thinks — and
// `classifyPostStream` reports a truncated turn as `ok`, so it is
// delivered as if finished.
describe("maxTokens", () => {
  it("forwards the caller's cap to the provider", async () => {
    const provider = mockProvider([textResponse("done")]);

    await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      maxTokens: 64_000,
    });

    const sent = expectDefined(vi.mocked(provider.chat).mock.calls[0])[0];
    expect(sent.maxTokens).toBe(64_000);
  });

  it("leaves the cap unset when the caller passes none", async () => {
    const provider = mockProvider([textResponse("done")]);

    await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
    });

    const sent = expectDefined(vi.mocked(provider.chat).mock.calls[0])[0];
    expect(sent.maxTokens).toBeUndefined();
  });
});

describe("cache intent", () => {
  const INTENT = { key: "conv-1", retention: "short" } as const;

  function echoTools(): ToolRegistry {
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echoes",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );
    return tools;
  }

  it("puts the caller's intent on every iteration's request", async () => {
    const provider = mockStreamProvider([
      {
        events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "a" } }],
        stopReason: "tool_use",
      },
      {
        events: [{ type: "tool_start", id: "t2", name: "echo", input: { text: "b" } }],
        stopReason: "tool_use",
      },
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);

    await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools: echoTools(),
      onEvent: async () => {},
      cache: INTENT,
    });

    const sent = vi.mocked(provider.chatStream).mock.calls.map(([params]) => params.cache);
    expect(sent).toEqual([INTENT, INTENT, INTENT]);
  });

  it("sends no intent when the caller passes none", async () => {
    const provider = mockStreamProvider([
      { events: [{ type: "text_delta", text: "hi" }], stopReason: "end_turn" },
    ]);

    await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
    });

    const sent = expectDefined(vi.mocked(provider.chatStream).mock.calls[0])[0];
    expect(sent).not.toHaveProperty("cache");
  });

  it("carries the intent into the in-step non-streaming replay", async () => {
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

    await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: echoTools(),
      onEvent: async () => {},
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
        name: "echo",
        description: "echoes",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );
    return tools;
  }

  it("goes on every iteration's request, and leaves the tool results it returns intact", async () => {
    const provider = mockStreamProvider([
      {
        events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "a" } }],
        stopReason: "tool_use",
      },
      {
        events: [{ type: "tool_start", id: "t2", name: "echo", input: { text: "b" } }],
        stopReason: "tool_use",
      },
      { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools: echoTools(),
      onEvent: async () => {},
      clearToolResults: CLEARING,
    });

    const sent = vi.mocked(provider.chatStream).mock.calls.map(([p]) => p.clearToolResults);
    expect(sent).toEqual([CLEARING, CLEARING, CLEARING]);
    const results = result.newMessages.flatMap((m) =>
      typeof m.content === "string" ? [] : m.content.filter((b) => b.type === "tool_result"),
    );
    expect(results.map((r) => r.content)).toEqual(["pong from a", "pong from b"]);
  });

  it("carries the intent into the in-step non-streaming replay", async () => {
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

    await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: echoTools(),
      onEvent: async () => {},
      clearToolResults: CLEARING,
    });

    expect(chatCalls.map((p) => p.clearToolResults)).toEqual([CLEARING]);
    expect(streamCalls.map((p) => p.clearToolResults)).toEqual([CLEARING, CLEARING]);
  });
});

// The turn's totals are what `agent loop complete` logs and what the next
// turn's compaction fast path reads, so they keep the cache split: reads and
// writes summed across iterations, as subsets of the summed input.
describe("usage totals", () => {
  it("sums cache reads and writes across a streaming turn's iterations", async () => {
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echoes",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(input.text),
      }),
    );
    const provider = mockStreamProvider([
      {
        events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "a" } }],
        stopReason: "tool_use",
        usage: {
          inputTokens: 7440,
          outputTokens: 30,
          cacheReadTokens: 0,
          cacheCreationTokens: 7430,
        },
      },
      {
        events: [{ type: "text_delta", text: "done" }],
        stopReason: "end_turn",
        usage: {
          inputTokens: 7520,
          outputTokens: 9,
          cacheReadTokens: 7430,
          cacheCreationTokens: 80,
        },
      },
    ]);

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
    });

    expect(result.usage).toEqual({
      inputTokens: 14_960,
      outputTokens: 39,
      cacheReadTokens: 7430,
      cacheCreationTokens: 7510,
    });
  });

  it("reports a cache field once any iteration does", async () => {
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echoes",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(input.text),
      }),
    );
    const provider = mockStreamProvider([
      {
        events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "a" } }],
        stopReason: "tool_use",
        usage: { inputTokens: 100, outputTokens: 5 },
      },
      {
        events: [{ type: "text_delta", text: "done" }],
        stopReason: "end_turn",
        usage: { inputTokens: 120, outputTokens: 5, cacheReadTokens: 90 },
      },
    ]);

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
    });

    expect(result.usage).toEqual({ inputTokens: 220, outputTokens: 10, cacheReadTokens: 90 });
  });

  it("sums cache reads and writes across a non-streaming turn's iterations", async () => {
    const provider = mockProvider([
      {
        ...toolUseResponse("echo", "t1", { text: "a" }),
        usage: {
          inputTokens: 5000,
          outputTokens: 20,
          cacheReadTokens: 4000,
          cacheCreationTokens: 900,
        },
      },
      {
        ...textResponse("done"),
        usage: {
          inputTokens: 5100,
          outputTokens: 8,
          cacheReadTokens: 4900,
          cacheCreationTokens: 150,
        },
      },
    ]);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echoes",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(input.text),
      }),
    );

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
    });

    expect(result.usage).toEqual({
      inputTokens: 10_100,
      outputTokens: 28,
      cacheReadTokens: 8900,
      cacheCreationTokens: 1050,
    });
  });
});

// Thinking blocks must reach the provider exactly as emitted: the API
// rejects modified ones ("each thinking block must contain thinking"),
// so the loop forwards history verbatim. Trimming stale thinking from a
// long context is the server's job via context editing.
describe("thinking blocks in history", () => {
  it("forwards older thinking blocks to the provider unmodified", async () => {
    const provider = mockProvider([textResponse("done")]);
    // A later assistant turn makes the first one "old" — the case that
    // used to have its thinking text blanked on the way out.
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "old reasoning", signature: "sig1" },
          { type: "text", text: "old answer" },
        ],
      },
      { role: "user", content: "follow up" },
      { role: "assistant", content: [{ type: "text", text: "second answer" }] },
      { role: "user", content: "again" },
    ];

    await testRunAgentLoop({ provider, messages, tools: new ToolRegistry() });

    const sent = expectDefined(vi.mocked(provider.chat).mock.calls[0])[0];
    expect(sent.messages[0]?.content).toEqual([
      { type: "thinking", thinking: "old reasoning", signature: "sig1" },
      { type: "text", text: "old answer" },
    ]);
  });

  it("forwards an empty-text thinking block rather than dropping it", async () => {
    // `display: "omitted"` (the default on the 5 series) returns thinking
    // blocks whose text is empty but whose signature is real. Dropping
    // them can trigger ordering/signature errors, so they ride along
    // untouched like any other block.
    const provider = mockProvider([textResponse("done")]);
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "", signature: "sig-omitted" },
          { type: "text", text: "answer" },
        ],
      },
      { role: "user", content: "follow up" },
    ];

    await testRunAgentLoop({ provider, messages, tools: new ToolRegistry() });

    const sent = expectDefined(vi.mocked(provider.chat).mock.calls[0])[0];
    expect(sent.messages[0]?.content).toEqual([
      { type: "thinking", thinking: "", signature: "sig-omitted" },
      { type: "text", text: "answer" },
    ]);
  });
});

// A call the model makes to a tool its request offered has to reach that
// tool's handler, so the registry the loop dispatches on defines exactly the
// tools its transcript sends.
describe("the registry the loop dispatches on", () => {
  function echoTool(name: string) {
    return defineTool({
      retry: "safe",
      name,
      description: "echo",
      schema: z.object({}),
      handler: async () => ok("ok"),
    });
  }

  /** A transcript opened under a registry offering `names`, in that order. */
  function transcriptOffering(...names: string[]) {
    return testTranscript({
      system: "sys",
      tools: registryOf(...names),
      messages: [{ role: "user", content: "go" }],
      log: logger,
    });
  }

  function registryOf(...names: string[]): ToolRegistry {
    const tools = new ToolRegistry();
    for (const name of names) tools.register(echoTool(name));
    return tools;
  }

  it("throws before the streaming loop's first request when it defines other tools", async () => {
    const provider = mockStreamProvider([
      { events: [{ type: "text_delta", text: "ok" }], stopReason: "end_turn" },
    ]);

    await expect(
      runStreamingAgentLoop({
        site: "iteration",
        prefixViolation: TEST_PREFIX_VIOLATION,
        provider,
        model: "test",
        transcript: transcriptOffering("echo", "other"),
        tools: registryOf("other", "echo"),
        service: stubService(),
        onEvent: async () => {},
        turnId: null,
        turnLogger: logger,
      }),
    ).rejects.toThrow("the loop's tool registry doesn't define the tools its transcript sends");
    expect(provider.chatStream).not.toHaveBeenCalled();
  });

  it("throws before the non-streaming loop's first request when it defines other tools", async () => {
    const provider = mockProvider([textResponse("ok")]);

    await expect(
      runAgentLoop({
        provider,
        model: "test",
        transcript: transcriptOffering("echo"),
        tools: registryOf(),
        service: stubService(),
        turnId: null,
        turnLogger: logger,
      }),
    ).rejects.toThrow("the loop's tool registry doesn't define the tools its transcript sends");
    expect(provider.chat).not.toHaveBeenCalled();
  });

  it("runs when it defines the transcript's tools in the same order", async () => {
    const provider = mockStreamProvider([
      { events: [{ type: "text_delta", text: "ok" }], stopReason: "end_turn" },
    ]);

    const result = await runStreamingAgentLoop({
      site: "iteration",
      prefixViolation: TEST_PREFIX_VIOLATION,
      provider,
      model: "test",
      transcript: transcriptOffering("echo", "other"),
      tools: registryOf("echo", "other"),
      service: stubService(),
      onEvent: async () => {},
      turnId: null,
      turnLogger: logger,
    }).then(expectFinished);

    expect(result.text).toBe("ok");
  });
});

// The loop's own warnings land on the per-invocation `turnLogger`, which binds
// the run and conversation ids downstream consumers join logs on.
describe("turnLogger plumbing", () => {
  // Force the iteration-limit branch: provider always returns a tool_use block
  // (so the loop never exits via end_turn) and `maxIterations: 1` trips the
  // ceiling immediately after the first round of tool execution.
  it("routes the iteration-limit warn through turnLogger", async () => {
    const provider = mockProvider([toolUseResponse("echo", "t1", {})]);
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echo",
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );
    const turnLogger = mock<Logger>();

    await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "loop" }],
      tools,
      maxIterations: 1,
      turnLogger,
    });

    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ maxIterations: 1 }),
      "agent loop hit iteration limit",
    );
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
    const turnLogger = mock<Logger>();
    const collected: StreamEvent[] = [];

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async (e) => {
        collected.push(e);
      },
      turnLogger,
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
    await testRunStreamingAgentLoop({
      provider,
      messages: [...history, { role: "user", content: "and then?" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
    });
    expect(streamCalls[2]?.messages.slice(0, history.length)).toEqual(history);

    // Repair telemetry.
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent.repair",
        subtype: "empty_end_turn",
        instructions: { kind: "continuation_prompt" },
      }),
      expect.any(String),
    );
  });

  it("empty end_turn twice → degrade with empty_end_turn subtype", async () => {
    const { provider } = repairStreamProvider([
      { kind: "stream", events: [], stopReason: "end_turn" },
      { kind: "stream", events: [], stopReason: "end_turn" },
    ]);
    const turnLogger = mock<Logger>();

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
      turnLogger,
    });

    expect(result.degraded).toEqual({
      reason: "model returned an empty turn",
      subtype: "empty_end_turn",
    });
    expect(result.iterations).toBe(2);
    // Neither empty reply persists, and so neither does the continuation
    // prompt: no kept reply is bound to it, and the turn must not end on it.
    expect(result.newMessages).toEqual([]);
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent.degrade",
        subtype: "empty_end_turn",
      }),
      expect.any(String),
    );
  });

  it("an empty end_turn on the last allowed iteration persists no continuation prompt", async () => {
    // The prompt is pushed, the iteration cap ends the loop before any
    // request carries it, and the degrade must not persist it.
    const { provider, streamCalls } = repairStreamProvider([
      { kind: "stream", events: [], stopReason: "end_turn" },
    ]);

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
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
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );
    const turnLogger = mock<Logger>();
    const collected: StreamEvent[] = [];

    const result = await testRunStreamingAgentLoop({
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
      testRunStreamingAgentLoop({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
        onEvent: async () => {},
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "write the essay to a file" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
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
        name: "write",
        description: "write",
        schema: z.object({ content: z.string() }),
        handler,
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "write it" }],
      tools,
      onEvent: async () => {},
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

    const result = await testRunStreamingAgentLoop({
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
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
        name: "echo",
        description: "echo",
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools,
      onEvent: async () => {},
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
    const turnLogger = mock<Logger>();

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "naughty" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
      turnLogger,
    });

    expect(result.degraded).toEqual({
      reason: "model returned a policy refusal",
      subtype: "refusal",
    });
    // Exactly one LLM call — refusal does not consume continuation budget.
    expect(streamCalls).toHaveLength(1);
    expect(result.iterations).toBe(1);
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "agent.degrade", subtype: "refusal" }),
      expect.any(String),
    );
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
    const turnLogger = mock<Logger>();

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "the tenth turn of a huge conversation" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
      turnLogger,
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
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "agent.degrade", subtype: "context_overflow" }),
      expect.any(String),
    );
  });

  it("context_overflow stopReason with partial content → degrade; the fragment is not persisted", async () => {
    const { provider } = repairStreamProvider([
      {
        kind: "stream",
        events: [{ type: "text_delta", text: "Here are the first three of the ten items you as" }],
        stopReason: "context_overflow",
      },
    ]);

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "list ten things" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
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
        name: "echo",
        description: "echo",
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "echo then answer" }],
      tools,
      onEvent: async () => {},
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "naughty" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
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
        name: "echo",
        description: "echo",
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools,
      onEvent: async () => {},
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
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools,
      onEvent: async () => {},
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
      testRunStreamingAgentLoop({
        provider,
        messages: [{ role: "user", content: "hi" }],
        tools: new ToolRegistry(),
        onEvent: async () => {},
      }),
    ).rejects.toBe(transientErr);
  });
});

// --- Loop pathology fingerprint (Class D) ---

describe("loop-pathology fingerprint", () => {
  function readOnlyTool() {
    return defineTool({
      retry: "safe",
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
    const turnLogger = mock<Logger>();

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
      turnLogger,
    });

    expect(result.degraded).toEqual({ reason: "stuck_loop", subtype: "stuck_loop" });
    // Exactly three iterations — the trip fires at the end of iteration 3
    // before another LLM call is made.
    expect(result.iterations).toBe(3);
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent.degrade",
        reason: "stuck_loop",
        subtype: "stuck_loop",
        consecutiveCount: 3,
      }),
      expect.any(String),
    );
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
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
    const turnLogger = mock<Logger>();

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
      turnLogger,
    });

    expect(result.degraded).toEqual({
      reason: "stuck_loop",
      subtype: "stuck_loop_cumulative",
    });
    // A appears at iterations 1, 3, 5, 7, 9 — the fifth occurrence trips
    // the cumulative limit at iteration 9.
    expect(result.iterations).toBe(9);
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent.degrade",
        reason: "stuck_loop",
        subtype: "stuck_loop_cumulative",
        cumulativeCount: 5,
      }),
      expect.any(String),
    );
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "explore" }],
      tools,
      onEvent: async () => {},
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "check" }],
      tools,
      onEvent: async () => {},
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
        name: "list_files",
        description: "list",
        schema: z.object({ path: z.string() }),
        sideEffectful: false,
        handler: async (input) => ok(`listing of ${input.path}`),
      }),
    );

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "go" }],
      tools,
      onEvent: async () => {},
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
    const turnLogger = mock<Logger>();

    const result = await testStreamingLoopOutcome({
      site: "iteration",
      prefixViolation: TEST_PREFIX_VIOLATION,
      provider,
      model: "test",
      messages: [{ role: "user", content: "go" }],
      tools,
      service: stubService(),
      onEvent: async () => {},
      turnLogger,
    }).then(expectFinished);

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
    // Telemetry on the intercept — batchCount: 3 (third iteration),
    // callCount: 3 (three tool_use blocks total across the turn).
    expect(turnLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent.repair",
        subtype: "volume_cluster",
        tool: "img",
        batchCount: 3,
        callCount: 3,
        blocksInBatch: 1,
        budget: 2,
      }),
      expect.any(String),
    );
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

    const result = await testStreamingLoopOutcome({
      site: "iteration",
      prefixViolation: TEST_PREFIX_VIOLATION,
      provider,
      model: "test",
      messages: [{ role: "user", content: "go" }],
      tools,
      service: stubService(),
      onEvent: async () => {},
      turnLogger: logger,
    }).then(expectFinished);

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

    const result = await testStreamingLoopOutcome({
      site: "iteration",
      prefixViolation: TEST_PREFIX_VIOLATION,
      provider,
      model: "test",
      messages: [{ role: "user", content: "go" }],
      tools,
      service: stubService(),
      onEvent: async () => {},
      turnLogger: logger,
    }).then(expectFinished);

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

  it("counter resets at turn boundary — each runStreamingAgentLoop invocation starts fresh", async () => {
    // Two sequential turns, each with 2 img calls. budget=2, so neither
    // turn trips the cluster. If the counter leaked across invocations,
    // the second turn's calls would intercept.
    const tools = new ToolRegistry();
    tools.register(budgetedTool("img", 2));

    const provider1 = mockStreamProvider([
      toolUseTurn("img", "ta", { q: "a" }),
      toolUseTurn("img", "tb", { q: "b" }),
      { events: [{ type: "text_delta", text: "done1" }], stopReason: "end_turn" },
    ]);
    const r1 = await testStreamingLoopOutcome({
      site: "iteration",
      prefixViolation: TEST_PREFIX_VIOLATION,
      provider: provider1,
      model: "test",
      messages: [{ role: "user", content: "go" }],
      tools,
      service: stubService(),
      onEvent: async () => {},
      turnLogger: logger,
    }).then(expectFinished);
    expect(r1.degraded).toBeUndefined();
    const r1Errors = r1.newMessages
      .filter((m) => m.role === "user")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b.type === "tool_result" && "isError" in b && b.isError === true);
    expect(r1Errors).toHaveLength(0);

    const provider2 = mockStreamProvider([
      toolUseTurn("img", "tc", { q: "c" }),
      toolUseTurn("img", "td", { q: "d" }),
      { events: [{ type: "text_delta", text: "done2" }], stopReason: "end_turn" },
    ]);
    const r2 = await testStreamingLoopOutcome({
      site: "iteration",
      prefixViolation: TEST_PREFIX_VIOLATION,
      provider: provider2,
      model: "test",
      // Fresh turn — caller does NOT carry the prior turn's tool_use
      // history into the new invocation. (Production passes only the
      // persisted messages; the loop scope is per-invocation.)
      messages: [{ role: "user", content: "go again" }],
      tools,
      service: stubService(),
      onEvent: async () => {},
      turnLogger: logger,
    }).then(expectFinished);
    expect(r2.degraded).toBeUndefined();
    const r2Errors = r2.newMessages
      .filter((m) => m.role === "user")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b.type === "tool_result" && "isError" in b && b.isError === true);
    expect(r2Errors).toHaveLength(0);
  });

  it("turn scope is initialLength-bounded — prior-turn tool_uses do not contribute to this turn's batch counter", async () => {
    // The turn-boundary test above proves the counter resets between
    // separate `runStreamingAgentLoop` invocations. This one pins a
    // related but distinct invariant: even when the caller seeds the
    // messages array with prior-turn tool_uses (e.g. recovering from a
    // persisted conversation), only the slice from `initialLength`
    // onward counts. Pre-seeded `img` tool_uses at indices 1 and 3
    // are BEFORE `initialLength` (= priorMessages.length = 6), so this
    // turn's first `img` call lands as batch 1, not batch 3.
    //
    // Inngest replay-safety follows from this purity property
    // (counter = pure function of (messages, initialLength)), but is
    // not directly simulated here; that would require an Inngest-style
    // function re-execution harness.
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

    const result = await testStreamingLoopOutcome({
      site: "iteration",
      prefixViolation: TEST_PREFIX_VIOLATION,
      provider,
      model: "test",
      messages: priorMessages,
      tools,
      service: stubService(),
      onEvent: async () => {},
      turnLogger: logger,
    }).then(expectFinished);

    // The fresh tool_use (new1) lands as the 3rd `img` call when counted
    // from the start of this turn's iteration window (initialLength =
    // priorMessages.length). Per the design, the counter scope is one
    // runStreamingAgentLoop invocation — prior messages from earlier
    // turns are NOT part of this turn's count. So new1 should be the
    // 1st of this turn and NOT intercepted.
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
    const turnLogger = mock<Logger>();

    const result = await testStreamingLoopOutcome({
      site: "iteration",
      prefixViolation: TEST_PREFIX_VIOLATION,
      provider,
      model: "test",
      messages: [{ role: "user", content: "generate 10 images" }],
      tools,
      service: stubService(),
      onEvent: async () => {},
      turnLogger,
    }).then(expectFinished);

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
    // No volume_cluster telemetry — the batch was admitted.
    const volumeWarnings = turnLogger.warn.mock.calls.filter(
      (call) =>
        typeof call[0] === "object" &&
        call[0] !== null &&
        "subtype" in call[0] &&
        (call[0] as { subtype?: string }).subtype === "volume_cluster",
    );
    expect(volumeWarnings).toHaveLength(0);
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
    const turnLogger = mock<Logger>();

    const result = await testStreamingLoopOutcome({
      site: "iteration",
      prefixViolation: TEST_PREFIX_VIOLATION,
      provider,
      model: "test",
      messages: [{ role: "user", content: "go" }],
      tools,
      service: stubService(),
      onEvent: async () => {},
      turnLogger,
    }).then(expectFinished);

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
    // One telemetry emission for the whole batch (not three).
    const volumeWarnings = turnLogger.warn.mock.calls.filter(
      (call) =>
        typeof call[0] === "object" &&
        call[0] !== null &&
        "subtype" in call[0] &&
        (call[0] as { subtype?: string }).subtype === "volume_cluster",
    );
    expect(volumeWarnings).toHaveLength(1);
    expect(volumeWarnings[0]?.[0]).toMatchObject({
      tool: "img",
      batchCount: 3,
      callCount: 5,
      blocksInBatch: 3,
      budget: 2,
    });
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

    const result = await testStreamingLoopOutcome({
      site: "iteration",
      prefixViolation: TEST_PREFIX_VIOLATION,
      provider,
      model: "test",
      messages: [{ role: "user", content: "go" }],
      tools,
      service: stubService(),
      onEvent: async () => {},
      turnLogger: logger,
    }).then(expectFinished);

    // Iterations 1, 2 succeed. Iter 3 intercept = no side effect, fp
    // consecutive=1. Iter 4 = consecutive=2. Iter 5 = consecutive=3
    // → stuck_loop trip.
    expect(result.degraded).toEqual({ reason: "stuck_loop", subtype: "stuck_loop" });
  });

  it("unknown tool falls through the existing unknown-tool error path (not budgeted)", async () => {
    // The interceptor doesn't try to budget tools it can't resolve — the
    // existing runOne unknown-tool error path handles them. A single
    // call to a non-registered tool returns the unknown-tool error
    // without any volume_cluster telemetry firing.
    const provider = mockStreamProvider([
      toolUseTurn("nope", "u1", { q: "x" }),
      { events: [{ type: "text_delta", text: "k" }], stopReason: "end_turn" },
    ]);
    const tools = new ToolRegistry(); // empty
    const turnLogger = mock<Logger>();

    await testStreamingLoopOutcome({
      site: "iteration",
      prefixViolation: TEST_PREFIX_VIOLATION,
      provider,
      model: "test",
      messages: [{ role: "user", content: "go" }],
      tools,
      service: stubService(),
      onEvent: async () => {},
      turnLogger,
    });

    const volumeWarnings = turnLogger.warn.mock.calls.filter(
      (call) =>
        typeof call[0] === "object" &&
        call[0] !== null &&
        "subtype" in call[0] &&
        (call[0] as { subtype?: string }).subtype === "volume_cluster",
    );
    expect(volumeWarnings).toHaveLength(0);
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "draw a cat" }],
      tools,
      onEvent: async () => {},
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "draw a cat" }],
      tools,
      onEvent: async () => {},
    });

    expect(chatCalls).toHaveLength(1);
    const followUp = expectDefined(streamCalls[1], "follow-up request");
    expect(serializedInput(followUp.messages[1]?.content)).toBe(CANONICAL);
    expect(serializedInput(result.newMessages[0]?.content)).toBe(CANONICAL);
    expect(received.map((input) => JSON.stringify(input))).toEqual([CANONICAL]);
  });

  it("puts a memoized iteration's tool call in canonical key order", async () => {
    // Whatever key order the step state hands back, the transcript built
    // from it is canonical.
    const cache = new Map<string, unknown>([
      [
        "llm-iter1",
        {
          kind: "drained",
          content: [{ type: "tool_use", id: "t1", name: "generate_image", input: emittedInput() }],
          stopReason: "tool_use",
          model: "mock-model",
          usage: { inputTokens: 10, outputTokens: 5 },
          repaired: null,
          emitted: { text: "", toolUseIds: ["t1"] },
        },
      ],
    ]);
    const { stepRun } = cachingStepRun(cache);
    const { provider, streamCalls } = repairStreamProvider([
      { kind: "stream", events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
    ]);
    const { tools, received } = recordingTool();

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "draw a cat" }],
      tools,
      onEvent: async () => {},
      stepRun,
    });

    const followUp = expectDefined(streamCalls[0], "follow-up request");
    expect(serializedInput(followUp.messages[1]?.content)).toBe(CANONICAL);
    expect(serializedInput(result.newMessages[0]?.content)).toBe(CANONICAL);
    expect(received.map((input) => JSON.stringify(input))).toEqual([CANONICAL]);
  });

  it("appends a non-streaming tool call in canonical key order", async () => {
    const provider = mockProvider([
      toolUseResponse("generate_image", "t1", emittedInput()),
      textResponse("done"),
    ]);
    const { tools, received } = recordingTool();

    const result = await testRunAgentLoop({
      provider,
      messages: [{ role: "user", content: "draw a cat" }],
      tools,
    });

    const followUp = expectDefined(vi.mocked(provider.chat).mock.calls[1], "follow-up call")[0];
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

  /**
   * A `step.run` stand-in that replays `memo` for the tool step. `StepRunner`
   * promises the body's type, but a replay hands back whatever a run
   * memoized, which is what these tests exercise.
   */
  function replaying(memo: unknown): StepRunner {
    return async <T>(id: string, fn: () => Promise<T>): Promise<T> =>
      id.startsWith("tool-iter") ? (memo as T) : fn();
  }

  function writer(handler: () => Promise<ToolOutcome>) {
    return defineTool({
      retry: "safe",
      name: "writer",
      description: "writes",
      schema: z.object({ path: z.string() }),
      durable: true,
      sideEffectful: true,
      handler,
    });
  }

  it("answers a rejection with an is_error tool_result and logs no bug", async () => {
    const tools = new ToolRegistry();
    tools.register(writer(async () => reject(REJECTION)));
    const turnLogger = mock<Logger>();

    const result = await testRunAgentLoop({
      provider: mockProvider([toolUseResponse("writer", "t1", { path: "x" }), textResponse("ok")]),
      messages: [{ role: "user", content: "go" }],
      tools,
      turnLogger,
    });

    expect(result.messages[2]?.content).toEqual([
      { type: "tool_result", toolUseId: "t1", content: `Error: ${REJECTION}`, isError: true },
    ]);
    expect(turnLogger.error).not.toHaveBeenCalled();
  });

  it("answers schema-invalid input as a rejection: is_error tool_result, handler skipped, no bug logged", async () => {
    const handler = vi.fn(async () => ok("wrote"));
    const tools = new ToolRegistry();
    tools.register(writer(handler));
    const turnLogger = mock<Logger>();

    const result = await testRunAgentLoop({
      provider: mockProvider([toolUseResponse("writer", "t1", { path: 7 }), textResponse("ok")]),
      messages: [{ role: "user", content: "go" }],
      tools,
      turnLogger,
    });

    expect(handler).not.toHaveBeenCalled();
    expect(result.messages[2]?.content).toEqual([
      expect.objectContaining({ toolUseId: "t1", isError: true }),
    ]);
    expect(turnLogger.error).not.toHaveBeenCalled();
  });

  it("logs a handler throw as a bug and still answers with an is_error tool_result", async () => {
    const tools = new ToolRegistry();
    tools.register(
      writer(async () => {
        throw new Error("no row for PLANTED-TEXT");
      }),
    );
    const lines = captureLogLines("error");

    const result = await testRunAgentLoop({
      provider: mockProvider([toolUseResponse("writer", "t1", { path: "x" }), textResponse("ok")]),
      messages: [{ role: "user", content: "go" }],
      tools,
      turnLogger: logger,
    });

    expect(result.messages[2]?.content).toEqual([
      {
        type: "tool_result",
        toolUseId: "t1",
        content: "Error: no row for PLANTED-TEXT",
        isError: true,
      },
    ]);
    expect(lines()).toEqual([
      expect.objectContaining({
        msg: "tool handler threw",
        tool: "writer",
        err: { name: "Error", frames: expect.any(Array) },
      }),
    ]);
    expect(JSON.stringify(lines())).not.toContain("PLANTED-TEXT");
  });

  it("returns a durable tool's rejection as its step result rather than failing the step", async () => {
    const tools = new ToolRegistry();
    tools.register(writer(async () => reject(REJECTION)));
    const memos: unknown[] = [];
    const stepRun: StepRunner = async (id, fn) => {
      const value = await fn();
      if (id.startsWith("tool-iter")) memos.push(value);
      return value;
    };

    const result = await testRunAgentLoop({
      provider: mockProvider([toolUseResponse("writer", "t1", { path: "x" }), textResponse("ok")]),
      messages: [{ role: "user", content: "go" }],
      tools,
      stepRun,
    });

    expect(memos).toEqual([{ ok: false, message: REJECTION }]);
    expect(result.messages[2]?.content).toEqual([
      { type: "tool_result", toolUseId: "t1", content: `Error: ${REJECTION}`, isError: true },
    ]);
  });

  it("replays a memoized rejection without running the handler", async () => {
    const handler = vi.fn(async () => ok("fresh"));
    const tools = new ToolRegistry();
    tools.register(writer(handler));
    // Keys sorted, as the Inngest server re-encodes a memoized result.
    const stepRun = replaying({ message: REJECTION, ok: false });

    const result = await testRunAgentLoop({
      provider: mockProvider([toolUseResponse("writer", "t1", { path: "x" }), textResponse("ok")]),
      messages: [{ role: "user", content: "go" }],
      tools,
      stepRun,
    });

    expect(handler).not.toHaveBeenCalled();
    expect(result.messages[2]?.content).toEqual([
      { type: "tool_result", toolUseId: "t1", content: `Error: ${REJECTION}`, isError: true },
    ]);
  });

  it("reads a bare-string memo as a success", async () => {
    const handler = vi.fn(async () => ok("fresh"));
    const tools = new ToolRegistry();
    tools.register(writer(handler));
    const stepRun = replaying("wrote x");

    const result = await testRunAgentLoop({
      provider: mockProvider([toolUseResponse("writer", "t1", { path: "x" }), textResponse("ok")]),
      messages: [{ role: "user", content: "go" }],
      tools,
      stepRun,
    });

    expect(handler).not.toHaveBeenCalled();
    expect(result.messages[2]?.content).toEqual([
      { type: "tool_result", toolUseId: "t1", content: "wrote x" },
    ]);
  });

  it("answers a memo it can't parse with an is_error tool_result and logs it as a bug", async () => {
    const handler = vi.fn(async () => ok("fresh"));
    const tools = new ToolRegistry();
    tools.register(writer(handler));
    const turnLogger = mock<Logger>();
    const stepRun = replaying({ ok: "maybe" });

    const result = await testRunAgentLoop({
      provider: mockProvider([toolUseResponse("writer", "t1", { path: "x" }), textResponse("ok")]),
      messages: [{ role: "user", content: "go" }],
      tools,
      stepRun,
      turnLogger,
    });

    expect(handler).not.toHaveBeenCalled();
    expect(result.messages[2]?.content).toEqual([
      expect.objectContaining({ type: "tool_result", toolUseId: "t1", isError: true }),
    ]);
    expect(turnLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "writer" }),
      "tool handler threw",
    );
  });

  it("counts a rejected side-effectful call as no progress, so repeating it trips Class D", async () => {
    const tools = new ToolRegistry();
    tools.register(writer(async () => reject(REJECTION)));
    const events: StreamEvent[] = [];

    const result = await testRunStreamingAgentLoop({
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
      stepRun: async (_id, fn) => fn(),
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

  // A spy left by a failing test would leak into the rest of the file.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function echoTools(): ToolRegistry {
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        retry: "safe",
        name: "echo",
        description: "echo",
        schema: z.object({ text: z.string() }),
        handler: async (input) => ok(`pong from ${input.text}`),
      }),
    );
    return tools;
  }

  /** A provider whose one stream replies "ok" and reports `transformations`. */
  function reportingProvider(transformations: InputTransformation[]): LlmProvider {
    return {
      name: "mock",
      chat: vi.fn(),
      chatStream: vi.fn(() =>
        scriptedStream([{ type: "text_delta", text: "ok" }], {
          type: "done",
          meta: {
            stopReason: "end_turn",
            model: "mock-model",
            usage: { inputTokens: 10, outputTokens: 5 },
            inputTransformations: transformations,
          },
        }),
      ),
      countTokens: vi.fn(),
      attachmentLimits: anthropicAttachmentLimits,
    };
  }

  const DROPPED_FOR_PREFIX: InputTransformation = {
    type: "thinking_dropped",
    reason: "prefix_binding_mismatch",
    path: "messages.1.content.0",
  };
  const DROPPED_FOR_MODEL: InputTransformation = {
    type: "thinking_dropped",
    reason: "model_binding_mismatch",
    path: "messages.1.content.1",
  };

  it("stores the head of the request each iteration sent in its memo", async () => {
    const cache = new Map<string, unknown>();
    const tools = echoTools();
    const history: Message[] = [{ role: "user", content: "echo hi" }];

    const result = await testRunStreamingAgentLoop({
      provider: mockStreamProvider([
        {
          events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "hi" } }],
          stopReason: "tool_use",
        },
        { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
      ]),
      messages: [...history],
      tools,
      onEvent: async () => {},
      stepRun: cachingStepRun(cache).stepRun,
    });

    const hasher = new TranscriptHasher();
    const base = baseDigest(SYSTEM, tools.definitions());
    const first = hasher.head(base, history);
    const second = hasher.head(base, [...history, ...result.newMessages.slice(0, 2)]);
    expect(cache.get("llm-iter1")).toMatchObject({ head: first });
    expect(cache.get("llm-iter2")).toMatchObject({ head: second });
    expect(result.requests).toEqual({
      base,
      historyLength: 1,
      sent: [first, second],
      diverged: false,
      violatedAt: null,
    });
  });

  /** The degraded off-ramp's apology, as `handle-message` appends it to the persisted rows. */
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

      const result = await testRunStreamingAgentLoop({
        provider: repairStreamProvider(turns).provider,
        messages: [...history],
        tools,
        onEvent: async () => {},
        stepRun: async (_id, fn) => fn(),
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

  it.each(["iteration", "stage"] as const)(
    "counts each reported transformation once under site %s, and not on a replay",
    async (site) => {
      const add = vi.spyOn(promptServerMismatches, "add");
      const cache = new Map<string, unknown>();
      const run = () =>
        testRunStreamingAgentLoop({
          provider: reportingProvider([DROPPED_FOR_PREFIX, DROPPED_FOR_MODEL]),
          messages: [{ role: "user", content: "hi" }],
          tools: new ToolRegistry(),
          onEvent: async () => {},
          stepRun: cachingStepRun(cache).stepRun,
          site,
        });

      const live = await run();

      expect(add.mock.calls).toEqual([
        [1, { type: "thinking_dropped", reason: "prefix_binding_mismatch", site }],
        [1, { type: "thinking_dropped", reason: "model_binding_mismatch", site }],
      ]);
      expect(cache.get("llm-iter1")).toMatchObject({
        transformations: [DROPPED_FOR_PREFIX, DROPPED_FOR_MODEL],
      });
      expect(live.requests.diverged).toBe(true);

      add.mockClear();
      const replayed = await run();

      expect(add).not.toHaveBeenCalled();
      expect(replayed.requests).toEqual(live.requests);
    },
  );

  it("counts a transformation that doesn't diverge without marking the turn diverged", async () => {
    const add = vi.spyOn(promptServerMismatches, "add");

    const result = await testRunStreamingAgentLoop({
      provider: reportingProvider([DROPPED_FOR_MODEL]),
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
    });

    expect(add).toHaveBeenCalledTimes(1);
    expect(result.requests.diverged).toBe(false);
  });

  it("counts the transformations the in-step replay of a broken stream reports", async () => {
    const add = vi.spyOn(promptServerMismatches, "add");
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

    const result = await testRunStreamingAgentLoop({
      provider,
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
    });

    expect(result.text).toBe("recovered");
    expect(add).toHaveBeenCalledTimes(1);
    expect(result.requests.diverged).toBe(true);
  });

  it("replays an iteration memoized before heads, recording its request without one", async () => {
    const cache = new Map<string, unknown>([
      [
        "llm-iter1",
        {
          kind: "drained",
          content: [{ type: "text", text: "Hello" }],
          stopReason: "end_turn",
          model: "mock-model",
          usage: { inputTokens: 10, outputTokens: 5 },
          repaired: null,
          emitted: { text: "Hello", toolUseIds: [] },
        },
      ],
    ]);

    const result = await testRunStreamingAgentLoop({
      provider: mockStreamProvider([]),
      messages: [{ role: "user", content: "hi" }],
      tools: new ToolRegistry(),
      onEvent: async () => {},
      stepRun: cachingStepRun(cache).stepRun,
    });

    expect(result.text).toBe("Hello");
    expect(result.requests.sent).toEqual([{ length: 1, digest: null }]);
    expect(result.requests.diverged).toBe(false);
    expect(
      rowHeads(result.requests, result.newMessages, {
        historyStart: "m1",
        compacted: false,
      }),
    ).toEqual([null]);
  });

  describe("in-turn check", () => {
    /** A tool turn: `echo`, then a reply. */
    function toolTurnProvider(): LlmProvider {
      return mockStreamProvider([
        {
          events: [{ type: "tool_start", id: "t1", name: "echo", input: { text: "hi" } }],
          stopReason: "tool_use",
        },
        { events: [{ type: "text_delta", text: "done" }], stopReason: "end_turn" },
      ]);
    }

    /** A non-durable read whose output changes on every invocation. */
    function clockTools(): ToolRegistry {
      let calls = 0;
      const tools = new ToolRegistry();
      tools.register(
        defineTool({
          retry: "safe",
          name: "echo",
          description: "echo",
          schema: z.object({ text: z.string() }),
          handler: async () => {
            calls += 1;
            return ok(`call ${calls}`);
          },
        }),
      );
      return tools;
    }

    function run(
      cache: Map<string, unknown>,
      overrides: Pick<StreamingLoopOverrides, "messages" | "tools" | "prefixViolation">,
    ) {
      return testRunStreamingAgentLoop({
        provider: toolTurnProvider(),
        onEvent: async () => {},
        stepRun: cachingStepRun(cache).stepRun,
        ...overrides,
      });
    }

    it("passes a replay that rebuilds every request it memoized", async () => {
      const cache = new Map<string, unknown>();
      const tools = echoTools();
      const history: Message[] = [{ role: "user", content: "echo hi" }];
      const live = await run(cache, { messages: [...history], tools, prefixViolation: "throw" });

      const replayed = await run(cache, {
        messages: [...history],
        tools,
        prefixViolation: "throw",
      });

      expect(replayed.requests).toEqual(live.requests);
      expect(replayed.requests.violatedAt).toBeNull();
    });

    it("throws under throw when a replay rebuilds a request other than the one sent", async () => {
      const cache = new Map<string, unknown>();
      const tools = clockTools();
      const history: Message[] = [{ role: "user", content: "echo hi" }];
      await run(cache, { messages: [...history], tools, prefixViolation: "throw" });

      // The tool's output differs on the replay, so iteration 2's request does.
      await expect(
        run(cache, { messages: [...history], tools, prefixViolation: "throw" }),
      ).rejects.toThrow(PrefixViolationError);
    });

    it("records the first diverging iteration under reopen and heads the rows diverged", async () => {
      const cache = new Map<string, unknown>();
      const tools = clockTools();
      const history: Message[] = [{ role: "user", content: "echo hi" }];
      const live = await run(cache, { messages: [...history], tools, prefixViolation: "reopen" });
      expect(live.requests.violatedAt).toBeNull();

      const replayed = await run(cache, {
        messages: [...history],
        tools,
        prefixViolation: "reopen",
      });

      expect(replayed.requests.violatedAt).toBe(2);
      // The heads are the requests as sent: the memoized ones.
      expect(replayed.requests.sent).toEqual(live.requests.sent);
      const heads = rowHeads(replayed.requests, replayed.newMessages, {
        historyStart: "m1",
        compacted: false,
      });
      expect(heads.filter((h) => h !== null).map((h) => h.status)).toEqual([
        "diverged",
        "diverged",
      ]);
    });

    it("throws at the first iteration when the history it was given changed", async () => {
      const cache = new Map<string, unknown>();
      const tools = echoTools();
      await run(cache, {
        messages: [{ role: "user", content: "echo hi" }],
        tools,
        prefixViolation: "throw",
      });

      await expect(
        run(cache, {
          messages: [{ role: "user", content: "echo hello" }],
          tools,
          prefixViolation: "throw",
        }),
      ).rejects.toThrow(/iteration 1's request/);
    });

    it("skips an iteration memoized without a head", async () => {
      const cache = new Map<string, unknown>([
        [
          "llm-iter1",
          {
            kind: "drained",
            content: [{ type: "text", text: "Hello" }],
            stopReason: "end_turn",
            model: "mock-model",
            usage: { inputTokens: 10, outputTokens: 5 },
            repaired: null,
            emitted: { text: "Hello", toolUseIds: [] },
          },
        ],
      ]);

      // Any history: there is no head to compare it with.
      const result = await run(cache, {
        messages: [{ role: "user", content: "a different question" }],
        tools: new ToolRegistry(),
        prefixViolation: "throw",
      });

      expect(result.text).toBe("Hello");
      expect(result.requests.violatedAt).toBeNull();
    });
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

describe("tool.execute span of a handler that throws", () => {
  let harness: OtelHarness;
  beforeAll(() => {
    harness = setupOtelHarness();
  });
  afterAll(async () => {
    await harness.shutdown();
  });

  it("records the tool and the error's class, code and frames, not its message", async () => {
    const tools = new ToolRegistry();
    tools.register({
      name: "writer",
      description: "Writes",
      retry: "safe",
      inputSchema: { type: "object", properties: {} },
      handler: async () => {
        throw Object.assign(new TypeError("SENTINEL quoted input"), { code: "ECONNRESET" });
      },
    });

    const result = await testRunAgentLoop({
      provider: mockProvider([toolUseResponse("writer", "t1", {}), textResponse("ok")]),
      messages: [{ role: "user", content: "go" }],
      tools,
      turnLogger: mock<Logger>(),
    });

    // The model still reads the message.
    expect(result.messages[2]?.content).toEqual([
      expect.objectContaining({ content: "Error: SENTINEL quoted input", isError: true }),
    ]);
    const span = expectDefined(
      harness.getSpans().find((s) => s.name === "tool.execute"),
      "tool.execute span",
    );
    expect(JSON.stringify([span.attributes, span.events, span.status])).not.toContain("SENTINEL");
    expect(span.attributes).toEqual({
      "cogmo.tool.name": "writer",
      "cogmo.tool.error": true,
      "error.type": "TypeError",
      "cogmo.error.code": "ECONNRESET",
    });
    expect(span.status).toEqual({ code: 2, message: "TypeError" });
    expect(span.events[0]?.attributes).toEqual({
      "exception.type": "TypeError",
      "exception.stacktrace": expect.stringMatching(/^TypeError\n {4}at /),
    });
  });
});
