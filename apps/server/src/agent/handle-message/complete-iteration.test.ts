import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Database, Transactor } from "../../db/index.js";
import type { StreamEvent } from "../../llm/types.js";
import { expectDefined } from "../../test/assertions.js";
import { mockDeliveryRouter } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { offerEveryTool, preparedTurn, turnPreparation } from "../../test/turn-preparation.js";
import { UNKNOWN_TOOL_RESULT } from "../loop/control.js";
import { DrizzleAgentStore } from "../store/index.js";
import type { TurnIterationOutcomeValue } from "../store/schema.js";
import { defineTool, ToolRegistry } from "../tools.js";
import { type CompleteIterationDeps, completeIteration } from "./complete-iteration.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await close();
});

/** `write` makes progress unless it errs; `search` never does. */
function tools(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(
    defineTool({
      name: "write",
      description: "writes",
      schema: z.object({ q: z.string() }),
      handler: async () => ok("written"),
    }),
  );
  registry.register(
    defineTool({
      name: "search",
      description: "reads",
      schema: z.object({ q: z.string() }),
      sideEffectful: false,
      handler: async () => ok("found"),
    }),
  );
  return registry;
}

type Call = { name: "write" | "search"; q: string };

function drained(iteration: number, calls: ReadonlyArray<Call>): TurnIterationOutcomeValue {
  const ids = calls.map((_, position) => `toolu_${iteration}_${position}`);
  return {
    kind: "drained",
    content: calls.map((call, position) => ({
      type: "tool_use",
      id: expectDefined(ids[position], "id"),
      name: call.name,
      input: { q: call.q },
    })),
    stopReason: "tool_use",
    model: "mock-model",
    usage: { inputTokens: 10, outputTokens: 5 },
    repaired: null,
    emitted: { text: "", toolUseIds: ids },
    head: { length: iteration, digest: "0".repeat(64) },
    verdict: { kind: "ok" },
    syntheticMessages: [],
  };
}

/** Iteration `iteration`, `awaiting_tools` over `calls`, under lease 11. */
async function awaiting(turnId: string, iteration: number, calls: ReadonlyArray<Call>) {
  const outcome = drained(iteration, calls);
  if (outcome.kind !== "drained") throw new Error("drained");
  await tx(async (trx) => {
    await store.claimIteration(trx, { turnId, iteration, lease: 11 });
    await store.recordIterationOutcome(trx, {
      turnId,
      iteration,
      lease: 11,
      verdict: { status: "awaiting_tools", outcome, intercepted: [] },
    });
  });
}

async function start(turnId: string, iteration: number, position: number) {
  await tx((trx) => store.startToolCall(trx, { turnId, iteration, position, lease: 11 }));
}

async function settle(
  turnId: string,
  iteration: number,
  position: number,
  outcome: { kind: "ok"; content: string } | { kind: "rejected"; message: string },
) {
  await tx((trx) => store.settleToolCall(trx, { turnId, iteration, position, lease: 11, outcome }));
}

/** Iterations `1..k`, each one call settled with `outcome` and closed `completed`. */
async function rounds(
  turnId: string,
  k: number,
  call: Call,
  outcome: Parameters<typeof settle>[3],
) {
  for (let n = 1; n <= k; n++) {
    await awaiting(turnId, n, [call]);
    await start(turnId, n, 0);
    await settle(turnId, n, 0, outcome);
    await tx((trx) =>
      store.completeIteration(trx, {
        turnId,
        iteration: n,
        lease: 11,
        close: { status: "completed" },
        notStartedContent: "not started",
      }),
    );
  }
}

function deps(pushed: StreamEvent[] = []) {
  const push = vi.fn(async (event: StreamEvent) => {
    pushed.push(event);
    return ok(undefined);
  });
  const router = mockDeliveryRouter({
    prepareAppend: vi.fn().mockResolvedValue(ok({ push })),
  });
  const d: CompleteIterationDeps = { runInTx: tx, agentStore: store, deliveryRouter: router };
  return { d, router, pushed };
}

async function prepared() {
  const prep = await turnPreparation(tx, { tools: tools() });
  await offerEveryTool(db, prep);
  return (await preparedTurn(db, tx, prep, "question")).turnId;
}

async function toolRows(turnId: string, iteration: number) {
  const rows = await tx((trx) => store.listTurnIterations(trx, turnId));
  return expectDefined(
    rows.find((row) => row.iteration.iteration === iteration),
    `iteration ${iteration}`,
  );
}

