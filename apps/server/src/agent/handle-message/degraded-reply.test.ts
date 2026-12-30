import { err, ok } from "neverthrow";
import pino from "pino";
import { isMatching, match, P } from "ts-pattern";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Database, Transactor } from "../../db/index.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import type { StreamEvent } from "../../llm/types.js";
import { logger } from "../../logger.js";
import { promptServerMismatches } from "../../metrics.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import {
  mockDeliveryRouter,
  mockStreamHandle,
  mockStreamingAdapter,
} from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { endedTurn, type ScriptStep } from "../../test/turn-ending.js";
import { makePipelineTurn, summaryResponse } from "../../test/turn-preparation.js";
import type { RoutingContext } from "../../transport/delivery-router.js";
import { createFencedStreams } from "../../transport/fenced-streams.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { DEFAULT_MAX_ITERATIONS } from "../loop.js";
import { DrizzleAgentStore } from "../store/index.js";
import { defineTool, ToolRegistry } from "../tools.js";
import { type DegradedReplyDeps, degradedReply } from "./degraded-reply.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();
const transport = new DrizzleTransportStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const MISMATCH = { type: "thinking_dropped", reason: "prefix_binding_mismatch" } as const;

const APOLOGY = "I couldn't finish that; try rephrasing.";

const TOOL_ROUND: ScriptStep = {
  frames: [
    { type: "text_delta", text: "Looking." },
    { type: "tool_start", id: "t1", name: "tool_a", input: { q: "x" } },
  ],
  stopReason: "tool_use",
  results: ["ok"],
};
const REFUSAL: ScriptStep = {
  frames: [{ type: "text_delta", text: "I won't" }],
  stopReason: "refusal",
  partial: "refusal",
};

/**
 * A handle that keeps its text as Telegram's buffer does: a delta appends, and
 * a take-back cuts as many characters off the end as it names. `pushed` is
 * what it was sent once the turn's own iterations streamed.
 */
function bufferHandle(fail: (event: StreamEvent) => boolean) {
  let buffer = "";
  let streamed = 0;
  const events: StreamEvent[] = [];
  const handle = mockStreamHandle({
    push: vi.fn(async (event: StreamEvent) => {
      if (fail(event)) return err("the edit was refused");
      events.push(event);
      match(event)
        .with({ type: "text_delta" }, ({ text }) => {
          buffer += text;
        })
        .with({ type: "retract" }, ({ text }) => {
          buffer = buffer.slice(0, Math.max(0, buffer.length - text.length));
        })
        .with({ type: P.union("tool_start", "tool_result", "thinking_delta", "status") }, () => {})
        .exhaustive();
      return ok(undefined);
    }),
  });
  return {
    handle,
    buffer: () => buffer,
    markStreamed: () => {
      streamed = events.length;
    },
    pushed: () => events.slice(streamed),
  };
}

/**
 * {@link endedTurn}, its iterations streamed and sealed under lease 1 on one
 * session's handle of real fenced streams, and the deps `degradedReply` runs on.
 */
