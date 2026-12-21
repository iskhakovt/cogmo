import { ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { anthropicAttachmentLimits } from "../../llm/attachment-limits.js";
import { ProviderProtocolError } from "../../llm/errors.js";
import type { LlmProvider } from "../../llm/provider.js";
import type {
  ChatStreamFrame,
  ContentBlock,
  ContentFrame,
  LlmResponse,
  Message,
  StopReason,
} from "../../llm/types.js";
import { logger } from "../../logger.js";
import { expectDefined, expectFinished } from "../../test/assertions.js";
import {
  doneFrame,
  mockFilesService,
  scriptedStream,
  TEST_PREFIX_VIOLATION,
  testTranscript,
} from "../../test/factories.js";
import { runStreamingAgentLoop } from "../loop.js";
import type { Service } from "../service.js";
import type { TurnIteration, TurnToolResult } from "../store/turn-iterations.js";
import { defineTool, reject, ToolRegistry } from "../tools.js";
import {
  type closeIteration,
  type decideIteration,
  type IterationDecision,
  type LoopControl,
  type ReplayedIteration,
  replayLoopControl,
} from "./control.js";

/**
 * What the live loop held at each decision and close: the arguments it passed
 * and what came back, cloned when they were made.
 */
const seen = vi.hoisted(() => ({
  decisions: [] as Array<{
    control: LoopControl;
    drained: Parameters<typeof decideIteration>[1];
    history: Message[];
    out: IterationDecision;
  }>,
  closes: [] as Array<{ results: ContentBlock[] }>,
}));

vi.mock("./control.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./control.js")>();
  return {
    ...actual,
    decideIteration: (...args: Parameters<typeof decideIteration>) => {
      const out = actual.decideIteration(...args);
      const [control, drained, history] = args;
      seen.decisions.push(structuredClone({ control, drained, history: [...history], out }));
      return out;
    },
    closeIteration: (...args: Parameters<typeof closeIteration>) => {
      seen.closes.push(structuredClone({ results: [...args[2]] }));
      return actual.closeIteration(...args);
    },
  };
});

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

type ScriptTurn =
  | { kind: "stream"; events: ContentFrame[]; stopReason: StopReason }
  | { kind: "stream_error"; replay: LlmResponse };

const USAGE = { inputTokens: 10, outputTokens: 5 };

/** A provider over the script: each turn streams, or fails its stream and answers the replay. */
function scriptedProvider(turns: ReadonlyArray<ScriptTurn>): LlmProvider {
  let cursor = 0;
  let replay: LlmResponse | null = null;
  return {
    name: "script",
    chatStream: (): AsyncGenerator<ChatStreamFrame> => {
      const turn = expectDefined(turns[cursor++], "script turn");
      if (turn.kind === "stream") {
        return scriptedStream(turn.events, doneFrame(turn.stopReason, USAGE));
      }
      replay = turn.replay;
      // biome-ignore lint/correctness/useYield: a stream that fails before its first frame
      return (async function* (): AsyncGenerator<ChatStreamFrame> {
        throw new ProviderProtocolError("tool-call arguments did not parse", new SyntaxError("x"));
      })();
    },
    chat: async () => expectDefined(replay, "stream replay"),
    countTokens: vi.fn(),
    attachmentLimits: anthropicAttachmentLimits,
  };
}

function toolStart(id: string, name: string, input: unknown): ContentFrame {
  return { type: "tool_start", id, name, input };
}

const IDS = { turnId: "turn-1", lease: 1, createdAt: new Date(0) };

/**
 * The rows the turn's use cases write for one live iteration: the drained
 * outcome with the classifier's verdict and the repair's messages, and a row
 * per position, synthetic where the decision intercepted it.
 */
function rowsFor(
  iteration: number,
  decision: (typeof seen.decisions)[number],
  results: ReadonlyArray<ContentBlock>,
): { row: TurnIteration; toolResults: Array<Exclude<TurnToolResult, { status: "started" }>> } {
  const { drained, out } = decision;
  const row: TurnIteration = {
    ...IDS,
    iteration,
    status: "completed",
    outcome: {
      kind: "drained",
      content: [...drained.content],
      stopReason: drained.stopReason,
      model: "mock-model",
      usage: USAGE,
      repaired: drained.repaired,
      emitted: { text: drained.emitted.text, toolUseIds: [...drained.emitted.toolUseIds] },
      head: { length: drained.head.length, digest: expectDefined(drained.head.digest, "digest") },
      ...(drained.transformations.length > 0 && { transformations: [...drained.transformations] }),
      verdict: out.postStream,
      syntheticMessages: out.verdict.kind === "continue" ? [out.verdict.continuation] : [],
    },
  };
  const intercepted = out.verdict.kind === "tools" ? out.verdict.intercepted : [];
  const toolUses = drained.content.filter((b) => b.type === "tool_use");
  const toolResults = toolUses.map(
    (block, position): Exclude<TurnToolResult, { status: "started" }> => {
      const base = { ...IDS, iteration, position, toolUseId: block.id, toolName: block.name };
      const hit = intercepted.find((c) => c.position === position);
      if (hit !== undefined) {
        return {
          ...base,
          status: "synthetic",
          outcome: { kind: "synthetic", content: hit.content },
          syntheticReason: hit.reason,
        };
      }
      const result = expectDefined(results[position], `result ${position}`);
      if (result.type !== "tool_result") throw new Error("a tool round holds tool results");
      return {
        ...base,
        status: "settled",
        outcome:
          result.isError === true
            ? { kind: "rejected", message: result.content.replace(/^Error: /, "") }
            : { kind: "ok", content: result.content },
      };
    },
  );
  return { row, toolResults };
}

