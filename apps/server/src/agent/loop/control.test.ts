import { ok } from "neverthrow";
import { match } from "ts-pattern";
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
import type { TurnIterationOutcomeValue } from "../store/schema.js";
import type {
  TurnIteration,
  TurnIterationWithResults,
  TurnToolResult,
} from "../store/turn-iterations.js";
import { defineTool, ToolRegistry } from "../tools.js";
import {
  closeIteration,
  type DrainedIteration,
  decideIteration,
  initialLoopControl,
  interceptCalls,
  type ReplayedToolResult,
  recordSent,
  replayLoopControl,
  toolResultBlock,
  UNKNOWN_TOOL_RESULT,
} from "./control.js";

const HEAD = { length: 1, digest: "a".repeat(64) };

type DrainedOutcome = Extract<TurnIterationOutcomeValue, { kind: "drained" }>;

function registry(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register(
    defineTool({
      retry: "safe",
      requires: "any_turn",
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
      retry: "safe",
      requires: "any_turn",
      name: "write",
      description: "writes",
      schema: z.object({ text: z.string() }),
      handler: async () => ok("written"),
    }),
  );
  return tools;
}

function use(id: string, name: string, input: unknown): ToolUseBlock {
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

/** The stored result of the call at `position`. */
function settled(
  kind: "ok" | "rejected" | "error" | "unknown",
  position: number,
): ReplayedToolResult {
  const outcome = match(kind)
    .returnType<Extract<ReplayedToolResult, { status: "settled" }>["outcome"]>()
    .with("ok", () => ({ kind: "ok", content: "fine" }))
    .with("rejected", "error", (failed) => ({ kind: failed, message: "no" }))
    .with("unknown", () => ({ kind: "unknown" }))
    .exhaustive();
  return { position, status: "settled", outcome };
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
      head: { length: 3, digest: "later" },
      transformations: [{ type: "thinking_dropped", reason: "prefix_binding_mismatch", path: "p" }],
      emitted: { text: " there", toolUseIds: [] },
    });
    expect(diverging.diverged).toBe(true);
    expect(diverging.sent).toEqual([HEAD, { length: 3, digest: "later" }]);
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
      drained([use("w1", "write", {}), use("w2", "write", {})], "max_tokens"),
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

  describe("a turn that keeps reaching the output cap", () => {
    // Each response's calls are whole: the cap cut the text after them.
    const capped = (n: number) =>
      drained(
        [use(`w${n}`, "write", { text: `${n}` }), { type: "text", text: "Next I" }],
        "max_tokens",
      );
    const twice = () => {
      const first = decideIteration(initialLoopControl(), capped(1), [], tools);
      const second = decideIteration(first.control, capped(2), [], tools);
      expect([first.verdict.kind, second.verdict.kind]).toEqual(["tools", "tools"]);
      return second.control;
    };

    it("degrades on the third capped response, running none of its calls", () => {
      const third = decideIteration(twice(), capped(3), [], tools);

      expect(third.verdict).toMatchObject({ kind: "degrade", subtype: "max_tokens" });
      expect(third.postStream.kind).toBe("degrade");
    });

    it("counts across responses that finished", () => {
      const between = decideIteration(
        twice(),
        drained([use("w", "write", { text: "x" })], "tool_use"),
        [],
        tools,
      );
      expect(between.verdict.kind).toBe("tools");

      const third = decideIteration(between.control, capped(3), [], tools);
      expect(third.verdict).toMatchObject({ kind: "degrade", subtype: "max_tokens" });
    });

    it("degrades a cut-off call the repair budget would still answer", () => {
      const { verdict, control } = decideIteration(
        twice(),
        drained([use("w3", "write", {})], "max_tokens"),
        [],
        tools,
      );
      expect(verdict).toMatchObject({ kind: "degrade", subtype: "max_tokens" });
      expect(control.budgets.max_tokens).toBe(1);
    });

    it("keeps a third capped response that is a text reply", () => {
      const { verdict } = decideIteration(
        twice(),
        drained([{ type: "text", text: "partial" }], "max_tokens"),
        [],
        tools,
      );
      expect(verdict.kind).toBe("truncated");
    });
  });

  it("runs a response's calls with none intercepted", () => {
    const { verdict } = decideIteration(
      initialLoopControl(),
      drained([use("w1", "write", {})], "tool_use"),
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
      [use("r1", "read", { q: "y" }), use("r2", "read", { q: "z" }), use("w1", "write", {})],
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
    expect(interceptCalls([], [use("r1", "read", {})], tools, null)).toEqual({
      intercepted: [],
      nudges: [],
    });
  });

  it("answers a cut-off call as cut off over its volume nudge", () => {
    const { intercepted } = interceptCalls(earlier, [use("r1", "read", {})], tools, {
      toolUseId: "r1",
      toolName: "read",
    });
    expect(intercepted).toEqual([expect.objectContaining({ position: 0, reason: "cut_off" })]);
  });

  it("answers a call to a tool the registry doesn't hold as unknown", () => {
    const { intercepted, nudges } = interceptCalls([], [use("g1", "ghost", {})], tools, null);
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
      (prev) => closeIteration(prev.control, toolUses, [settled("ok", 0)], tools),
      { kind: "continue", control: initialLoopControl() },
    );
  }

  it("resets the consecutive run on a side effect and counts nothing", () => {
    const counted = closeTimes(2, reading);
    const close = closeIteration(
      counted.control,
      [use("w1", "write", {})],
      [settled("ok", 0)],
      tools,
    );
    expect(close.kind).toBe("continue");
    expect(close.control.classD.consecutive).toBeNull();
    expect(close.control.classD.cumulative).toEqual(counted.control.classD.cumulative);
  });

  it.each(["rejected", "error"] as const)(
    "counts a %s call to a side-effectful tool as no progress",
    (kind) => {
      const close = closeIteration(
        initialLoopControl(),
        [use("w1", "write", {})],
        [settled(kind, 0)],
        tools,
      );
      expect(close.control.classD.consecutive?.count).toBe(1);
    },
  );

  it("never trips on a repeated call that may have taken effect", () => {
    const writing = [use("w1", "write", { text: "x" })];
    const close = Array.from({ length: CLASS_D_CUMULATIVE_LIMIT }).reduce<
      ReturnType<typeof closeIteration>
    >((prev) => closeIteration(prev.control, writing, [settled("unknown", 0)], tools), {
      kind: "continue",
      control: initialLoopControl(),
    });
    expect(close.kind).toBe("continue");
    expect(close.control.classD).toEqual(initialLoopControl().classD);
  });

  it("tells calls apart by position when a provider gives them one id", () => {
    const close = closeIteration(
      initialLoopControl(),
      [use("", "write", {}), use("", "read", { q: "x" })],
      [settled("unknown", 0), settled("error", 1)],
      tools,
    );
    expect(close.control.classD.consecutive).toBeNull();
  });

  it("counts an unsettled call to a side-effect-free tool as no progress", () => {
    const close = closeIteration(initialLoopControl(), reading, [settled("unknown", 0)], tools);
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
          : closeIteration(prev.control, toolUses, [settled("ok", 0)], tools),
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
  const ROW = { turnId: "turn-1", lease: 1, createdAt: new Date(0) };
  const reading = [use("r1", "read", { q: "x" })];

  function outcome(
    content: ContentBlock[],
    verdict: DrainedOutcome["verdict"],
    syntheticMessages: Message[],
  ): DrainedOutcome {
    return {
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
    };
  }

  function completed(
    iteration: number,
    drainedOutcome: DrainedOutcome,
    toolResults: TurnToolResult[],
  ): TurnIterationWithResults {
    return {
      iteration: { ...ROW, iteration, status: "completed", outcome: drainedOutcome },
      toolResults,
    };
  }

  function okResult(iteration: number, position: number, toolUseId: string): TurnToolResult {
    return {
      ...ROW,
      iteration,
      position,
      toolUseId,
      toolName: "read",
      status: "settled",
      outcome: { kind: "ok", content: "read" },
    };
  }

  /** `n` side-effect-free rounds of the same call, every one closed `completed`. */
  function readingRounds(n: number): TurnIterationWithResults[] {
    return Array.from({ length: n }, (_, i) =>
      completed(i + 1, outcome(reading, { kind: "ok" }, []), [okResult(i + 1, 0, "r1")]),
    );
  }

  it("starts from the initial state with no rows", () => {
    expect(replayLoopControl([], tools)).toEqual({ control: initialLoopControl(), messages: [] });
  });

  it("drops a continued response for its continuation prompt and spends the budget", () => {
    const continuation: Message = {
      role: "user",
      content: [{ type: "text", text: "go on", harness: "continuation" }],
    };
    const verdict = {
      kind: "repair",
      subtype: "empty_end_turn",
      instructions: { kind: "continuation_prompt", text: "go on" },
    } as const;
    const replay = replayLoopControl(
      [completed(1, outcome([], verdict, [continuation]), [])],
      tools,
    );
    expect(replay.messages).toEqual([continuation]);
    expect(replay.control.budgets.empty_end_turn).toBe(0);
  });

  it("keeps a truncated reply with its notice, on the ledger too", () => {
    const notice = truncationNotice("cut");
    const replay = replayLoopControl(
      [completed(1, outcome([{ type: "text", text: "cut" }], { kind: "truncated" }, []), [])],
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

  it("drops a Class D pair only where the stored status says the iteration degraded", () => {
    const rounds = readingRounds(CLASS_D_CONSECUTIVE_LIMIT);
    const n = CLASS_D_CONSECUTIVE_LIMIT;
    const stuck: TurnIterationWithResults = {
      iteration: {
        ...ROW,
        iteration: n,
        status: "degraded",
        degradeReason: "stuck_loop",
        outcome: outcome(reading, { kind: "ok" }, []),
        apology: null,
      },
      toolResults: [okResult(n, 0, "r1")],
    };
    const kept = replayLoopControl(rounds, tools);
    const dropped = replayLoopControl([...rounds.slice(0, -1), stuck], tools);
    expect(kept.messages).toHaveLength(2 * CLASS_D_CONSECUTIVE_LIMIT);
    expect(dropped.messages).toEqual(kept.messages.slice(0, -2));
    expect(dropped.control).toEqual(kept.control);
    expect(kept.control.classD.consecutive?.count).toBe(CLASS_D_CONSECUTIVE_LIMIT);
  });

  describe("refuses what no next iteration follows", () => {
    const partial: Extract<TurnIterationOutcomeValue, { kind: "partial" }> = {
      kind: "partial",
      emitted: { text: "said", toolUseIds: [] },
    };
    const statuses: Array<[string, TurnIteration]> = [
      ["is open", { ...ROW, iteration: 1, status: "open" }],
      [
        "is awaiting_tools",
        {
          ...ROW,
          iteration: 1,
          status: "awaiting_tools",
          outcome: outcome(reading, { kind: "ok" }, []),
        },
      ],
      ["is failed", { ...ROW, iteration: 1, status: "failed", outcome: null }],
      [
        "is degraded (refusal) with a partial outcome",
        {
          ...ROW,
          iteration: 1,
          status: "degraded",
          degradeReason: "refusal",
          outcome: partial,
          apology: null,
        },
      ],
      [
        "is degraded (iteration_cap) with a partial outcome",
        {
          ...ROW,
          iteration: 1,
          status: "degraded",
          degradeReason: "iteration_cap",
          outcome: partial,
          apology: null,
        },
      ],
    ];
    it.each(statuses)("an iteration that %s", (why, iteration) => {
      expect(() => replayLoopControl([{ iteration, toolResults: [] }], tools)).toThrow(
        `replayLoopControl: stored iteration 1 ${why}`,
      );
    });

    it("a completed iteration holding a post-stream degrade", () => {
      const verdict = { kind: "degrade", reason: "r", subtype: "max_tokens" } as const;
      expect(() => replayLoopControl([completed(1, outcome([], verdict, []), [])], tools)).toThrow(
        "stored iteration 1 holds a post-stream degrade",
      );
    });

    it("a stored post-stream verdict of a stream replay", () => {
      const verdict = {
        kind: "repair",
        subtype: "stream_truncation",
        instructions: { kind: "stream_replay" },
      } as const;
      expect(() => replayLoopControl([completed(1, outcome([], verdict, []), [])], tools)).toThrow(
        "stored iteration 1 holds a post-stream stream replay",
      );
    });

    it("a stuck loop without a tool round", () => {
      const iteration: TurnIteration = {
        ...ROW,
        iteration: 1,
        status: "degraded",
        degradeReason: "stuck_loop",
        outcome: outcome([{ type: "text", text: "hi" }], { kind: "ok" }, []),
        apology: null,
      };
      expect(() => replayLoopControl([{ iteration, toolResults: [] }], tools)).toThrow(
        "stored iteration 1 is a stuck loop without a tool round",
      );
    });

    it("iterations that are not a prefix in order", () => {
      expect(() => replayLoopControl(readingRounds(2).reverse(), tools)).toThrow(
        "stored iteration 2 is at index 1 of the prefix",
      );
    });

    it("an iteration after a stuck-loop ending", () => {
      const stuck: TurnIterationWithResults = {
        iteration: {
          ...ROW,
          iteration: 1,
          status: "degraded",
          degradeReason: "stuck_loop",
          outcome: outcome(reading, { kind: "ok" }, []),
          apology: null,
        },
        toolResults: [okResult(1, 0, "r1")],
      };
      const [, next] = readingRounds(2);
      expect(() => replayLoopControl([stuck, expectDefined(next, "round 2")], tools)).toThrow(
        "stored iteration 2 follows a stuck-loop ending",
      );
    });
  });

  describe("refuses results that don't pair one to one with the calls", () => {
    const twoCalls = outcome(
      [use("r1", "read", { q: "x" }), use("r2", "read", { q: "y" })],
      { kind: "ok" },
      [],
    );

    it("a position with no result", () => {
      expect(() =>
        replayLoopControl([completed(1, twoCalls, [okResult(1, 0, "r1")])], tools),
      ).toThrow("stored iteration 1 has no tool result at position 1");
    });

    it("two results at one position", () => {
      const rows = [okResult(1, 0, "r1"), okResult(1, 1, "r2"), okResult(1, 1, "r2")];
      expect(() => replayLoopControl([completed(1, twoCalls, rows)], tools)).toThrow(
        "stored iteration 1 has two results at position 1",
      );
    });

    it("a result past the last call", () => {
      const rows = [okResult(1, 0, "r1"), okResult(1, 1, "r2"), okResult(1, 2, "r3")];
      expect(() => replayLoopControl([completed(1, twoCalls, rows)], tools)).toThrow(
        "stored iteration 1 has a result at position 2 past its 2 calls",
      );
    });

    it("a result on an iteration with no calls", () => {
      const reply = outcome([{ type: "text", text: "done" }], { kind: "ok" }, []);
      expect(() => replayLoopControl([completed(1, reply, [okResult(1, 0, "r1")])], tools)).toThrow(
        "stored iteration 1 has a result at position 0 past its 0 calls",
      );
    });

    it("a result still started", () => {
      const started: TurnToolResult = {
        ...ROW,
        iteration: 1,
        position: 1,
        toolUseId: "r2",
        toolName: "read",
        status: "started",
      };
      expect(() =>
        replayLoopControl([completed(1, twoCalls, [okResult(1, 0, "r1"), started])], tools),
      ).toThrow("stored iteration 1 has a started result at position 1");
    });
  });
});
