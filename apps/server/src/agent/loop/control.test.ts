import { ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ContentBlock, Message, StopReason, ToolUseBlock } from "../../llm/types.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import {
  CLASS_D_CONSECUTIVE_LIMIT,
  CLASS_D_CUMULATIVE_LIMIT,
  formatCutOffToolArgsContent,
  INITIAL_BUDGETS,
  truncationNotice,
} from "../repair.js";
import { defineTool, ToolRegistry } from "../tools.js";
import {
  closeIteration,
  type DrainedIteration,
  decideIteration,
  initialLoopControl,
  interceptCalls,
  type ReplayedIteration,
  type ReplayedToolResult,
  recordSent,
  replayLoopControl,
  toolResultBlock,
  UNKNOWN_TOOL_RESULT,
} from "./control.js";

const HEAD = { length: 1, digest: "a".repeat(64) };

function registry(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register(
    defineTool({
      name: "read",
      description: "reads",
      schema: z.object({ q: z.string() }),
      sideEffectful: false,
      invocationBudget: 1,
      handler: async () => ok("read"),
    }),
  );
  tools.register(
    defineTool({
      name: "write",
      description: "writes",
      schema: z.object({ text: z.string() }),
      handler: async () => ok("written"),
    }),
  );
  return tools;
}

function use(id: string, name: string, input: unknown = {}): ToolUseBlock {
  return { type: "tool_use", id, name, input };
}

function drained(
  content: ContentBlock[],
  stopReason: StopReason,
  overrides: Partial<DrainedIteration> = {},
): DrainedIteration {
  return {
    content,
    stopReason,
    repaired: null,
    head: HEAD,
    transformations: [],
    emitted: { text: "", toolUseIds: [] },
    ...overrides,
  };
}

function result(toolUseId: string, isError: boolean): ContentBlock {
  return isError
    ? { type: "tool_result", toolUseId, content: "Error: no", isError: true }
    : { type: "tool_result", toolUseId, content: "fine" };
}

describe("recordSent", () => {
  it("extends the head chain and the ledger, and marks a diverging transformation", () => {
    const start = initialLoopControl();
    const plain = recordSent(start, {
      head: HEAD,
      transformations: [{ type: "thinking_dropped", reason: "other", path: "p" }],
      emitted: { text: "hi", toolUseIds: ["t1"] },
    });
    expect(plain).toEqual({
      ...start,
      sent: [HEAD],
      diverged: false,
      streamed: { text: "hi", toolUseIds: ["t1"] },
    });
    const diverging = recordSent(plain, {
      head: { length: 3, digest: null },
      transformations: [{ type: "thinking_dropped", reason: "prefix_binding_mismatch", path: "p" }],
      emitted: { text: " there", toolUseIds: [] },
    });
    expect(diverging.diverged).toBe(true);
    expect(diverging.sent).toEqual([HEAD, { length: 3, digest: null }]);
    expect(diverging.streamed.text).toBe("hi there");
    expect(start).toEqual(initialLoopControl());
  });
});

