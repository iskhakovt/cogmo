import { ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ContentFrame } from "../../llm/types.js";
import { logger } from "../../logger.js";
import { testTranscript } from "../../test/factories.js";
import type { TurnLoopResult } from "../../test/run-turn-loop.js";
import { runLive, type ScriptStep, scriptRows } from "../../test/turn-ending.js";
import type { TurnIterationWithResults } from "../store/turn-iterations.js";
import { defineTool, ToolRegistry } from "../tools.js";
import { replayTurnEnding, replyText, streamShowsKept } from "./replay-turn-ending.js";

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
      handler: async ({ q }) => ok(`results for ${q}`),
    }),
  );
  return tools;
}

const VIEW = [{ role: "user" as const, content: "go" }];

function transcript(tools: ToolRegistry) {
  return testTranscript({ system: "sys", tools, messages: VIEW, log: logger });
}

const say = (text: string): ContentFrame => ({ type: "text_delta", text });
const search = (id: string, q: string): ContentFrame => ({
  type: "tool_start",
  id,
  name: "search",
  input: { q },
});

const reply = (text: string): ScriptStep => ({ frames: [say(text)], stopReason: "end_turn" });
const searchStep = (id: string, q: string, close?: ScriptStep["close"]): ScriptStep => ({
  frames: [say(`Searching ${q}.`), search(id, q)],
  stopReason: "tool_use",
  results: [`results for ${q}`],
  ...(close !== undefined && { close }),
});

async function live(script: ReadonlyArray<ScriptStep>, maxIterations?: number) {
  const tools = registry();
  const result = await runLive({
    transcript: transcript(tools),
    tools,
    script,
    ...(maxIterations !== undefined && { maxIterations }),
  });
  return { tools, result, rows: scriptRows("turn-1", script, result) };
}

/** What the turn's ending reads off the rows is what the live loop's result holds. */
function expectEndingMatchesLive(
  rows: ReadonlyArray<TurnIterationWithResults>,
  tools: ToolRegistry,
  result: TurnLoopResult,
) {
  const replayed = replayTurnEnding(rows, tools);
  expect(replayed.kept).toEqual(result.newMessages);
  expect(replayed.appended).toEqual(result.messages.slice(VIEW.length));
  expect(replayed.control.streamed).toEqual(result.streamed);
  expect(replayed.control.sent).toEqual(result.requests.sent);
  expect(replayed.control.diverged).toBe(result.requests.diverged);
  expect(replayed.usage).toEqual(result.usage);
  expect(replayed.model).toBe(result.model);
  expect(replayed.iterations).toBe(result.iterations);
  return replayed;
}

describe("replayTurnEnding", () => {
  it("rebuilds a reply after a tool round as the live loop's result", async () => {
    const { tools, result, rows } = await live([searchStep("c1", "a"), reply("Done.")]);

    const replayed = expectEndingMatchesLive(rows, tools, result);

    expect(replayed.ending).toEqual({ kind: "final" });
    expect(replyText(replayed, null)).toBe(result.text);
  });

  it("keeps a reply cut at the output cap with its notice", async () => {
    const { tools, result, rows } = await live([
      { frames: [say("A long answ")], stopReason: "max_tokens", verdict: { kind: "truncated" } },
    ]);

    const replayed = expectEndingMatchesLive(rows, tools, result);

    expect(replayed.ending).toEqual({ kind: "truncated" });
    expect(replyText(replayed, null)).toBe(result.text);
  });

  it("drops a stuck loop's pair, as the live loop does", async () => {
    const script = [
      searchStep("c1", "a"),
      searchStep("c2", "a"),
      searchStep("c3", "a", "stuck_loop"),
    ];
    const { tools, result, rows } = await live(script);
    expect(result.degraded?.subtype).toBe("stuck_loop");

    const replayed = expectEndingMatchesLive(rows, tools, result);

    expect(replayed.ending).toEqual({
      kind: "degraded",
      iteration: 3,
      reason: "stuck_loop",
      apology: null,
    });
    expect(replyText(replayed, "Sorry.")).toBe("Sorry.");
  });

  it.each([{ prose: true }, { prose: false }])(
    "reads a stuck loop's dropped call as not shown when the provider repeats its id (prose $prose)",
    async ({ prose }) => {
      const step = (n: number, close?: ScriptStep["close"]): ScriptStep => ({
        frames: [...(prose ? [say(`Searching ${n}.`)] : []), search("call_0", "a")],
        stopReason: "tool_use",
        results: ["results for a"],
        ...(close !== undefined && { close }),
      });
      const { tools, result, rows } = await live([step(1), step(2), step(3, "stuck_loop")]);
      expect(result.degraded?.subtype).toBe("stuck_loop");

      expect(streamShowsKept(expectEndingMatchesLive(rows, tools, result))).toBe(false);
    },
  );

  it("reads a turn whose provider repeats a call id across kept iterations as shown", async () => {
    const step: ScriptStep = {
      frames: [search("call_0", "a")],
      stopReason: "tool_use",
      results: ["results for a"],
    };
    const { tools, result, rows } = await live([
      step,
      { ...step, frames: [search("call_0", "b")], results: ["results for b"] },
      reply("Done."),
    ]);

    expect(streamShowsKept(expectEndingMatchesLive(rows, tools, result))).toBe(true);
  });

  it("adds a post-stream degrade's streamed output and request, which no response holds", async () => {
    const { tools, result, rows } = await live([
      searchStep("c1", "a"),
      { frames: [say("I won't")], stopReason: "refusal", partial: "refusal" },
    ]);
    expect(result.degraded?.subtype).toBe("refusal");

    const replayed = replayTurnEnding(rows, tools);

    expect(replayed.kept).toEqual(result.newMessages);
    expect(replayed.control.streamed).toEqual(result.streamed);
    expect(replayed.control.sent).toEqual(result.requests.sent);
    expect(replayed.ending).toMatchObject({ kind: "degraded", iteration: 2, reason: "refusal" });
    // The degrading response's usage is not stored: the residual.
    expect(replayed.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  it("ends at the cap's row, counting no model call for it", async () => {
    const script = [searchStep("c1", "a"), searchStep("c2", "b")];
    const { tools, result, rows } = await live(script, 2);
    expect(result.degraded?.reason).toBe("iteration_cap");
    const cap: TurnIterationWithResults = {
      iteration: {
        turnId: "turn-1",
        iteration: 3,
        lease: 1,
        createdAt: new Date(0),
        status: "degraded",
        degradeReason: "iteration_cap",
        outcome: { kind: "partial", emitted: { text: "", toolUseIds: [] } },
        apology: "Out of steps.",
      },
      toolResults: [],
    };

    const replayed = expectEndingMatchesLive([...rows, cap], tools, result);

    expect(replayed.ending).toEqual({
      kind: "degraded",
      iteration: 3,
      reason: "iteration_cap",
      apology: "Out of steps.",
    });
  });

  it("refuses a loop that has not ended", async () => {
    const { tools, rows } = await live([searchStep("c1", "a"), reply("Done.")]);

    expect(() => replayTurnEnding(rows.slice(0, 1), tools)).toThrow(/has not ended/);
    expect(() => replayTurnEnding([], tools)).toThrow(/no iteration/);
  });
});
