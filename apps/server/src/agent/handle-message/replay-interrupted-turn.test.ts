import { ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import type { ContentBlock } from "../../llm/types.js";
import { UNKNOWN_TOOL_RESULT } from "../loop/control.js";
import type { TurnIterationOutcomeValue } from "../store/schema.js";
import type {
  TurnIteration,
  TurnIterationWithResults,
  TurnToolResult,
} from "../store/turn-iterations.js";
import { ToolRegistry } from "../tools.js";
import { INTERRUPT_NOTICE_BLOCK, replayInterruptedTurn } from "./replay-interrupted-turn.js";

type DrainedOutcome = Extract<TurnIterationOutcomeValue, { kind: "drained" }>;

const FIELDS = { turnId: "turn-1", lease: 1, createdAt: new Date(0) };
const CLOSING = { role: "assistant", content: [INTERRUPT_NOTICE_BLOCK] };

function tools(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register({
    retry: "safe",
    name: "tool_a",
    description: "A test tool.",
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    handler: async () => ok("ok"),
  });
  return registry;
}

const head = (length: number) => ({ length, digest: `digest-${length}` });

function drained(content: ContentBlock[], length: number): DrainedOutcome {
  return {
    kind: "drained",
    content,
    stopReason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
    model: "mock-model",
    usage: { inputTokens: 10, outputTokens: 5 },
    repaired: null,
    emitted: { text: "", toolUseIds: [] },
    head: head(length),
    verdict: { kind: "ok" },
    syntheticMessages: [],
  };
}

const call = (id: string): ContentBlock => ({
  type: "tool_use",
  id,
  name: "tool_a",
  input: { q: id },
});

/** A tool round of three calls as the interrupt's close leaves it: ok, `unknown`, `not_started`. */
function closedToolRound(iteration: number): TurnIterationWithResults {
  const base = { ...FIELDS, iteration };
  const at = (position: number) => ({
    ...base,
    position,
    toolUseId: `c${position}`,
    toolName: "tool_a",
  });
  const toolResults: TurnToolResult[] = [
    { ...at(0), status: "settled", outcome: { kind: "ok", content: "found" } },
    { ...at(1), status: "settled", outcome: { kind: "unknown" } },
    {
      ...at(2),
      lease: 9,
      status: "synthetic",
      outcome: { kind: "synthetic", content: "not run" },
      syntheticReason: "not_started",
    },
  ];
  return {
    iteration: {
      ...base,
      status: "completed",
      outcome: drained([{ type: "text", text: "Looking." }, call("c0"), call("c1"), call("c2")], 3),
    },
    toolResults,
  };
}

function fragment(
  iteration: number,
  partial: Extract<TurnIterationOutcomeValue, { kind: "partial" }>,
): TurnIterationWithResults {
  return {
    iteration: { ...FIELDS, iteration, status: "interrupted", outcome: partial },
    toolResults: [],
  };
}

describe("replayInterruptedTurn", () => {
  it("keeps the closing row alone for a turn with no iteration", () => {
    expect(replayInterruptedTurn([], tools())).toEqual({
      kept: [CLOSING],
      sent: [],
      diverged: false,
      outputTokens: 0,
    });
  });

  it("puts the closing row after a tool round the interrupt closed, its results as stored", () => {
    const replayed = replayInterruptedTurn([closedToolRound(1)], tools());
    expect(replayed.kept).toEqual([
      {
        role: "assistant",
        content: [{ type: "text", text: "Looking." }, call("c0"), call("c1"), call("c2")],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolUseId: "c0", content: "found" },
          { type: "tool_result", toolUseId: "c1", content: UNKNOWN_TOOL_RESULT, isError: true },
          expect.objectContaining({ type: "tool_result", toolUseId: "c2" }),
        ],
      },
      CLOSING,
    ]);
    expect(replayed.sent).toEqual([head(3)]);
    expect(replayed.outputTokens).toBe(5);
  });

  it("makes the closing copy the second block of the fragment's row, with the fragment's head", () => {
    const replayed = replayInterruptedTurn(
      [
        closedToolRound(1),
        fragment(2, {
          kind: "partial",
          emitted: { text: "Half an ans", toolUseIds: ["c9"] },
          head: head(5),
        }),
      ],
      tools(),
    );
    expect(replayed.kept).toHaveLength(3);
    expect(replayed.kept.at(-1)).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "Half an ans" }, INTERRUPT_NOTICE_BLOCK],
    });
    expect(replayed.sent).toEqual([head(3), head(5)]);
    expect(replayed.outputTokens).toBe(5);
  });

  it("keeps a first iteration's fragment that passed no fence without a head", () => {
    const replayed = replayInterruptedTurn(
      [fragment(1, { kind: "partial", emitted: { text: "Hel", toolUseIds: [] } })],
      tools(),
    );
    expect(replayed.kept).toEqual([
      { role: "assistant", content: [{ type: "text", text: "Hel" }, INTERRUPT_NOTICE_BLOCK] },
    ]);
    expect(replayed.sent).toEqual([]);
  });

  it("writes the closing row alone for an empty fragment", () => {
    const replayed = replayInterruptedTurn(
      [closedToolRound(1), fragment(2, { kind: "partial", emitted: { text: "", toolUseIds: [] } })],
      tools(),
    );
    expect(replayed.kept.at(-1)).toEqual(CLOSING);
    expect(replayed.kept).toHaveLength(3);
    expect(replayed.sent).toEqual([head(3)]);
  });

  it("throws for a last iteration that ended the loop", () => {
    const reply: TurnIterationWithResults = {
      iteration: {
        ...FIELDS,
        iteration: 1,
        status: "completed",
        outcome: drained([{ type: "text", text: "Done." }], 3),
      },
      toolResults: [],
    };
    expect(() => replayInterruptedTurn([reply], tools())).toThrow("iteration 1 ended the loop");
  });

  it.each<TurnIteration>([
    { ...FIELDS, iteration: 1, status: "open" },
    { ...FIELDS, iteration: 1, status: "awaiting_tools", outcome: drained([call("c0")], 3) },
    { ...FIELDS, iteration: 1, status: "failed", outcome: null },
  ])("throws for a last iteration $status after the close", (iteration) => {
    expect(() => replayInterruptedTurn([{ iteration, toolResults: [] }], tools())).toThrow(
      `is ${iteration.status} after the close`,
    );
  });
});
