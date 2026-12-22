import { ok } from "neverthrow";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
import { assertKind, expectDefined, expectFinished } from "../../test/assertions.js";
import {
  doneFrame,
  mockFilesService,
  scriptedStream,
  TEST_PREFIX_VIOLATION,
  testTranscript,
} from "../../test/factories.js";
import type { AgentLoopResult } from "../loop.js";
import { runStreamingAgentLoop } from "../loop.js";
import type { Service } from "../service.js";
import { TurnIterationOutcomeSchema, TurnToolOutcomeSchema } from "../store/schema.js";
import type {
  TurnIteration,
  TurnIterationWithResults,
  TurnToolResult,
} from "../store/turn-iterations.js";
import { defineTool, reject, ToolRegistry } from "../tools.js";
import type {
  closeIteration,
  decideIteration,
  IterationDecision,
  LoopClose,
  LoopControl,
} from "./control.js";
import { replayLoopControl } from "./control.js";

interface SeenDecision {
  control: LoopControl;
  drained: Parameters<typeof decideIteration>[1];
  history: Message[];
  out: IterationDecision;
}

interface SeenClose {
  results: ContentBlock[];
  kind: LoopClose["kind"];
  subtype: Extract<LoopClose, { kind: "degrade" }>["subtype"] | null;
}

/**
 * What the live loop held at each decision and close: the arguments it passed
 * and what came back, cloned when they were made.
 */
const seen = vi.hoisted(() => {
  const decisions: SeenDecision[] = [];
  const closes: SeenClose[] = [];
  return { decisions, closes };
});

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
      const out = actual.closeIteration(...args);
      seen.closes.push(
        structuredClone({
          results: [...args[2]],
          kind: out.kind,
          subtype: out.kind === "degrade" ? out.subtype : null,
        }),
      );
      return out;
    },
  };
});