describe("decideIteration", () => {
  const tools = registry();

  it("degrades a refusal and spends nothing", () => {
    const { verdict, control } = decideIteration(
      initialLoopControl(),
      drained([], "refusal"),
      [],
      tools,
    );
    expect(verdict).toMatchObject({ kind: "degrade", subtype: "refusal" });
    expect(control.budgets).toEqual(INITIAL_BUDGETS);
    expect(control.sent).toEqual([HEAD]);
  });

  it("answers an empty reply with the continuation prompt once, then degrades", () => {
    const first = decideIteration(initialLoopControl(), drained([], "end_turn"), [], tools);
    expect(first.verdict).toEqual({
      kind: "continue",
      continuation: {
        role: "user",
        content: [
          { type: "text", text: "Please complete your response.", harness: "continuation" },
        ],
      },
    });
    expect(first.postStream.kind).toBe("repair");
    expect(first.control.budgets.empty_end_turn).toBe(0);
    const second = decideIteration(first.control, drained([], "end_turn"), [], tools);
    expect(second.verdict).toMatchObject({ kind: "degrade", subtype: "empty_end_turn" });
  });

  it("spends the stream replay's budget before classifying", () => {
    const { control } = decideIteration(
      initialLoopControl(),
      drained([{ type: "text", text: "ok" }], "end_turn", { repaired: "stream_truncation" }),
      [],
      tools,
    );
    expect(control.budgets).toEqual({ ...INITIAL_BUDGETS, stream_truncation: 0 });
  });

  it("ends on text with no call", () => {
    const { verdict } = decideIteration(
      initialLoopControl(),
      drained([{ type: "text", text: "done" }], "end_turn"),
      [],
      tools,
    );
    expect(verdict).toEqual({ kind: "final" });
  });

  it("marks a reply the output cap cut off, the notice on the ledger", () => {
    const { verdict, control } = decideIteration(
      initialLoopControl(),
      drained([{ type: "text", text: "partial" }], "max_tokens", {
        emitted: { text: "partial", toolUseIds: [] },
      }),
      [],
      tools,
    );
    const notice = truncationNotice("partial");
    expect(verdict).toEqual({ kind: "truncated", notice });
    expect(control.streamed.text).toBe(`partial${notice}`);
  });

  it("runs the calls of a response, a cut-off call answered as cut off", () => {
    const { verdict, control } = decideIteration(
      initialLoopControl(),
      drained([use("w1", "write"), use("w2", "write")], "max_tokens"),
      [],
      tools,
    );
    assertKind(verdict, "tools");
    expect(verdict.intercepted).toEqual([
      {
        position: 1,
        reason: "cut_off",
        content: formatCutOffToolArgsContent("write"),
        result: {
          type: "tool_result",
          toolUseId: "w2",
          content: formatCutOffToolArgsContent("write"),
          isError: true,
        },
      },
    ]);
    expect(control.budgets.max_tokens).toBe(0);
  });

  it("runs a response's calls with none intercepted", () => {
    const { verdict } = decideIteration(
      initialLoopControl(),
      drained([use("w1", "write")], "tool_use"),
      [],
      tools,
    );
    expect(verdict).toEqual({ kind: "tools", intercepted: [], nudges: [] });
  });
});

describe("interceptCalls", () => {
  const tools = registry();
  const earlier: Message[] = [
    { role: "assistant", content: [use("r0", "read", { q: "x" })] },
    {
      role: "user",
      content: [{ type: "tool_result", toolUseId: "r0", content: "Error: gone", isError: true }],
    },
  ];

  it("nudges every call of a tool past its budget of iterations", () => {
    const { intercepted, nudges } = interceptCalls(
      earlier,
      [use("r1", "read", { q: "y" }), use("r2", "read", { q: "z" }), use("w1", "write")],
      tools,
      null,
    );
    expect(intercepted.map((c) => [c.position, c.reason])).toEqual([
      [0, "volume_nudge"],
      [1, "volume_nudge"],
    ]);
    expect(expectDefined(intercepted[0]).result).toMatchObject({
      toolUseId: "r1",
      isError: true,
      harness: "volume_nudge",
    });
    expect(nudges).toEqual([
      {
        tool: "read",
        batchCount: 2,
        callCount: 3,
        blocksInBatch: 2,
        budget: 1,
        outcomeMix: { successes: 0, failures: 1 },
      },
    ]);
  });

  it("admits a tool within its budget", () => {
    expect(interceptCalls([], [use("r1", "read")], tools, null)).toEqual({
      intercepted: [],
      nudges: [],
    });
  });

  it("answers a cut-off call as cut off over its volume nudge", () => {
    const { intercepted } = interceptCalls(earlier, [use("r1", "read")], tools, {
      toolUseId: "r1",
      toolName: "read",
    });
    expect(intercepted).toEqual([expect.objectContaining({ position: 0, reason: "cut_off" })]);
  });

  it("answers a call to a tool the registry doesn't hold as unknown", () => {
    const { intercepted, nudges } = interceptCalls([], [use("g1", "ghost")], tools, null);
    expect(intercepted).toEqual([
      {
        position: 0,
        reason: "unknown_tool",
        content: 'Error: unknown tool "ghost"',
        result: {
          type: "tool_result",
          toolUseId: "g1",
          content: 'Error: unknown tool "ghost"',
          isError: true,
        },
      },
    ]);
    expect(nudges).toEqual([]);
  });
});

