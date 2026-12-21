import { err, ok } from "neverthrow";
import pino from "pino";
import { match, P } from "ts-pattern";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import type { StreamEvent } from "../../llm/types.js";
import { logger } from "../../logger.js";
import { expectDefined } from "../../test/assertions.js";
import { mockDeliveryRouter } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { endedTurn, type ScriptStep } from "../../test/turn-ending.js";
import { summaryResponse } from "../../test/turn-preparation.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { DEFAULT_MAX_ITERATIONS } from "../loop.js";
import { computeRetraction } from "../retraction.js";
import { DrizzleAgentStore } from "../store/index.js";
import { ToolRegistry } from "../tools.js";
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

async function setup(script: ReadonlyArray<ScriptStep>, opts: { tools?: ToolRegistry } = {}) {
  const ended = await endedTurn(db, tx, script, opts);
  ended.prep.chat.mockReset();
  ended.prep.chat.mockResolvedValue(summaryResponse(APOLOGY, "end_turn"));
  const pushed: StreamEvent[] = [];
  const deliveryRouter = mockDeliveryRouter({
    prepareAppend: vi.fn().mockResolvedValue(
      ok({
        push: vi.fn(async (event: StreamEvent) => {
          pushed.push(event);
          return ok(undefined);
        }),
      }),
    ),
  });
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
  return { ...ended, deps, deliveryRouter, pushed };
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
    .with({ status: P.union("open", "awaiting_tools", "completed", "failed") }, ({ status }) => {
      throw new Error(`iteration ${n} is ${status}`);
    })
    .exhaustive();
}

/** One side-effectful tool per iteration up to the cap, so no budget or Class D trips first. */
function capTools(): ToolRegistry {
  const tools = new ToolRegistry();
  for (let n = 1; n <= DEFAULT_MAX_ITERATIONS; n++) {
    tools.register({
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
  it("synthesizes over the turn's messages as the Inngest turn does, writes the apology once, and takes back what it streamed", async () => {
    const { deps, prep, turnId, result, view, pushed } = await setup([TOOL_ROUND, REFUSAL]);

    await degradedReply(deps, { turnId, reason: "refusal", lease: 1 });

    expect(await apologyOf(turnId, 2)).toBe(APOLOGY);
    const request = expectDefined(prep.chat.mock.calls[0], "synthesis call")[0];
    expect(request.system).toBe(view.transcript.system);
    expect(request.tools).toEqual(view.transcript.tools);
    expect(request.toolChoice).toBe("none");
    expect(request.messages.slice(0, -1)).toEqual(result.messages);
    const retraction = expectDefined(
      computeRetraction(result.streamed, result.newMessages, logger),
      "retraction",
    );
    // The stream showed output the turn doesn't keep: it takes that back, and
    // final delivery sends the apology.
    expect(pushed).toEqual([{ type: "retract", ...retraction }]);
  });

  it("appends the apology alone when the degraded iteration streamed nothing", async () => {
    const { deps, turnId, pushed } = await setup([
      TOOL_ROUND,
      { frames: [], stopReason: "refusal", partial: "refusal" },
    ]);

    await degradedReply(deps, { turnId, reason: "refusal", lease: 1 });

    expect(pushed).toEqual([{ type: "text_delta", text: APOLOGY }]);
  });

  it("calls nothing on a retry after the apology is written, and repeats its appends", async () => {
    const { deps, prep, turnId, pushed } = await setup([TOOL_ROUND, REFUSAL]);
    const args = { turnId, reason: "refusal" as const, lease: 1 };

    await degradedReply(deps, args);
    await degradedReply(deps, { ...args, lease: 2 });

    expect(prep.chat).toHaveBeenCalledOnce();
    expect(pushed.map(({ type }) => type)).toEqual(["retract", "retract"]);
  });

  it("inserts the cap's row under the attempt's lease and apologises on it, once", async () => {
    const script = Array.from({ length: DEFAULT_MAX_ITERATIONS }, (_, i) => capRound(i + 1));
    const { deps, prep, turnId, result, pushed } = await setup(script, { tools: capTools() });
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
    expect(pushed).toEqual([
      { type: "text_delta", text: APOLOGY },
      { type: "text_delta", text: APOLOGY },
    ]);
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

  it("warns with the session ids of a push that missed", async () => {
    const { deps, turnId, deliveryRouter } = await setup([TOOL_ROUND, REFUSAL]);
    const pushed: StreamEvent[] = [];
    vi.mocked(deliveryRouter.prepareAppend).mockResolvedValue(
      ok({
        push: vi.fn(async (event: StreamEvent) => {
          pushed.push(event);
          return event.type === "retract"
            ? err({ failures: [{ sessionId: "s1", reason: "edit refused" }] })
            : ok(undefined);
        }),
      }),
    );
    const lines = captureTurnLog();

    await degradedReply(deps, { turnId, reason: "refusal", lease: 1 });

    expect(lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        level: 40,
        event: "retract",
        failedSessionIds: ["s1"],
        msg: "the degraded reply's append missed a session; final delivery reaches it",
      }),
    );
    expect(pushed.map(({ type }) => type)).toEqual(["retract"]);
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