/** The use cases' read of the rows: a completed iteration's outcome and its results. */
function replayed(
  rows: ReadonlyArray<ReturnType<typeof rowsFor>>,
): ReadonlyArray<ReplayedIteration> {
  return rows.map(({ row, toolResults }) => {
    if (row.status !== "completed") throw new Error("the script completes every iteration");
    return { outcome: row.outcome, toolResults };
  });
}

describe("replayLoopControl", () => {
  it("rebuilds from the rows the control state and messages the live loop held at every iteration", async () => {
    const tools = new ToolRegistry();
    tools.register(
      defineTool({
        name: "search",
        description: "a read-only search",
        schema: z.object({ q: z.string() }),
        parallelSafe: true,
        sideEffectful: false,
        invocationBudget: 2,
        handler: async ({ q }) => ok(`results for ${q}`),
      }),
    );
    tools.register(
      defineTool({
        name: "write",
        description: "writes a note",
        schema: z.object({ text: z.string() }),
        handler: async ({ text }) => (text === "bad" ? reject("refused: bad text") : ok("written")),
      }),
    );
    const provider = scriptedProvider([
      // 1: a side-effect-free call, the first of its fingerprint.
      { kind: "stream", events: [toolStart("c1", "search", { q: "a" })], stopReason: "tool_use" },
      // 2: an empty reply, answered with the continuation prompt.
      { kind: "stream", events: [], stopReason: "end_turn" },
      // 3: the same call again: two consecutive, one short of the trip.
      { kind: "stream", events: [toolStart("c3", "search", { q: "a" })], stopReason: "tool_use" },
      // 4: a third batch of `search`, past its budget of 2, nudged; `write` rejects.
      {
        kind: "stream",
        events: [
          toolStart("c4a", "search", { q: "b" }),
          toolStart("c4b", "write", { text: "bad" }),
        ],
        stopReason: "tool_use",
      },
      // 5: the stream fails and the replay recovers a call with a side effect.
      {
        kind: "stream_error",
        replay: {
          content: [{ type: "tool_use", id: "c5", name: "write", input: { text: "note" } }],
          stopReason: "tool_use",
          model: "mock-model",
          usage: USAGE,
        },
      },
      // 6: the output cap cuts the call off, answered as cut off.
      {
        kind: "stream",
        events: [{ type: "text_delta", text: "Writing" }, toolStart("c6", "write", { text: "lo" })],
        stopReason: "max_tokens",
      },
      // 7: the reply.
      { kind: "stream", events: [{ type: "text_delta", text: "Done." }], stopReason: "end_turn" },
    ]);

    const result = expectFinished(
      await runStreamingAgentLoop({
        provider,
        model: "test",
        transcript: testTranscript({
          system: "sys",
          tools,
          messages: [{ role: "user", content: "go" }],
          log: logger,
        }),
        tools,
        service: stubService(),
        turnId: null,
        turnLogger: logger,
        onEvent: async () => {},
        site: "iteration",
        prefixViolation: TEST_PREFIX_VIOLATION,
      }),
    );

    const { decisions, closes } = seen;
    expect(decisions.map((d) => d.out.verdict.kind)).toEqual([
      "tools",
      "continue",
      "tools",
      "tools",
      "tools",
      "tools",
      "final",
    ]);
    // The script reaches what it is for.
    const intercepted = decisions.flatMap((d) =>
      d.out.verdict.kind === "tools" ? d.out.verdict.intercepted.map((c) => c.reason) : [],
    );
    expect(intercepted).toEqual(["volume_nudge", "cut_off"]);
    expect(decisions[4]?.drained.repaired).toBe("stream_truncation");
    expect(decisions[3]?.control.classD.consecutive?.count).toBe(2);

    const toolRounds = decisions.flatMap((d, i) => (d.out.verdict.kind === "tools" ? [i] : []));
    expect(toolRounds).toHaveLength(closes.length);
    const rows = decisions.map((decision, i) => {
      const round = toolRounds.indexOf(i);
      const results = round === -1 ? [] : expectDefined(closes[round], "close").results;
      return rowsFor(i + 1, decision, results);
    });

    decisions.forEach((decision, i) => {
      expect(replayLoopControl(replayed(rows.slice(0, i)), tools)).toEqual({
        control: decision.control,
        messages: decision.history,
      });
    });
    const final = replayLoopControl(replayed(rows), tools).control;
    expect(final.streamed).toEqual(result.streamed);
    expect(final.sent).toEqual(result.requests.sent);
    expect(final.diverged).toBe(result.requests.diverged);
  });
});