async function setup(
  script: ReadonlyArray<ScriptStep>,
  opts: { tools?: ToolRegistry; fail?: (event: StreamEvent) => boolean } = {},
) {
  const ended = await endedTurn(
    db,
    tx,
    script,
    opts.tools === undefined ? {} : { tools: opts.tools },
  );
  ended.prep.chat.mockReset();
  ended.prep.chat.mockResolvedValue(summaryResponse(APOLOGY, "end_turn"));
  const telegram = bufferHandle(opts.fail ?? (() => false));
  const streams = createFencedStreams({
    adapters: new Map([
      [
        "ch-stream",
        {
          adapter: mockStreamingAdapter({ openStream: vi.fn().mockResolvedValue(telegram.handle) }),
        },
      ],
    ]),
    resolveSessions: vi.fn().mockResolvedValue([
      {
        id: "s1",
        channelId: "ch-stream",
        platformAddress: "addr-s1",
        conversationId: ended.prep.conversationId,
        status: "active",
        receive: "routed",
      },
    ]),
    callDeadlineMs: 60_000,
  });
  const ctx: RoutingContext = {
    conversationId: ended.prep.conversationId,
    streamKey: ended.turn.executionKey,
    isPrivate: true,
    routing: { kind: "broadcast" },
  };
  for (const [index, step] of script.entries()) {
    const stream = expectOk(
      await streams.prepareIteration(ctx, { iteration: index + 1, lease: 1 }),
    );
    for (const frame of step.frames) await stream.push(frame);
    await stream.seal();
  }
  telegram.markStreamed();
  const deliveryRouter = mockDeliveryRouter({ prepareAppend: vi.fn(streams.prepareAppend) });
  const deps: DegradedReplyDeps = {
    runInTx: tx,
    agentStore: store,
    transportStore: {
      listRejectedAttachmentOriginals: (trx, ids) =>
        transport.listRejectedAttachmentOriginals(trx, ids),
    },
    attachmentReader: ended.prep.deps.attachmentReader,
    deliveryRouter,
    resolveProvider: ended.prep.deps.resolveProvider,
  };
  return { ...ended, deps, deliveryRouter, streams, telegram };
}

/** The lines the use case's turn logger writes. */
function captureTurnLog(): string[] {
  const lines: string[] = [];
  const captured = pino<string>({ level: "trace" }, { write: (line: string) => lines.push(line) });
  vi.spyOn(logger, "child").mockReturnValueOnce(captured);
  return lines;
}

async function iteration(turnId: string, n: number) {
  return expectDefined(await tx((trx) => store.getTurnIteration(trx, turnId, n)), `iteration ${n}`);
}

/** The apology on the turn's degraded iteration `n`. */
async function apologyOf(turnId: string, n: number): Promise<string | null> {
  return match(await iteration(turnId, n))
    .with({ status: "degraded" }, ({ apology }) => apology)
    .with(
      { status: P.union("open", "awaiting_tools", "completed", "interrupted", "failed") },
      ({ status }) => {
        throw new Error(`iteration ${n} is ${status}`);
      },
    )
    .exhaustive();
}