beforeEach(() => {
  seen.decisions.length = 0;
  seen.closes.length = 0;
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

function calls(...frames: ContentFrame[]): ScriptTurn {
  return { kind: "stream", events: frames, stopReason: "tool_use" };
}

function registry(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register(
    defineTool({
      retry: "safe",
      requires: "any_turn",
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
      retry: "safe",
      requires: "any_turn",
      name: "write",
      description: "writes a note",
      schema: z.object({ text: z.string() }),
      handler: async ({ text }) => (text === "bad" ? reject("refused: bad text") : ok("written")),
    }),
  );
  tools.register(
    defineTool({
      retry: "safe",
      requires: "any_turn",
      name: "explode",
      description: "a handler that throws",
      schema: z.object({}),
      handler: async () => {
        throw new Error("boom");
      },
    }),
  );
  return tools;
}

/** Tools whose `is_error` results come from a throw, stored `error` rather than `rejected`. */
const THROWING = new Set(["explode"]);

const IDS = { turnId: "turn-1", lease: 1, createdAt: new Date(0) };

/**
 * The rows the turn's use cases write for one live iteration, through the
 * store's schemas: the drained outcome with the classifier's verdict and the
 * repair's messages, its status from Class D's verdict, and a row per
 * position, synthetic where the decision intercepted it, listed in reverse
 * position order.
 */
function rowsFor(
  iteration: number,
  decision: SeenDecision,
  close: SeenClose | null,
): TurnIterationWithResults {
  const { drained, out } = decision;
  const outcome = TurnIterationOutcomeSchema.parse({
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
  });
  assertKind(outcome, "drained");
  const stuck = close?.subtype ?? null;
  const row: TurnIteration =
    stuck === null
      ? { ...IDS, iteration, status: "completed", outcome }
      : { ...IDS, iteration, status: "degraded", degradeReason: stuck, outcome, apology: null };
  const intercepted = out.verdict.kind === "tools" ? out.verdict.intercepted : [];
  const toolUses = drained.content.filter((b) => b.type === "tool_use");
  const toolResults = toolUses.map((block, position): TurnToolResult => {
    const base = { ...IDS, iteration, position, toolUseId: block.id, toolName: block.name };
    const hit = intercepted.find((c) => c.position === position);
    if (hit !== undefined) {
      const synthetic = TurnToolOutcomeSchema.parse({ kind: "synthetic", content: hit.content });
      assertKind(synthetic, "synthetic");
      return { ...base, status: "synthetic", outcome: synthetic, syntheticReason: hit.reason };
    }
    const result = expectDefined(close?.results[position], `result ${position}`);
    if (result.type !== "tool_result") throw new Error("a tool round holds tool results");
    const message = result.content.replace(/^Error: /, "");
    const settled = TurnToolOutcomeSchema.parse(
      result.isError !== true
        ? { kind: "ok", content: result.content }
        : { kind: THROWING.has(block.name) ? "error" : "rejected", message },
    );
    if (settled.kind === "synthetic") throw new Error("a handler's result is settled");
    return { ...base, status: "settled", outcome: settled };
  });
  return { iteration: row, toolResults: toolResults.reverse() };
}

/**
 * Runs the script through the live loop and builds the rows it would leave:
 * the loop's result, what it held at each decision, and the rows.
 */
async function runScript(
  script: ReadonlyArray<ScriptTurn>,
  tools: ToolRegistry,
): Promise<{
  result: AgentLoopResult;
  decisions: SeenDecision[];
  rows: TurnIterationWithResults[];
}> {
  const result = expectFinished(
    await runStreamingAgentLoop({
      provider: scriptedProvider(script),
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
  const decisions = [...seen.decisions];
  const toolRounds = decisions.flatMap((d, i) => (d.out.verdict.kind === "tools" ? [i] : []));
  expect(toolRounds).toHaveLength(seen.closes.length);
  const rows = decisions.map((decision, i) => {
    const round = toolRounds.indexOf(i);
    return rowsFor(i + 1, decision, round === -1 ? null : expectDefined(seen.closes[round]));
  });
  return { result, decisions, rows };
}

/** Replay over the rows equals what the live loop held at every iteration, and at its end. */
function expectReplayMatchesLive({
  result,
  decisions,
  rows,
}: Awaited<ReturnType<typeof runScript>>): void {
  const tools = registry();
  decisions.forEach((decision, i) => {
    expect(replayLoopControl(rows.slice(0, i), tools)).toEqual({
      control: decision.control,
      messages: decision.history,
    });
  });
  const end = replayLoopControl(rows, tools);
  expect(end.messages).toEqual(result.newMessages);
  expect(end.control.streamed).toEqual(result.streamed);
  expect(end.control.sent).toEqual(result.requests.sent);
  expect(end.control.diverged).toBe(result.requests.diverged);
}

function interceptedReasons(decisions: ReadonlyArray<SeenDecision>): string[] {
  return decisions.flatMap((d) =>
    d.out.verdict.kind === "tools" ? d.out.verdict.intercepted.map((c) => c.reason) : [],
  );
}

describe("replayLoopControl", () => {
  it("rebuilds the live loop's state through repairs, a volume nudge and a near stuck loop", async () => {
    const run = await runScript(
      [
        // 1: a side-effect-free call, the first of its fingerprint.
        calls(toolStart("c1", "search", { q: "a" })),
        // 2: an empty reply, answered with the continuation prompt.
        { kind: "stream", events: [], stopReason: "end_turn" },
        // 3: the same call again: two consecutive, one short of the trip.
        calls(toolStart("c3", "search", { q: "a" })),
        // 4: a third batch of `search`, past its budget of 2, nudged; `write` rejects.
        calls(toolStart("c4a", "search", { q: "b" }), toolStart("c4b", "write", { text: "bad" })),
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
          events: [
            { type: "text_delta", text: "Writing" },
            toolStart("c6", "write", { text: "lo" }),
          ],
          stopReason: "max_tokens",
        },
        // 7: the reply.
        { kind: "stream", events: [{ type: "text_delta", text: "Done." }], stopReason: "end_turn" },
      ],
      registry(),
    );

    // The script reaches what it is for.
    expect(run.decisions.map((d) => d.out.verdict.kind)).toEqual([
      "tools",
      "continue",
      "tools",
      "tools",
      "tools",
      "tools",
      "final",
    ]);
    expect(interceptedReasons(run.decisions)).toEqual(["volume_nudge", "cut_off"]);
    expect(run.decisions[4]?.drained.repaired).toBe("stream_truncation");
    expect(run.decisions[3]?.control.classD.consecutive?.count).toBe(2);

    expectReplayMatchesLive(run);
  });

  it("rebuilds it through a throw, an unknown tool, reused call ids and a stuck-loop ending", async () => {
    const run = await runScript(
      [
        // 1: an unknown tool beside a read-only call: no progress.
        calls(toolStart("c1", "search", { q: "a" }), toolStart("g1", "ghost", {})),
        // 2: a handler that throws, under a reused id.
        calls(toolStart("c1", "explode", {})),
        // 3: progress, under the reused id again.
        calls(toolStart("c1", "write", { text: "note" }), toolStart("c3", "search", { q: "z" })),
        // 4-6: the same throwing call three times: Class D trips.
        calls(toolStart("e1", "explode", {})),
        calls(toolStart("e1", "explode", {})),
        calls(toolStart("e1", "explode", {})),
      ],
      registry(),
    );

    expect(interceptedReasons(run.decisions)).toEqual(["unknown_tool"]);
    expect(run.result.degraded).toEqual({ reason: "stuck_loop", subtype: "stuck_loop" });
    const stored = run.rows.map(({ iteration, toolResults }) => ({
      status: iteration.status,
      outcomes: toolResults.map((r) => (r.status === "started" ? r.status : r.outcome.kind)),
    }));
    expect(stored).toEqual([
      { status: "completed", outcomes: ["synthetic", "ok"] },
      { status: "completed", outcomes: ["error"] },
      { status: "completed", outcomes: ["ok", "ok"] },
      { status: "completed", outcomes: ["error"] },
      { status: "completed", outcomes: ["error"] },
      { status: "degraded", outcomes: ["error"] },
    ]);

    expectReplayMatchesLive(run);
  });
});
