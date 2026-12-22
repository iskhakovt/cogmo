import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Database, Transactor } from "../../db/index.js";
import type { StreamEvent } from "../../llm/types.js";
import { expectDefined } from "../../test/assertions.js";
import { mockDeliveryRouter } from "../../test/factories.js";
import { captureLogLines } from "../../test/log-lines.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  makePipelineTurn,
  offerEveryTool,
  preparedTurn,
  turnPreparation,
} from "../../test/turn-preparation.js";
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
      retry: "safe",
      requires: "any_turn",
      name: "write",
      description: "writes",
      schema: z.object({ q: z.string() }),
      handler: async () => ok("written"),
    }),
  );
  registry.register(
    defineTool({
      retry: "safe",
      requires: "any_turn",
      name: "search",
      description: "reads",
      schema: z.object({ q: z.string() }),
      sideEffectful: false,
      handler: async () => ok("found"),
    }),
  );
  return registry;
}

interface Call {
  name: "write" | "search";
  q: string;
}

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

function deps() {
  const pushed: StreamEvent[] = [];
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

/** `d` with `act` run just before its close's transaction, the second it opens. */
function beforeClose(d: CompleteIterationDeps, act: () => Promise<void>): CompleteIterationDeps {
  let opened = 0;
  return {
    ...d,
    runInTx: async (cb) => {
      opened += 1;
      if (opened === 2) await act();
      return tx(cb);
    },
  };
}

function complete(
  d: CompleteIterationDeps,
  turnId: string,
  iteration: number,
  lease: number,
  signal: AbortSignal,
) {
  return completeIteration(d, { turnId, iteration, lease, signal });
}

const live = () => new AbortController().signal;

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
  it("settles a started call unknown, writes a position with no row not_started, and pushes every card", async () => {
    const turnId = await prepared();
    const write = { name: "write", q: "a" } as const;
    await awaiting(turnId, 1, [write, write, write]);
    await start(turnId, 1, 0);
    await settle(turnId, 1, 0, { kind: "ok", content: "written" });
    await start(turnId, 1, 1);
    const { d, pushed } = deps();

    expect(await complete(d, turnId, 1, 12, live())).toEqual({ kind: "continue" });

    const stored = await toolRows(turnId, 1);
    expect(stored.iteration.status).toBe("completed");
    expect(stored.toolResults.map((r) => [r.position, r.status, r.lease])).toEqual([
      [0, "settled", 11],
      [1, "settled", 11],
      [2, "synthetic", 12],
    ]);
    expect(stored.toolResults[1]).toMatchObject({ outcome: { kind: "unknown" } });
    expect(stored.toolResults[2]).toMatchObject({ syntheticReason: "not_started" });
    expect(cards(pushed)).toEqual([
      ["written", false],
      [UNKNOWN_TOOL_RESULT, true],
      [expect.stringContaining("did not run"), true],
    ]);
  });

  it("pushes the cards the close committed, for calls that started or settled after the first read", async () => {
    const turnId = await prepared();
    const write = { name: "write", q: "a" } as const;
    await awaiting(turnId, 1, [write, write]);
    await start(turnId, 1, 0);
    const { d, pushed } = deps();
    const raced = beforeClose(d, async () => {
      await settle(turnId, 1, 0, { kind: "ok", content: "written" });
      await start(turnId, 1, 1);
    });

    expect(await complete(raced, turnId, 1, 11, live())).toEqual({ kind: "continue" });

    expect(cards(pushed)).toEqual([
      ["written", false],
      [UNKNOWN_TOOL_RESULT, true],
    ]);
  });

  it("degrades on the third identical round that made no progress", async () => {
    const turnId = await prepared();
    const search = { name: "search", q: "same" } as const;
    await rounds(turnId, 2, search, { kind: "ok", content: "found" });
    await awaiting(turnId, 3, [search]);
    await start(turnId, 3, 0);
    await settle(turnId, 3, 0, { kind: "ok", content: "found" });
    const warned = captureLogLines("warn");

    expect(await complete(deps().d, turnId, 3, 11, live())).toEqual({
      kind: "degrade",
      reason: "stuck_loop",
    });
    expect(warned()).toEqual([
      expect.objectContaining({
        event: "agent.degrade",
        reason: "stuck_loop",
        subtype: "stuck_loop",
        consecutiveCount: 3,
      }),
    ]);
    expect((await toolRows(turnId, 3)).iteration).toMatchObject({
      status: "degraded",
      degradeReason: "stuck_loop",
    });
  });

  it.each(["scheduled", "pipeline"] as const)(
    "degrades a %s turn on the third identical refused call",
    async (source) => {
      const turnId = await prepared();
      if (source === "pipeline") await makePipelineTurn(db, turnId);
      const write = { name: "write", q: "same" } as const;
      const refused = {
        kind: "rejected",
        message: "write isn't available",
        reason: "needs_user_turn",
      } as const;
      await rounds(turnId, 2, write, refused);
      await awaiting(turnId, 3, [write]);
      await start(turnId, 3, 0);
      await settle(turnId, 3, 0, refused);

      expect(await complete(deps().d, turnId, 3, 11, live())).toEqual({
        kind: "degrade",
        reason: "stuck_loop",
      });
    },
  );

  it("decides Class D from the rows its write reads, a call settled since the first read included", async () => {
    const turnId = await prepared();
    const write = { name: "write", q: "same" } as const;
    await rounds(turnId, 2, write, { kind: "rejected", message: "no" });
    await awaiting(turnId, 3, [write]);
    await start(turnId, 3, 0);
    // The call settles before the close: its effect is progress, which resets Class D.
    const raced = beforeClose(deps().d, () =>
      settle(turnId, 3, 0, { kind: "ok", content: "written" }),
    );

    expect(await complete(raced, turnId, 3, 11, live())).toEqual({ kind: "continue" });
    expect((await toolRows(turnId, 3)).toolResults[0]).toMatchObject({
      status: "settled",
      outcome: { kind: "ok" },
    });
  });

  it("returns what a committed close holds on a retry, writing nothing and pushing the cards again", async () => {
    const turnId = await prepared();
    await awaiting(turnId, 1, [{ name: "write", q: "a" }]);
    await complete(deps().d, turnId, 1, 11, live());
    const { d, pushed } = deps();
    const write = vi.spyOn(store, "completeIteration");

    expect(await complete(d, turnId, 1, 12, live())).toEqual({ kind: "continue" });
    expect(write).not.toHaveBeenCalled();
    expect(cards(pushed)).toEqual([[expect.stringContaining("did not run"), true]]);
  });

  it("writes and pushes nothing once cancelled before its close's transaction re-runs on 40001", async () => {
    const turnId = await prepared();
    await awaiting(turnId, 1, [{ name: "write", q: "a" }]);
    const controller = new AbortController();
    const reason = new Error("cancelled");
    vi.spyOn(store, "completeIteration").mockImplementationOnce(async () => {
      controller.abort(reason);
      throw Object.assign(new Error("could not serialize access"), { code: "40001" });
    });
    const { d, router } = deps();

    await expect(complete(d, turnId, 1, 11, controller.signal)).rejects.toBe(reason);
    expect((await toolRows(turnId, 1)).iteration.status).toBe("awaiting_tools");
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

    expect(await complete(d, turnId, 1, 11, live())).toEqual({ kind: "turn_failed" });
    expect((await toolRows(turnId, 1)).toolResults).toEqual([]);
    expect(router.prepareAppend).not.toHaveBeenCalled();
  });

  it("writes and pushes nothing once cancelled while its close waits on a lock", async () => {
    const turnId = await prepared();
    await awaiting(turnId, 1, [{ name: "write", q: "a" }]);
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const close = store.completeIteration.bind(store);
    vi.spyOn(store, "completeIteration").mockImplementationOnce(async (...args) => {
      // The lock is released only after the cancellation has landed.
      await new Promise<void>((release) =>
        setTimeout(() => {
          controller.abort(reason);
          release();
        }, 5),
      );
      return close(...args);
    });
    const { d, router } = deps();

    await expect(complete(d, turnId, 1, 11, controller.signal)).rejects.toBe(reason);
    expect((await toolRows(turnId, 1)).iteration.status).toBe("awaiting_tools");
    expect(router.prepareAppend).not.toHaveBeenCalled();
  });

  it("throws the cancellation, not what a dependency threw after it", async () => {
    const turnId = await prepared();
    await awaiting(turnId, 1, [{ name: "write", q: "a" }]);
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { d, router } = deps();
    vi.mocked(router.prepareAppend).mockImplementation(async () => {
      controller.abort(reason);
      throw new Error("SENTINEL private text");
    });

    await expect(complete(d, turnId, 1, 11, controller.signal)).rejects.toBe(reason);
    expect((await toolRows(turnId, 1)).iteration.status).toBe("completed");
  });

  it("pushes no further card once cancelled between two", async () => {
    const turnId = await prepared();
    const write = { name: "write", q: "a" } as const;
    await awaiting(turnId, 1, [write, write]);
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const pushed: StreamEvent[] = [];
    const push = vi.fn(async (event: StreamEvent) => {
      pushed.push(event);
      controller.abort(reason);
      return ok(undefined);
    });
    const d: CompleteIterationDeps = {
      runInTx: tx,
      agentStore: store,
      deliveryRouter: mockDeliveryRouter({
        prepareAppend: vi.fn().mockResolvedValue(ok({ push })),
      }),
    };

    await expect(complete(d, turnId, 1, 11, controller.signal)).rejects.toBe(reason);
    expect(pushed).toHaveLength(1);
  });
});

function cards(pushed: ReadonlyArray<StreamEvent>) {
  return pushed.map((e) => (e.type === "tool_result" ? [e.output, e.isError ?? false] : e));
}