/** A read-only search, which Class D counts toward a stuck loop. */
function searchTools(): ToolRegistry {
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

/** One side-effectful tool per iteration up to the cap, so no budget or Class D trips first. */
function capTools(): ToolRegistry {
  const tools = new ToolRegistry();
  for (let n = 1; n <= DEFAULT_MAX_ITERATIONS; n++) {
    tools.register({
      retry: "safe",
      requires: "any_turn",
      name: `tool_${n}`,
      description: `Tool ${n}.`,
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      handler: async () => ok(`done ${n}`),
    });
  }
  return tools;
}

const capRound = (n: number): ScriptStep => ({
  frames: [{ type: "tool_start", id: `c${n}`, name: `tool_${n}`, input: { q: `${n}` } }],
  stopReason: "tool_use",
  results: [`done ${n}`],
});

describe("degradedReply", () => {
  it("synthesizes over the turn's messages, writes the apology once, and takes back what it streamed", async () => {
    const { deps, prep, turnId, result, view, telegram } = await setup([TOOL_ROUND, REFUSAL]);

    await degradedReply(deps, { turnId, reason: "refusal", lease: 1 });

    expect(await apologyOf(turnId, 2)).toBe(APOLOGY);
    const request = expectDefined(prep.chat.mock.calls[0], "synthesis call")[0];
    expect(request.system).toBe(view.transcript.system);
    expect(request.tools).toEqual(view.transcript.tools);
    expect(request.toolChoice).toBe("none");
    expect(request.messages.slice(0, -1)).toEqual(result.messages);
    // The stream showed output the turn doesn't keep: it takes that back, and
    // final delivery sends the apology.
    expect(telegram.pushed()).toEqual([{ type: "retract", text: "I won't", toolUseIds: [] }]);
    expect(telegram.buffer()).toBe("Looking.");
  });

  it.each([
    { source: "scheduled", site: "fork" },
    { source: "pipeline", site: "stage" },
  ] as const)(
    "counts the mismatches of a $source turn's synthesis under $site",
    async ({ source, site }) => {
      const { deps, prep, turnId } = await setup([REFUSAL]);
      if (source === "pipeline") await makePipelineTurn(db, turnId);
      prep.chat.mockResolvedValue({
        ...summaryResponse(APOLOGY, "end_turn"),
        inputTransformations: [{ ...MISMATCH, path: "messages[0]" }],
      });
      const add = vi.spyOn(promptServerMismatches, "add");

      await degradedReply(deps, { turnId, reason: "refusal", lease: 1 });

      expect(add.mock.calls).toEqual([[1, { ...MISMATCH, site }]]);
    },
  );

  it("appends the apology alone when the degraded iteration streamed nothing", async () => {
    const { deps, turnId, telegram } = await setup([
      TOOL_ROUND,
      { frames: [], stopReason: "refusal", partial: "refusal" },
    ]);

    await degradedReply(deps, { turnId, reason: "refusal", lease: 1 });

    expect(telegram.pushed()).toEqual([{ type: "text_delta", text: APOLOGY }]);
  });

  it.each([
    {
      reason: "stuck_loop" as const,
      queries: ["a", "a", "a"],
    },
    {
      reason: "stuck_loop_cumulative" as const,
      queries: ["a", "b", "a", "b", "a", "b", "a", "b", "a"],
    },
  ])(
    "takes back a $reason iteration's text and banner, which the turn drops, after its result card",
    async ({ reason, queries }) => {
      const script = queries.map(
        (q, i): ScriptStep => ({
          frames: [
            { type: "text_delta", text: `Searching ${q}.` },
            { type: "tool_start", id: `s${i + 1}`, name: "search", input: { q } },
          ],
          stopReason: "tool_use",
          results: [`results for ${q}`],
          ...(i === queries.length - 1 && { close: reason }),
        }),
      );
      const { deps, turnId, result, streams, turn, prep, telegram } = await setup(script, {
        tools: searchTools(),
      });
      expect(result.degraded?.subtype).toBe(reason);
      // The stuck iteration's result card, appended after its text as `completeIteration` does.
      const cards = expectOk(
        await streams.prepareAppend({
          conversationId: prep.conversationId,
          streamKey: turn.executionKey,
          isPrivate: true,
          routing: { kind: "broadcast" },
        }),
      );
      await cards.push({ type: "tool_result", name: "search", output: "results for a" });
      const kept = queries
        .slice(0, -1)
        .map((q) => `Searching ${q}.`)
        .join("");

      await degradedReply(deps, { turnId, reason, lease: 1 });

      expect(telegram.pushed()).toEqual([
        { type: "tool_result", name: "search", output: "results for a" },
        { type: "retract", text: "Searching a.", toolUseIds: [`s${queries.length}`] },
      ]);
      expect(telegram.buffer()).toBe(kept);
    },
  );

  it.each([{ prose: true }, { prose: false }])(
    "takes back a stuck loop whose provider repeats the call id (prose $prose)",
    async ({ prose }) => {
      const script = [1, 2, 3].map(
        (n): ScriptStep => ({
          frames: [
            ...(prose ? [{ type: "text_delta" as const, text: `Searching ${n}.` }] : []),
            { type: "tool_start", id: "call_0", name: "search", input: { q: "a" } },
          ],
          stopReason: "tool_use",
          results: ["results for a"],
          ...(n === 3 && { close: "stuck_loop" as const }),
        }),
      );
      const { deps, turnId, result, telegram } = await setup(script, { tools: searchTools() });
      expect(result.degraded?.subtype).toBe("stuck_loop");

      await degradedReply(deps, { turnId, reason: "stuck_loop", lease: 1 });

      expect(telegram.pushed()).toEqual([
        { type: "retract", text: prose ? "Searching 3." : "", toolUseIds: ["call_0"] },
      ]);
    },
  );

  it("calls nothing on a retry after the apology is written, and takes back once per handle", async () => {
    const { deps, prep, turnId, telegram } = await setup([TOOL_ROUND, REFUSAL]);
    const args = { turnId, reason: "refusal" as const, lease: 1 };

    await degradedReply(deps, args);
    await degradedReply(deps, { ...args, lease: 2 });

    expect(prep.chat).toHaveBeenCalledOnce();
    expect(telegram.pushed().map(({ type }) => type)).toEqual(["retract"]);
    expect(telegram.buffer()).toBe("Looking.");
  });

  it("takes back once per handle under two overlapping attempts", async () => {
    const { deps, turnId, telegram } = await setup([TOOL_ROUND, REFUSAL]);
    await tx((trx) => store.setIterationApology(trx, { turnId, iteration: 2, apology: APOLOGY }));

    await Promise.all([
      degradedReply(deps, { turnId, reason: "refusal", lease: 1 }),
      degradedReply(deps, { turnId, reason: "refusal", lease: 2 }),
    ]);

    expect(telegram.pushed().map(({ type }) => type)).toEqual(["retract"]);
    expect(telegram.buffer()).toBe("Looking.");
  });

  it("sends a take-back that failed again on the retry", async () => {
    let refuse = true;
    const { deps, turnId, telegram } = await setup([TOOL_ROUND, REFUSAL], {
      fail: (event) => event.type === "retract" && refuse,
    });
    const args = { turnId, reason: "refusal" as const, lease: 1 };

    await degradedReply(deps, args);
    refuse = false;
    await degradedReply(deps, { ...args, lease: 2 });
    await degradedReply(deps, { ...args, lease: 3 });

    expect(telegram.pushed().map(({ type }) => type)).toEqual(["retract"]);
    expect(telegram.buffer()).toBe("Looking.");
  });

  it("inserts the cap's row under the attempt's lease and apologises on it, once", async () => {
    const script = Array.from({ length: DEFAULT_MAX_ITERATIONS }, (_, i) => capRound(i + 1));
    const { deps, prep, turnId, result, telegram } = await setup(script, { tools: capTools() });
    expect(result.degraded?.reason).toBe("iteration_cap");
    const args = { turnId, reason: "iteration_cap" as const, lease: 12 };

    await degradedReply(deps, args);
    await degradedReply(deps, { ...args, lease: 13 });

    expect(await iteration(turnId, DEFAULT_MAX_ITERATIONS + 1)).toMatchObject({
      degradeReason: "iteration_cap",
      lease: 12,
      apology: APOLOGY,
    });
    expect(prep.chat).toHaveBeenCalledOnce();
    const request = expectDefined(prep.chat.mock.calls[0], "synthesis call")[0];
    expect(request.messages.slice(0, -1)).toEqual(result.messages);
    expect(telegram.pushed()).toEqual([
      { type: "text_delta", text: APOLOGY },
      { type: "text_delta", text: APOLOGY },
    ]);
  });

  it("logs the cap's degrade from the attempt that inserts the row, not from a later one", async () => {
    const script = Array.from({ length: DEFAULT_MAX_ITERATIONS }, (_, i) => capRound(i + 1));
    const { deps, turnId } = await setup(script, { tools: capTools() });
    const args = { turnId, reason: "iteration_cap" as const, lease: 12 };

    const first = captureTurnLog();
    await degradedReply(deps, args);
    const second = captureTurnLog();
    await degradedReply(deps, { ...args, lease: 13 });

    const degrades = (lines: string[]) =>
      lines
        .map((line): unknown => JSON.parse(line))
        .filter((line) => isMatching({ event: "agent.degrade" }, line));
    expect(degrades(first)).toEqual([
      expect.objectContaining({
        reason: "iteration_cap",
        subtype: null,
        iteration: DEFAULT_MAX_ITERATIONS + 1,
      }),
    ]);
    expect(degrades(second)).toEqual([]);
  });

  it("does nothing for a turn no longer open", async () => {
    const { deps, prep, turnId, turn, deliveryRouter } = await setup([REFUSAL]);
    await tx(async (trx) =>
      store.failTurn(
        trx,
        expectDefined(await store.lockConversationForTurn(trx, prep.conversationId), "lock"),
        turn.executionKey,
        "internal",
      ),
    );

    await degradedReply(deps, { turnId, reason: "refusal", lease: 1 });

    expect(prep.chat).not.toHaveBeenCalled();
    expect(deliveryRouter.prepareAppend).not.toHaveBeenCalled();
  });

  it("writes and appends nothing when the turn fails during the synthesis", async () => {
    const { deps, prep, turnId, turn, deliveryRouter } = await setup([REFUSAL]);
    prep.chat.mockImplementationOnce(async () => {
      await tx(async (trx) =>
        store.failTurn(
          trx,
          expectDefined(await store.lockConversationForTurn(trx, prep.conversationId), "lock"),
          turn.executionKey,
          "internal",
        ),
      );
      return summaryResponse(APOLOGY, "end_turn");
    });

    await degradedReply(deps, { turnId, reason: "refusal", lease: 1 });

    expect(await apologyOf(turnId, 1)).toBeNull();
    expect(deliveryRouter.prepareAppend).not.toHaveBeenCalled();
  });

  it("stores the apology for a closed stream, appending nothing", async () => {
    const { deps, turnId, deliveryRouter } = await setup([REFUSAL]);
    vi.mocked(deliveryRouter.prepareAppend).mockResolvedValue(err({ kind: "stream_closed" }));

    await degradedReply(deps, { turnId, reason: "refusal", lease: 1 });

    expect(await apologyOf(turnId, 1)).toBe(APOLOGY);
  });

  it("writes a failed synthesis call to the turn's log line as its kind and status, nothing the provider said, and falls back", async () => {
    const { deps, prep, turnId } = await setup([TOOL_ROUND, REFUSAL]);
    const said = "upstream echoed the conversation: question 2";
    prep.chat.mockReset();
    prep.chat.mockRejectedValue(Object.assign(new Error(said), { status: 400 }));
    const lines = captureTurnLog();

    await degradedReply(deps, { turnId, reason: "refusal", lease: 1 });

    const failed = expectDefined(
      lines.find((line) => line.includes("degraded synthesis failed")),
      "the synthesis failure line",
    );
    expect(failed).toContain("provider call failed: bad_request (HTTP 400)");
    expect(lines.join("")).not.toContain(said);
    expect(await apologyOf(turnId, 2)).not.toBeNull();
  });

  it("rethrows a provider resolution failure with its type, writing nothing", async () => {
    const { deps, turnId, deliveryRouter } = await setup([TOOL_ROUND, REFUSAL]);
    const refused = new ProviderConfigError("no credentials for the route");

    await expect(
      degradedReply(
        { ...deps, resolveProvider: vi.fn().mockRejectedValue(refused) },
        { turnId, reason: "refusal", lease: 1 },
      ),
    ).rejects.toBe(refused);
    expect(await apologyOf(turnId, 2)).toBeNull();
    expect(deliveryRouter.prepareAppend).not.toHaveBeenCalled();
  });

  it("warns with the session ids of a take-back that missed", async () => {
    const { deps, turnId } = await setup([TOOL_ROUND, REFUSAL], {
      fail: (event) => event.type === "retract",
    });
    const lines = captureTurnLog();

    await degradedReply(deps, { turnId, reason: "refusal", lease: 1 });

    expect(lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        level: 40,
        action: "take_back",
        failedSessionIds: ["s1"],
        msg: "the degraded reply's stream missed a session; final delivery reaches it",
      }),
    );
  });

  it("refuses a reason the turn's last iteration doesn't hold", async () => {
    const { deps, turnId } = await setup([REFUSAL]);

    await expect(degradedReply(deps, { turnId, reason: "stuck_loop", lease: 1 })).rejects.toThrow(
      /not degraded for stuck_loop/,
    );
    await expect(
      degradedReply(deps, { turnId, reason: "iteration_cap", lease: 1 }),
    ).rejects.toThrow(/not degraded for iteration_cap/);
  });
});