describe("closeIteration", () => {
  const tools = registry();
  const reading = [use("r1", "read", { q: "x" })];

  function closeTimes(n: number, toolUses: ToolUseBlock[]): ReturnType<typeof closeIteration> {
    return Array.from({ length: n }).reduce<ReturnType<typeof closeIteration>>(
      (prev) => closeIteration(prev.control, toolUses, [result("r1", false)], tools),
      { kind: "continue", control: initialLoopControl() },
    );
  }

  it("resets the consecutive run on a side effect and counts nothing", () => {
    const counted = closeTimes(2, reading);
    const close = closeIteration(
      counted.control,
      [use("w1", "write")],
      [result("w1", false)],
      tools,
    );
    expect(close.kind).toBe("continue");
    expect(close.control.classD.consecutive).toBeNull();
    expect(close.control.classD.cumulative).toEqual(counted.control.classD.cumulative);
  });

  it("counts an errored call to a side-effectful tool as no progress", () => {
    const close = closeIteration(
      initialLoopControl(),
      [use("w1", "write")],
      [result("w1", true)],
      tools,
    );
    expect(close.control.classD.consecutive?.count).toBe(1);
  });

  it("trips stuck_loop at the consecutive limit", () => {
    expect(closeTimes(CLASS_D_CONSECUTIVE_LIMIT - 1, reading).kind).toBe("continue");
    const trip = closeTimes(CLASS_D_CONSECUTIVE_LIMIT, reading);
    assertKind(trip, "degrade");
    expect(trip).toMatchObject({ subtype: "stuck_loop", consecutiveCount: 3, cumulativeCount: 3 });
  });

  it("trips stuck_loop_cumulative on an alternating pattern", () => {
    const other = [use("r1", "read", { q: "other" })];
    const pattern = Array.from({ length: CLASS_D_CUMULATIVE_LIMIT * 2 - 1 }, (_, i) =>
      i % 2 === 0 ? reading : other,
    );
    const close = pattern.reduce<ReturnType<typeof closeIteration>>(
      (prev, toolUses) =>
        prev.kind === "degrade"
          ? prev
          : closeIteration(prev.control, toolUses, [result("r1", false)], tools),
      { kind: "continue", control: initialLoopControl() },
    );
    assertKind(close, "degrade");
    expect(close).toMatchObject({ subtype: "stuck_loop_cumulative", consecutiveCount: 1 });
  });

  it("refuses an iteration with no calls", () => {
    expect(() => closeIteration(initialLoopControl(), [], [], tools)).toThrow();
  });
});