describe("completeIteration", () => {
  it("settles a lost started call unknown, writes a position with no row not_started, and pushes every card", async () => {
    const turnId = await prepared();
    const write = { name: "write", q: "a" } as const;
    await awaiting(turnId, 1, [write, write, write]);
    await start(turnId, 1, 0);
    await settle(turnId, 1, 0, { kind: "ok", content: "written" });
    await start(turnId, 1, 1);
    const { d, pushed } = deps();

    const verdict = await completeIteration(d, { turnId, iteration: 1, lost: [1, 2], lease: 12 });

    expect(verdict).toEqual({ kind: "continue" });
    const stored = await toolRows(turnId, 1);
    expect(stored.iteration.status).toBe("completed");
    expect(stored.toolResults.map((r) => [r.position, r.status, r.lease])).toEqual([
      [0, "settled", 11],
      [1, "settled", 11],
      [2, "synthetic", 12],
    ]);
    expect(stored.toolResults[1]).toMatchObject({ outcome: { kind: "unknown" } });
    expect(stored.toolResults[2]).toMatchObject({ syntheticReason: "not_started" });
    expect(
      pushed.map((e) => (e.type === "tool_result" ? [e.output, e.isError ?? false] : e)),
    ).toEqual([
      ["written", false],
      [UNKNOWN_TOOL_RESULT, true],
      [expect.stringContaining("did not run"), true],
    ]);
  });

  it("degrades on the third identical round that made no progress", async () => {
    const turnId = await prepared();
    const search = { name: "search", q: "same" } as const;
    await rounds(turnId, 2, search, { kind: "ok", content: "found" });
    await awaiting(turnId, 3, [search]);
    await start(turnId, 3, 0);
    await settle(turnId, 3, 0, { kind: "ok", content: "found" });

    const verdict = await completeIteration(deps().d, {
      turnId,
      iteration: 3,
      lost: [],
      lease: 11,
    });

    expect(verdict).toEqual({ kind: "degrade", reason: "stuck_loop" });
    expect((await toolRows(turnId, 3)).iteration).toMatchObject({
      status: "degraded",
      degradeReason: "stuck_loop",
    });
  });

  it("decides Class D from the rows its write reads, a call settled since the first read included", async () => {
    const turnId = await prepared();
    const write = { name: "write", q: "same" } as const;
    await rounds(turnId, 2, write, { kind: "rejected", message: "no" });
    await awaiting(turnId, 3, [write]);
    await start(turnId, 3, 0);
    const { d, router } = deps();
    // The call settles while the cards go out: its effect is progress, which resets Class D.
    vi.mocked(router.prepareAppend).mockImplementationOnce(async () => {
      await settle(turnId, 3, 0, { kind: "ok", content: "written" });
      return ok({ push: vi.fn().mockResolvedValue(ok(undefined)) });
    });

    const verdict = await completeIteration(d, { turnId, iteration: 3, lost: [], lease: 11 });

    expect(verdict).toEqual({ kind: "continue" });
    expect((await toolRows(turnId, 3)).toolResults[0]).toMatchObject({
      status: "settled",
      outcome: { kind: "ok" },
    });
  });

  it("returns what a committed close holds on a retry, pushing and writing nothing", async () => {
    const turnId = await prepared();
    await awaiting(turnId, 1, [{ name: "write", q: "a" }]);
    await completeIteration(deps().d, { turnId, iteration: 1, lost: [0], lease: 11 });
    const { d, router } = deps();
    const write = vi.spyOn(store, "completeIteration");

    expect(await completeIteration(d, { turnId, iteration: 1, lost: [0], lease: 12 })).toEqual({
      kind: "continue",
    });
    expect(write).not.toHaveBeenCalled();
    expect(router.prepareAppend).not.toHaveBeenCalled();
  });

  it("returns turn_failed for a failed turn and writes nothing", async () => {
    const turnId = await prepared();
    await awaiting(turnId, 1, [{ name: "write", q: "a" }]);
    await tx(async (trx) => {
      const turn = expectDefined(await store.getTurn(trx, turnId), "turn");
      const locked = expectDefined(
        await store.lockConversationForTurn(trx, turn.conversationId),
        "lock",
      );
      await store.failTurn(trx, locked, turn.executionKey, "internal");
      await store.closeFailedTurnRows(trx, turnId);
    });
    const { d, router } = deps();

    expect(await completeIteration(d, { turnId, iteration: 1, lost: [0], lease: 11 })).toEqual({
      kind: "turn_failed",
    });
    expect((await toolRows(turnId, 1)).toolResults).toEqual([]);
    expect(router.prepareAppend).not.toHaveBeenCalled();
  });
});