describe("toolResultBlock", () => {
  const settled = (outcome: Extract<ReplayedToolResult, { status: "settled" }>["outcome"]) =>
    toolResultBlock("t1", { position: 0, status: "settled", outcome });

  it("maps each stored outcome to the block the model reads", () => {
    expect(settled({ kind: "ok", content: "fine" })).toEqual({
      type: "tool_result",
      toolUseId: "t1",
      content: "fine",
    });
    for (const kind of ["rejected", "error"] as const) {
      expect(settled({ kind, message: "no" })).toEqual({
        type: "tool_result",
        toolUseId: "t1",
        content: "Error: no",
        isError: true,
      });
    }
    expect(settled({ kind: "unknown" })).toEqual({
      type: "tool_result",
      toolUseId: "t1",
      content: UNKNOWN_TOOL_RESULT,
      isError: true,
    });
    expect(
      toolResultBlock("t1", {
        position: 0,
        status: "synthetic",
        outcome: { kind: "synthetic", content: "stop" },
        syntheticReason: "volume_nudge",
      }),
    ).toEqual({
      type: "tool_result",
      toolUseId: "t1",
      content: "stop",
      isError: true,
      harness: "volume_nudge",
    });
    expect(
      toolResultBlock("t1", {
        position: 0,
        status: "synthetic",
        outcome: { kind: "synthetic", content: "not run" },
        syntheticReason: "not_started",
      }),
    ).toEqual({ type: "tool_result", toolUseId: "t1", content: "not run", isError: true });
  });
});

describe("replayLoopControl", () => {
  const tools = registry();

  function stored(
    content: ContentBlock[],
    verdict: ReplayedIteration["outcome"]["verdict"],
    toolResults: ReplayedToolResult[],
    syntheticMessages: Message[],
  ): ReplayedIteration {
    return {
      outcome: {
        kind: "drained",
        content,
        stopReason: "tool_use",
        model: "m",
        usage: { inputTokens: 1, outputTokens: 1 },
        repaired: null,
        emitted: { text: "", toolUseIds: [] },
        head: HEAD,
        verdict,
        syntheticMessages,
      },
      toolResults,
    };
  }

  it("starts from the initial state with no rows", () => {
    expect(replayLoopControl([], tools)).toEqual({ control: initialLoopControl(), messages: [] });
  });

  it("drops a continued response for its continuation prompt and spends the budget", () => {
    const continuation: Message = {
      role: "user",
      content: [{ type: "text", text: "go on", harness: "continuation" }],
    };
    const replay = replayLoopControl(
      [
        stored(
          [],
          {
            kind: "repair",
            subtype: "empty_end_turn",
            instructions: { kind: "continuation_prompt", text: "go on" },
          },
          [],
          [continuation],
        ),
      ],
      tools,
    );
    expect(replay.messages).toEqual([continuation]);
    expect(replay.control.budgets.empty_end_turn).toBe(0);
  });

  it("keeps a truncated reply with its notice, on the ledger too", () => {
    const notice = truncationNotice("cut");
    const replay = replayLoopControl(
      [stored([{ type: "text", text: "cut" }], { kind: "truncated" }, [], [])],
      tools,
    );
    expect(replay.messages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "cut" },
          { type: "text", text: notice, harness: "truncation_notice" },
        ],
      },
    ]);
    expect(replay.control.streamed.text).toBe(notice);
  });

  it("drops a Class D trip's response and results", () => {
    const row = stored(
      [use("r1", "read", { q: "x" })],
      { kind: "ok" },
      [{ position: 0, status: "settled", outcome: { kind: "ok", content: "read" } }],
      [],
    );
    const replay = replayLoopControl(
      Array.from({ length: CLASS_D_CONSECUTIVE_LIMIT }, () => row),
      tools,
    );
    expect(replay.messages).toHaveLength(2 * (CLASS_D_CONSECUTIVE_LIMIT - 1));
    expect(replay.control.classD.consecutive?.count).toBe(CLASS_D_CONSECUTIVE_LIMIT);
  });

  it("refuses an iteration missing a position's result", () => {
    expect(() =>
      replayLoopControl([stored([use("w1", "write")], { kind: "ok" }, [], [])], tools),
    ).toThrow("no tool result at position 0");
  });

  it("refuses a stored post-stream verdict of a stream replay", () => {
    const verdict = {
      kind: "repair",
      subtype: "stream_truncation",
      instructions: { kind: "stream_replay" },
    } as const;
    expect(() => replayLoopControl([stored([], verdict, [], [])], tools)).toThrow(
      "holds a stream replay",
    );
  });
});
