import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { constraintNameOf, findPgErrorByCode } from "../../db/pg-errors.js";
import { seedConversation, seedSession } from "../../test/agent-store-fixtures.js";
import { assertKind, assertStatus, expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { inboundMessages } from "../../transport/store/schema.js";
import type { TurnIterationOutcomeValue } from "./schema.js";
import {
  DrizzleTurnIterationStore,
  type IterationVerdict,
  type PartialOutcome,
} from "./turn-iterations.js";
import { DrizzleTurnStore } from "./turns.js";

type Drained = Extract<TurnIterationOutcomeValue, { kind: "drained" }>;

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleTurnIterationStore();
const turnStore = new DrizzleTurnStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

/** An open turn of a new conversation. */
async function openTurn() {
  const conv = await seedConversation(tx);
  const [row] = await db
    .insert(inboundMessages)
    .values({
      source: "scheduled",
      batchStatus: "pending",
      idempotencyKey: `scheduled:${randomUUID()}`,
      conversationId: conv.conversationId,
      content: "prompt",
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  const inboundId = expectDefined(row, "inbound row").id;
  const turn = await tx(async (trx) => {
    const locked = expectDefined(
      await turnStore.lockConversationForTurn(trx, conv.conversationId),
      "the conversation",
    );
    return turnStore.admitTurn(trx, locked, {
      executionKey: `turn-${randomUUID()}`,
      batchSource: "scheduled",
      inboundIds: [inboundId],
      deferredIds: [],
      probedCooldownEpoch: null,
    });
  });
  return { conv, turn };
}

/** An open `user` turn of a new conversation; `requestInterrupt` asks it to stop. */
async function userTurn() {
  const conv = await seedConversation(tx);
  const channelSessionId = await seedSession(tx, conv.conversationId);
  const [row] = await db
    .insert(inboundMessages)
    .values({
      source: "user",
      batchStatus: "pending",
      channelSessionId,
      conversationId: conv.conversationId,
      content: "hello",
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  const inboundId = expectDefined(row, "inbound row").id;
  const turn = await tx(async (trx) => {
    const locked = expectDefined(
      await turnStore.lockConversationForTurn(trx, conv.conversationId),
      "the conversation",
    );
    return turnStore.admitTurn(trx, locked, {
      executionKey: `turn-${randomUUID()}`,
      batchSource: "user",
      inboundIds: [inboundId],
      deferredIds: [],
      probedCooldownEpoch: null,
    });
  });
  return { conv, turn };
}

async function requestInterrupt(conversationId: string, turnId: string) {
  await tx(async (trx) => {
    const locked = expectDefined(
      await turnStore.lockConversationForTurn(trx, conversationId),
      "the conversation",
    );
    assertKind(
      await turnStore.requestInterrupt(trx, locked, turnId, `inbound-ready-${randomUUID()}`),
      "transitioned",
    );
  });
}

/** Release a requested turn with no user row: `failed` (`released`). */
async function releaseTurn(conversationId: string, turnId: string) {
  await tx(async (trx) => {
    const locked = expectDefined(
      await turnStore.lockConversationForTurn(trx, conversationId),
      "the conversation",
    );
    assertKind(await turnStore.releaseTurn(trx, locked, turnId), "transitioned");
  });
}

async function failTurn(conversationId: string, executionKey: string) {
  await tx(async (trx) => {
    const locked = expectDefined(
      await turnStore.lockConversationForTurn(trx, conversationId),
      "the conversation",
    );
    assertKind(await turnStore.failTurn(trx, locked, executionKey, "internal"), "transitioned");
  });
}

/** A drained response calling `tools` in order. */
function drained(tools: ReadonlyArray<string>): Drained {
  return {
    kind: "drained",
    content: [
      { type: "text", text: "thinking aloud" },
      ...tools.map((name, i) => ({
        type: "tool_use" as const,
        id: `toolu_${i}`,
        name,
        // jsonb orders keys by length first, so it stores these out of canonical order.
        input: { query: 1, max_results: 2 },
      })),
    ],
    stopReason: tools.length > 0 ? "tool_use" : "end_turn",
    model: "model-1",
    usage: { inputTokens: 10, outputTokens: 5 },
    repaired: null,
    emitted: { text: "thinking aloud", toolUseIds: tools.map((_, i) => `toolu_${i}`) },
    head: { length: 2, digest: "a".repeat(64) },
    verdict: { kind: "ok" },
    syntheticMessages: [],
  };
}

const claim = (turnId: string, iteration: number, lease: number) =>
  tx((trx) => store.claimIteration(trx, { turnId, iteration, lease }));

const record = (turnId: string, iteration: number, lease: number, verdict: IterationVerdict) =>
  tx((trx) => store.recordIterationOutcome(trx, { turnId, iteration, lease, verdict }));

const start = (turnId: string, iteration: number, position: number, lease: number) =>
  tx((trx) => store.startToolCall(trx, { turnId, iteration, position, lease }));

/** Iteration `iteration` claimed under `lease` and awaiting the calls of `tools`. */
async function awaitingTools(turnId: string, iteration: number, lease: number, tools: string[]) {
  assertKind(await claim(turnId, iteration, lease), "claimed");
  assertKind(
    await record(turnId, iteration, lease, {
      status: "awaiting_tools",
      outcome: drained(tools),
      intercepted: [],
    }),
    "transitioned",
  );
}

/** Iteration `iteration` claimed and completed under `lease`. */
async function completed(turnId: string, iteration: number, lease: number) {
  assertKind(await claim(turnId, iteration, lease), "claimed");
  assertKind(
    await record(turnId, iteration, lease, { status: "completed", outcome: drained([]) }),
    "transitioned",
  );
}

/** Pause the turn at `generation` and resume it, as the workflow does across a pause. */
async function pauseAndResume(conversationId: string, turnId: string, generation: number) {
  await tx(async (trx) => {
    const locked = expectDefined(
      await turnStore.lockConversationForTurn(trx, conversationId),
      "the conversation",
    );
    assertKind(
      await turnStore.pauseTurn(trx, locked, turnId, { reason: "timed_out", generation }),
      "paused",
    );
    assertKind(await turnStore.resumeTurn(trx, locked, turnId, generation), "resumed");
  });
}

/** The SQLSTATE and constraint a raw write fails with, or null when it succeeds. */
async function failure(statement: ReturnType<typeof sql>): Promise<unknown> {
  const error = await db.execute(statement).then(
    () => null,
    (e: unknown) => e,
  );
  if (error === null) return null;
  const pg = findPgErrorByCode(error, ["23503", "23505", "23514"]);
  return pg === null ? error : { code: pg.code, constraint: constraintNameOf(pg) };
}

describe("DrizzleTurnIterationStore", () => {
  describe("claimIteration", () => {
    it("inserts the first iteration open under the lease", async () => {
      const { turn } = await openTurn();

      const claimed = await claim(turn.id, 1, 11);

      assertKind(claimed, "claimed");
      expect(claimed.iteration).toMatchObject({
        turnId: turn.id,
        iteration: 1,
        lease: 11,
        status: "open",
      });
    });

    it("hands an open row to a larger lease, and refuses a smaller or equal one", async () => {
      const { turn } = await openTurn();
      await claim(turn.id, 1, 11);

      const larger = await claim(turn.id, 1, 12);
      const equal = await claim(turn.id, 1, 12);
      const smaller = await claim(turn.id, 1, 11);

      assertKind(larger, "claimed");
      expect(larger.iteration.lease).toBe(12);
      assertKind(equal, "stale");
      expect(equal.iteration).toMatchObject({ status: "open", lease: 12 });
      assertKind(smaller, "stale");
      expect(smaller.iteration).toMatchObject({ status: "open", lease: 12 });
    });

    it("never reclaims an iteration past open, returning what it holds", async () => {
      const { turn } = await openTurn();
      await completed(turn.id, 1, 11);

      const again = await claim(turn.id, 1, 12);

      assertKind(again, "stale");
      expect(again.iteration).toMatchObject({ status: "completed", lease: 11 });
    });

    it("claims iteration n only after iteration n-1 completed", async () => {
      const { turn } = await openTurn();

      expect(await claim(turn.id, 2, 11)).toEqual({ kind: "out_of_order", previous: null });
      await claim(turn.id, 1, 11);
      expect(await claim(turn.id, 2, 11)).toEqual({ kind: "out_of_order", previous: "open" });
      assertKind(
        await record(turn.id, 1, 11, { status: "completed", outcome: drained([]) }),
        "transitioned",
      );
      assertKind(await claim(turn.id, 2, 11), "claimed");
    });

    it("writes nothing on a turn that is not open, or that doesn't exist", async () => {
      const { conv, turn } = await openTurn();
      await failTurn(conv.conversationId, turn.executionKey);

      expect(await claim(turn.id, 1, 11)).toEqual({ kind: "turn_stale", status: "failed" });
      expect(await claim(randomUUID(), 1, 11)).toEqual({ kind: "not_found" });
      expect(await tx((trx) => store.listTurnIterations(trx, turn.id))).toEqual([]);
    });

    it("refuses a larger lease's take of an open row on a turn carrying an interrupt request", async () => {
      const { conv, turn } = await userTurn();
      assertKind(await claim(turn.id, 1, 1), "claimed");
      await requestInterrupt(conv.conversationId, turn.id);

      expect(await claim(turn.id, 1, 2)).toEqual({ kind: "interrupt_requested" });
      expect(await tx((trx) => store.getTurnIteration(trx, turn.id, 1))).toMatchObject({
        status: "open",
        lease: 1,
      });
    });

    it("inserts no new row on a turn carrying an interrupt request", async () => {
      const { conv, turn } = await userTurn();
      await completed(turn.id, 1, 1);
      await requestInterrupt(conv.conversationId, turn.id);

      expect(await claim(turn.id, 2, 1)).toEqual({ kind: "interrupt_requested" });
      expect(await tx((trx) => store.getTurnIteration(trx, turn.id, 2))).toBeUndefined();
    });
  });

  describe("holdIteration", () => {
    const hold = (turnId: string, iteration: number, lease: number) =>
      tx((trx) => store.holdIteration(trx, { turnId, iteration, lease }));

    it("is held only by the lease of an open row of an open turn", async () => {
      const { conv, turn } = await openTurn();
      expect(await hold(turn.id, 1, 11)).toEqual({ kind: "not_found" });
      await claim(turn.id, 1, 11);

      expect(await hold(turn.id, 1, 11)).toEqual({ kind: "held" });
      expect(await hold(turn.id, 1, 12)).toMatchObject({
        kind: "stale",
        iteration: { status: "open", lease: 11 },
      });
      await failTurn(conv.conversationId, turn.executionKey);
      expect(await hold(turn.id, 1, 11)).toEqual({ kind: "turn_stale", status: "failed" });
    });
  });

  describe("recordIterationOutcome", () => {
    it("writes nothing on a turn carrying an interrupt request, the row left open under its lease", async () => {
      const { conv, turn } = await userTurn();
      assertKind(await claim(turn.id, 1, 1), "claimed");
      await requestInterrupt(conv.conversationId, turn.id);

      expect(await record(turn.id, 1, 1, { status: "completed", outcome: drained([]) })).toEqual({
        kind: "interrupt_requested",
      });
      expect(
        await record(turn.id, 1, 1, {
          status: "awaiting_tools",
          outcome: drained(["a"]),
          intercepted: [],
        }),
      ).toEqual({ kind: "interrupt_requested" });

      expect(await tx((trx) => store.getTurnIteration(trx, turn.id, 1))).toMatchObject({
        status: "open",
        lease: 1,
      });
    });

    it("stores the outcome only under the lease that holds the row, once", async () => {
      const { turn } = await openTurn();
      await claim(turn.id, 1, 11);
      await claim(turn.id, 1, 12);

      const late = await record(turn.id, 1, 11, { status: "completed", outcome: drained([]) });
      const holder = await record(turn.id, 1, 12, { status: "completed", outcome: drained([]) });
      const again = await record(turn.id, 1, 12, { status: "completed", outcome: drained([]) });

      assertKind(late, "stale");
      expect(late.iteration.status).toBe("open");
      assertKind(holder, "transitioned");
      expect(holder.iteration).toMatchObject({
        status: "completed",
        lease: 12,
        outcome: drained([]),
      });
      assertKind(again, "stale");
      expect(await record(turn.id, 2, 12, { status: "completed", outcome: drained([]) })).toEqual({
        kind: "not_found",
      });
    });

    it("keeps tool inputs in canonical key order", async () => {
      const { turn } = await openTurn();
      await awaitingTools(turn.id, 1, 11, ["web_search"]);

      const stored = expectDefined(await tx((trx) => store.getTurnIteration(trx, turn.id, 1)));
      assertStatus(stored, "awaiting_tools");
      expect(JSON.stringify(stored.outcome.content.at(-1))).toContain(
        '"input":{"max_results":2,"query":1}',
      );
    });

    it("writes the intercepted positions synthetic under its lease, with the call's id and name", async () => {
      const { turn } = await openTurn();
      await claim(turn.id, 1, 11);

      const written = await record(turn.id, 1, 11, {
        status: "awaiting_tools",
        outcome: drained(["web_search", "nope", "fetch_url"]),
        intercepted: [{ position: 1, reason: "unknown_tool", content: "no such tool" }],
      });

      assertKind(written, "transitioned");
      const [listed] = await tx((trx) => store.listTurnIterations(trx, turn.id));
      expect(expectDefined(listed).toolResults).toEqual([
        expect.objectContaining({
          position: 1,
          lease: 11,
          toolUseId: "toolu_1",
          toolName: "nope",
          status: "synthetic",
          outcome: { kind: "synthetic", content: "no such tool" },
          syntheticReason: "unknown_tool",
        }),
      ]);
    });

    it("writes a degrade with its reason and the outcome its reason keeps", async () => {
      const { turn } = await openTurn();
      await claim(turn.id, 1, 11);

      const written = await record(turn.id, 1, 11, {
        status: "degraded",
        reason: "refusal",
        outcome: { kind: "partial", emitted: { text: "I", toolUseIds: [] } },
      });

      assertKind(written, "transitioned");
      expect(written.iteration).toMatchObject({
        status: "degraded",
        degradeReason: "refusal",
        outcome: { kind: "partial" },
        apology: null,
      });
    });

    it("writes nothing on a failed turn", async () => {
      const { conv, turn } = await openTurn();
      await claim(turn.id, 1, 11);
      await failTurn(conv.conversationId, turn.executionKey);

      expect(await record(turn.id, 1, 11, { status: "completed", outcome: drained([]) })).toEqual({
        kind: "turn_stale",
        status: "failed",
      });
    });
  });

  describe("tool calls", () => {
    it("starts a call under its lease, with the id and name of its stored response", async () => {
      const { turn } = await openTurn();
      await awaitingTools(turn.id, 1, 11, ["web_search", "fetch_url"]);

      const started = await start(turn.id, 1, 1, 11);

      assertKind(started, "transitioned");
      expect(started.toolResult).toMatchObject({
        position: 1,
        lease: 11,
        toolUseId: "toolu_1",
        toolName: "fetch_url",
        status: "started",
      });
    });

    it("hands a started row to a larger lease, and refuses a smaller or equal one", async () => {
      const { turn } = await openTurn();
      await awaitingTools(turn.id, 1, 11, ["web_search"]);
      await start(turn.id, 1, 0, 11);

      const larger = await start(turn.id, 1, 0, 12);
      const equal = await start(turn.id, 1, 0, 12);
      const smaller = await start(turn.id, 1, 0, 11);

      assertKind(larger, "transitioned");
      expect(larger.toolResult.lease).toBe(12);
      assertKind(equal, "stale");
      assertKind(smaller, "stale");
      expect(smaller.toolResult).toMatchObject({ status: "started", lease: 12 });
    });

    it("settles only under the lease that holds the row, and never starts a settled row again", async () => {
      const { turn } = await openTurn();
      await awaitingTools(turn.id, 1, 11, ["web_search"]);
      await start(turn.id, 1, 0, 11);
      await start(turn.id, 1, 0, 12);
      const settle = (lease: number) =>
        tx((trx) =>
          store.settleToolCall(trx, {
            turnId: turn.id,
            iteration: 1,
            position: 0,
            lease,
            outcome: { kind: "ok", content: "found it" },
          }),
        );

      const late = await settle(11);
      const holder = await settle(12);
      const restarted = await start(turn.id, 1, 0, 13);

      assertKind(late, "stale");
      expect(late.toolResult.status).toBe("started");
      assertKind(holder, "transitioned");
      expect(holder.toolResult).toMatchObject({
        status: "settled",
        outcome: { kind: "ok", content: "found it" },
      });
      assertKind(restarted, "stale");
      expect(restarted.toolResult).toMatchObject({ status: "settled", lease: 12 });
    });

    it("starts nothing on an iteration not awaiting tools, and throws on a position past its calls", async () => {
      const { turn } = await openTurn();
      await claim(turn.id, 1, 11);

      const early = await start(turn.id, 1, 0, 11);
      assertKind(early, "iteration_stale");
      expect(early.iteration.status).toBe("open");
      expect(await start(turn.id, 2, 0, 11)).toEqual({ kind: "not_found" });

      assertKind(
        await record(turn.id, 1, 11, {
          status: "awaiting_tools",
          outcome: drained(["web_search"]),
          intercepted: [],
        }),
        "transitioned",
      );
      await expect(start(turn.id, 1, 1, 11)).rejects.toThrow(/no tool call at position 1/);
    });

    it("neither starts nor settles a call of a failed turn", async () => {
      const { conv, turn } = await openTurn();
      await awaitingTools(turn.id, 1, 11, ["web_search", "fetch_url"]);
      await start(turn.id, 1, 0, 11);
      await failTurn(conv.conversationId, turn.executionKey);

      expect(await start(turn.id, 1, 1, 11)).toEqual({ kind: "turn_stale", status: "failed" });
      expect(
        await tx((trx) =>
          store.settleToolCall(trx, {
            turnId: turn.id,
            iteration: 1,
            position: 0,
            lease: 11,
            outcome: { kind: "error", message: "boom" },
          }),
        ),
      ).toEqual({ kind: "turn_stale", status: "failed" });
    });
  });

  describe("a late attempt of the generation before a resume", () => {
    const stale = { kind: "turn_stale", status: "open" };

    it("neither claims, holds nor stores an iteration once the turn is at a later generation", async () => {
      const { conv, turn } = await openTurn();
      assertKind(await claim(turn.id, 1, 3), "claimed");
      await pauseAndResume(conv.conversationId, turn.id, 1);

      expect(await record(turn.id, 1, 3, { status: "completed", outcome: drained([]) })).toEqual(
        stale,
      );
      expect(
        await tx((trx) => store.holdIteration(trx, { turnId: turn.id, iteration: 1, lease: 3 })),
      ).toEqual(stale);
      expect(await claim(turn.id, 1, 4)).toEqual(stale);
      expect(
        await tx((trx) =>
          store.insertCapIteration(trx, { turnId: turn.id, iteration: 21, lease: 3 }),
        ),
      ).toEqual(stale);

      const rows = await tx((trx) => store.listTurnIterations(trx, turn.id));
      expect(rows.map((row) => row.iteration)).toMatchObject([{ status: "open", lease: 3 }]);
      assertKind(await claim(turn.id, 1, 11), "claimed");
      assertKind(
        await record(turn.id, 1, 11, { status: "completed", outcome: drained([]) }),
        "transitioned",
      );
    });

    it("neither starts, settles nor closes a call once the turn is at a later generation", async () => {
      const { conv, turn } = await openTurn();
      await awaitingTools(turn.id, 1, 1, ["web_search", "fetch_url"]);
      assertKind(await start(turn.id, 1, 0, 1), "transitioned");
      await pauseAndResume(conv.conversationId, turn.id, 1);

      expect(await start(turn.id, 1, 1, 2)).toEqual(stale);
      expect(
        await tx((trx) =>
          store.settleToolCall(trx, {
            turnId: turn.id,
            iteration: 1,
            position: 0,
            lease: 1,
            outcome: { kind: "ok", content: "late" },
          }),
        ),
      ).toEqual(stale);
      expect(
        await tx((trx) =>
          store.completeIteration(trx, {
            turnId: turn.id,
            iteration: 1,
            lease: 2,
            close: { status: "completed" },
            notStartedContent: "not started",
          }),
        ),
      ).toEqual(stale);

      const [row] = await tx((trx) => store.listTurnIterations(trx, turn.id));
      expect(row?.iteration.status).toBe("awaiting_tools");
      expect(row?.toolResults).toMatchObject([{ position: 0, status: "started", lease: 1 }]);
      assertKind(await start(turn.id, 1, 0, 11), "transitioned");
    });
  });

  describe("completeIteration", () => {
    it("settles a lost call unknown, writes a position with no row not_started, and keeps the settled", async () => {
      const { turn } = await openTurn();
      await awaitingTools(turn.id, 1, 11, ["a", "b", "c"]);
      await start(turn.id, 1, 0, 11);
      await tx((trx) =>
        store.settleToolCall(trx, {
          turnId: turn.id,
          iteration: 1,
          position: 0,
          lease: 11,
          outcome: { kind: "rejected", message: "no" },
        }),
      );
      await start(turn.id, 1, 1, 11);

      const closed = await tx((trx) =>
        store.completeIteration(trx, {
          turnId: turn.id,
          iteration: 1,
          lease: 12,
          close: { status: "completed" },
          notStartedContent: "not run",
        }),
      );

      assertKind(closed, "transitioned");
      expect(closed.iteration.status).toBe("completed");
      const [listed] = await tx((trx) => store.listTurnIterations(trx, turn.id));
      expect(expectDefined(listed).toolResults).toEqual([
        expect.objectContaining({
          position: 0,
          lease: 11,
          status: "settled",
          outcome: { kind: "rejected", message: "no" },
          toolName: "a",
        }),
        expect.objectContaining({
          position: 1,
          lease: 11,
          status: "settled",
          outcome: { kind: "unknown" },
          toolName: "b",
        }),
        expect.objectContaining({
          position: 2,
          lease: 12,
          status: "synthetic",
          outcome: { kind: "synthetic", content: "not run" },
          syntheticReason: "not_started",
          toolName: "c",
        }),
      ]);
    });

    it("degrades on a Class D trip, settling a lost call unknown and writing a position with no row not_started", async () => {
      const { turn } = await openTurn();
      await awaitingTools(turn.id, 1, 11, ["a", "b"]);
      await start(turn.id, 1, 0, 11);

      const closed = await tx((trx) =>
        store.completeIteration(trx, {
          turnId: turn.id,
          iteration: 1,
          lease: 12,
          close: { status: "degraded", reason: "stuck_loop" },
          notStartedContent: "not run",
        }),
      );

      assertKind(closed, "transitioned");
      expect(closed.iteration).toMatchObject({
        status: "degraded",
        degradeReason: "stuck_loop",
        outcome: drained(["a", "b"]),
      });
      const [listed] = await tx((trx) => store.listTurnIterations(trx, turn.id));
      expect(expectDefined(listed).toolResults).toEqual([
        expect.objectContaining({
          position: 0,
          lease: 11,
          status: "settled",
          outcome: { kind: "unknown" },
        }),
        expect.objectContaining({
          position: 1,
          lease: 12,
          status: "synthetic",
          outcome: { kind: "synthetic", content: "not run" },
          syntheticReason: "not_started",
        }),
      ]);
    });

    it("closes an iteration once", async () => {
      const { turn } = await openTurn();
      await awaitingTools(turn.id, 1, 11, []);
      const complete = () =>
        tx((trx) =>
          store.completeIteration(trx, {
            turnId: turn.id,
            iteration: 1,
            lease: 11,
            close: { status: "completed" },
            notStartedContent: "not run",
          }),
        );

      assertKind(await complete(), "transitioned");
      const again = await complete();
      assertKind(again, "stale");
      expect(again.iteration.status).toBe("completed");
    });
  });

  describe("the cap row and the apology", () => {
    it("inserts the cap row once, and a replay returns it", async () => {
      const { turn } = await openTurn();
      const cap = (lease: number) =>
        tx((trx) => store.insertCapIteration(trx, { turnId: turn.id, iteration: 21, lease }));

      const first = await cap(11);
      const replay = await cap(12);

      assertKind(first, "transitioned");
      expect(first.iteration).toMatchObject({
        iteration: 21,
        lease: 11,
        status: "degraded",
        degradeReason: "iteration_cap",
        outcome: { kind: "partial", emitted: { text: "", toolUseIds: [] } },
      });
      expect(replay).toEqual(first);
    });

    it("throws when the cap's slot holds another iteration", async () => {
      const { turn } = await openTurn();
      await completed(turn.id, 1, 11);

      await expect(
        tx((trx) => store.insertCapIteration(trx, { turnId: turn.id, iteration: 1, lease: 12 })),
      ).rejects.toThrow(/not the cap's row/);
    });

    it("writes the apology once, and only on a degraded iteration", async () => {
      const { turn } = await openTurn();
      await completed(turn.id, 1, 11);
      await tx((trx) =>
        store.insertCapIteration(trx, { turnId: turn.id, iteration: 2, lease: 11 }),
      );
      const apologise = (iteration: number, apology: string) =>
        tx((trx) => store.setIterationApology(trx, { turnId: turn.id, iteration, apology }));

      const first = await apologise(2, "sorry");
      const second = await apologise(2, "sorry again");
      const completedOne = await apologise(1, "sorry");

      assertKind(first, "transitioned");
      assertKind(second, "stale");
      expect(second.iteration).toMatchObject({ apology: "sorry" });
      assertKind(completedOne, "stale");
      expect(completedOne.iteration.status).toBe("completed");
    });

    it("writes neither on a failed turn", async () => {
      const { conv, turn } = await openTurn();
      await failTurn(conv.conversationId, turn.executionKey);

      expect(
        await tx((trx) =>
          store.insertCapIteration(trx, { turnId: turn.id, iteration: 21, lease: 11 }),
        ),
      ).toEqual({ kind: "turn_stale", status: "failed" });
      expect(
        await tx((trx) =>
          store.setIterationApology(trx, { turnId: turn.id, iteration: 21, apology: "sorry" }),
        ),
      ).toEqual({ kind: "turn_stale", status: "failed" });
    });
  });

  describe("closeFailedTurnRows", () => {
    it("fails the open and awaiting iterations and settles started calls unknown, on a failed turn only", async () => {
      const { conv, turn } = await openTurn();
      await completed(turn.id, 1, 11);
      await awaitingTools(turn.id, 2, 11, ["a", "b"]);
      await start(turn.id, 2, 0, 11);
      const closeRows = () => tx((trx) => store.closeFailedTurnRows(trx, turn.id));

      expect(await closeRows()).toEqual({ kind: "turn_stale", status: "open" });
      await failTurn(conv.conversationId, turn.executionKey);
      const closed = await closeRows();

      expect(closed).toEqual({ kind: "closed", iterations: 1, toolCalls: 1 });
      const listed = await tx((trx) => store.listTurnIterations(trx, turn.id));
      expect(listed.map(({ iteration }) => iteration.status)).toEqual(["completed", "failed"]);
      expect(expectDefined(listed[1]).iteration).toMatchObject({ outcome: drained(["a", "b"]) });
      expect(expectDefined(listed[1]).toolResults).toEqual([
        expect.objectContaining({ position: 0, status: "settled", outcome: { kind: "unknown" } }),
      ]);
      expect(await closeRows()).toEqual({ kind: "closed", iterations: 0, toolCalls: 0 });
      expect(await tx((trx) => store.closeFailedTurnRows(trx, randomUUID()))).toEqual({
        kind: "not_found",
      });
    });
  });

  describe("the interrupt", () => {
    const FRAGMENT: PartialOutcome = {
      kind: "partial",
      emitted: { text: "half a reply", toolUseIds: [] },
    };
    const EMPTY: PartialOutcome = { kind: "partial", emitted: { text: "", toolUseIds: [] } };

    const fragment = (turnId: string, iteration: number, lease: number) =>
      tx((trx) =>
        store.recordInterruptedFragment(trx, { turnId, iteration, lease, fragment: FRAGMENT }),
      );

    const closeInterrupted = (turnId: string, lease: number) =>
      tx((trx) => store.closeInterruptedTurnRows(trx, { turnId, lease, notStartedContent: "no" }));

    it("recordInterruptedFragment writes the fragment under the row's lease once the turn holds a request", async () => {
      const { conv, turn } = await userTurn();
      assertKind(await claim(turn.id, 1, 1), "claimed");

      expect(await fragment(turn.id, 1, 1)).toEqual({ kind: "turn_stale", status: "open" });
      await requestInterrupt(conv.conversationId, turn.id);
      const written = await fragment(turn.id, 1, 1);

      assertKind(written, "transitioned");
      expect(written.iteration).toMatchObject({ status: "interrupted", outcome: FRAGMENT });
      const again = await fragment(turn.id, 1, 1);
      assertKind(again, "stale");
      expect(again.iteration.status).toBe("interrupted");
    });

    it("recordInterruptedFragment refuses a smaller lease and a lease of an earlier generation", async () => {
      const { conv, turn } = await userTurn();
      assertKind(await claim(turn.id, 1, 2), "claimed");
      await pauseAndResume(conv.conversationId, turn.id, 1);
      assertKind(await claim(turn.id, 1, 12), "claimed");
      await requestInterrupt(conv.conversationId, turn.id);

      const smaller = await fragment(turn.id, 1, 11);
      assertKind(smaller, "stale");
      expect(smaller.iteration).toMatchObject({ status: "open", lease: 12 });
      expect(await fragment(turn.id, 1, 2)).toEqual({ kind: "turn_stale", status: "open" });
    });

    it("recordInterruptedFragment writes nothing on a terminal turn", async () => {
      const { conv, turn } = await userTurn();
      assertKind(await claim(turn.id, 1, 1), "claimed");
      await requestInterrupt(conv.conversationId, turn.id);
      await releaseTurn(conv.conversationId, turn.id);

      expect(await fragment(turn.id, 1, 1)).toEqual({ kind: "turn_stale", status: "failed" });
      const [listed] = await tx((trx) => store.listTurnIterations(trx, turn.id));
      expect(expectDefined(listed).iteration.status).toBe("open");
    });

    it("closeInterruptedTurnRows closes an open last iteration interrupted with an empty fragment, on a requested turn only", async () => {
      const { conv, turn } = await userTurn();
      await completed(turn.id, 1, 1);
      assertKind(await claim(turn.id, 2, 1), "claimed");

      expect(await closeInterrupted(turn.id, 9)).toEqual({ kind: "turn_stale", status: "open" });
      await requestInterrupt(conv.conversationId, turn.id);
      expect(await closeInterrupted(turn.id, 9)).toEqual({
        kind: "closed",
        iterations: 1,
        toolCalls: 0,
      });

      const listed = await tx((trx) => store.listTurnIterations(trx, turn.id));
      expect(listed.map(({ iteration }) => iteration.status)).toEqual(["completed", "interrupted"]);
      expect(expectDefined(listed[1]).iteration).toMatchObject({ outcome: EMPTY });
      expect(await closeInterrupted(turn.id, 9)).toEqual({
        kind: "closed",
        iterations: 0,
        toolCalls: 0,
      });
      expect(await closeInterrupted(randomUUID(), 9)).toEqual({ kind: "not_found" });
    });

    it("closeInterruptedTurnRows completes an awaiting iteration, a started call unknown and a missing one not_started at its lease", async () => {
      const { conv, turn } = await userTurn();
      await awaitingTools(turn.id, 1, 1, ["a", "b", "c"]);
      await start(turn.id, 1, 0, 1);
      await start(turn.id, 1, 1, 1);
      await tx((trx) =>
        store.settleToolCall(trx, {
          turnId: turn.id,
          iteration: 1,
          position: 1,
          lease: 1,
          outcome: { kind: "rejected", message: "no" },
        }),
      );
      await requestInterrupt(conv.conversationId, turn.id);

      expect(await closeInterrupted(turn.id, 9)).toEqual({
        kind: "closed",
        iterations: 1,
        toolCalls: 2,
      });

      const [listed] = await tx((trx) => store.listTurnIterations(trx, turn.id));
      expect(expectDefined(listed).iteration).toMatchObject({
        status: "completed",
        outcome: drained(["a", "b", "c"]),
      });
      expect(expectDefined(listed).toolResults).toEqual([
        expect.objectContaining({
          position: 0,
          lease: 1,
          status: "settled",
          outcome: { kind: "unknown" },
        }),
        expect.objectContaining({
          position: 1,
          lease: 1,
          status: "settled",
          outcome: { kind: "rejected", message: "no" },
        }),
        expect.objectContaining({
          position: 2,
          lease: 9,
          status: "synthetic",
          outcome: { kind: "synthetic", content: "no" },
          syntheticReason: "not_started",
        }),
      ]);
    });

    it("closeInterruptedTurnRows keeps the fragment an iteration already holds", async () => {
      const { conv, turn } = await userTurn();
      assertKind(await claim(turn.id, 1, 1), "claimed");
      await requestInterrupt(conv.conversationId, turn.id);
      assertKind(await fragment(turn.id, 1, 1), "transitioned");

      expect(await closeInterrupted(turn.id, 9)).toEqual({
        kind: "closed",
        iterations: 0,
        toolCalls: 0,
      });
      const [listed] = await tx((trx) => store.listTurnIterations(trx, turn.id));
      expect(expectDefined(listed).iteration).toMatchObject({
        status: "interrupted",
        outcome: FRAGMENT,
      });
    });

    it.each<{ name: string; verdict: IterationVerdict }>([
      { name: "a committed reply", verdict: { status: "completed", outcome: drained([]) } },
      {
        name: "a committed degrade",
        verdict: { status: "degraded", reason: "refusal", outcome: EMPTY },
      },
    ])("closeInterruptedTurnRows leaves $name on a paused turn as it is", async ({ verdict }) => {
      const { conv, turn } = await userTurn();
      assertKind(await claim(turn.id, 1, 1), "claimed");
      assertKind(await record(turn.id, 1, 1, verdict), "transitioned");
      await tx(async (trx) => {
        const locked = expectDefined(
          await turnStore.lockConversationForTurn(trx, conv.conversationId),
          "the conversation",
        );
        assertKind(
          await turnStore.pauseTurn(trx, locked, turn.id, { reason: "timed_out", generation: 1 }),
          "paused",
        );
      });
      await requestInterrupt(conv.conversationId, turn.id);

      expect(await closeInterrupted(turn.id, 19)).toEqual({
        kind: "closed",
        iterations: 0,
        toolCalls: 0,
      });
      const [listed] = await tx((trx) => store.listTurnIterations(trx, turn.id));
      expect(expectDefined(listed).iteration).toMatchObject({
        status: verdict.status,
        outcome: verdict.outcome,
      });
    });

    it("closeInterruptedTurnRows throws for a failed iteration under a held turn, which only Fail's close writes", async () => {
      const { conv, turn } = await userTurn();
      assertKind(await claim(turn.id, 1, 1), "claimed");
      await requestInterrupt(conv.conversationId, turn.id);
      // Past the store: no store write leaves a failed iteration under a held turn.
      await db.execute(
        sql`UPDATE turn_iterations SET status = 'failed' WHERE turn_id = ${turn.id} AND iteration = 1`,
      );

      await expect(closeInterrupted(turn.id, 9)).rejects.toThrow("failed on a held turn");
    });

    it("closeFailedTurnRows fails an interrupted iteration, keeping its fragment", async () => {
      const { conv, turn } = await userTurn();
      assertKind(await claim(turn.id, 1, 1), "claimed");
      await requestInterrupt(conv.conversationId, turn.id);
      assertKind(await fragment(turn.id, 1, 1), "transitioned");
      await releaseTurn(conv.conversationId, turn.id);

      expect(await tx((trx) => store.closeFailedTurnRows(trx, turn.id))).toEqual({
        kind: "closed",
        iterations: 1,
        toolCalls: 0,
      });
      const [listed] = await tx((trx) => store.listTurnIterations(trx, turn.id));
      expect(expectDefined(listed).iteration).toMatchObject({
        status: "failed",
        outcome: FRAGMENT,
      });
    });
  });

  describe("CHECKs and keys, written past the store", () => {
    const drainedJson = () => `'${JSON.stringify(drained([]))}'::jsonb`;
    const partialJson = `'${JSON.stringify({ kind: "partial", emitted: { text: "", toolUseIds: [] } })}'::jsonb`;

    async function iterationRow(turnId: string, columns: Record<string, string>) {
      const row: Record<string, string> = {
        turn_id: `'${turnId}'`,
        iteration: "1",
        lease: "1",
        status: "'open'",
        ...columns,
      };
      return failure(
        sql.raw(
          `INSERT INTO turn_iterations (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).join(", ")})`,
        ),
      );
    }

    async function toolRow(turnId: string, columns: Record<string, string>) {
      const row: Record<string, string> = {
        turn_id: `'${turnId}'`,
        iteration: "1",
        position: "0",
        lease: "1",
        tool_use_id: "'toolu_0'",
        tool_name: "'a'",
        status: "'started'",
        ...columns,
      };
      return failure(
        sql.raw(
          `INSERT INTO turn_tool_results (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).join(", ")})`,
        ),
      );
    }

    it.each([
      ["open with an outcome", { outcome: drainedJson() }],
      ["awaiting_tools with no outcome", { status: "'awaiting_tools'" }],
      ["completed with a partial outcome", { status: "'completed'", outcome: partialJson }],
      ["completed with an outcome of no kind", { status: "'completed'", outcome: "'{}'::jsonb" }],
      [
        "degraded refusal with a drained outcome",
        { status: "'degraded'", degrade_reason: "'refusal'", outcome: drainedJson() },
      ],
      [
        "degraded stuck_loop with a partial outcome",
        { status: "'degraded'", degrade_reason: "'stuck_loop'", outcome: partialJson },
      ],
      ["degraded with no outcome", { status: "'degraded'", degrade_reason: "'refusal'" }],
      ["failed with an outcome of no kind", { status: "'failed'", outcome: "'{}'::jsonb" }],
      ["failed with a JSON null outcome", { status: "'failed'", outcome: "'null'::jsonb" }],
      ["failed with an unknown kind", { status: "'failed'", outcome: `'{"kind":"other"}'::jsonb` }],
      ["interrupted with a drained outcome", { status: "'interrupted'", outcome: drainedJson() }],
      ["interrupted with no outcome", { status: "'interrupted'" }],
    ])("refuse an iteration %s", async (_, columns) => {
      const { turn } = await openTurn();

      expect(await iterationRow(turn.id, columns)).toEqual({
        code: "23514",
        constraint: "chk_turn_iterations_outcome",
      });
    });

    it("refuse a degrade reason outside degraded, a degraded row without one, and an apology outside degraded", async () => {
      const { turn } = await openTurn();

      expect(await iterationRow(turn.id, { degrade_reason: "'refusal'" })).toEqual({
        code: "23514",
        constraint: "chk_turn_iterations_degrade",
      });
      expect(await iterationRow(turn.id, { status: "'degraded'", outcome: partialJson })).toEqual({
        code: "23514",
        constraint: "chk_turn_iterations_degrade",
      });
      expect(
        await iterationRow(turn.id, {
          status: "'completed'",
          outcome: drainedJson(),
          apology: "'sorry'",
        }),
      ).toEqual({ code: "23514", constraint: "chk_turn_iterations_apology" });
      expect(await iterationRow(turn.id, { iteration: "0" })).toEqual({
        code: "23514",
        constraint: "chk_turn_iterations_iteration",
      });
      expect(await iterationRow(turn.id, { lease: "0" })).toEqual({
        code: "23514",
        constraint: "chk_turn_iterations_lease",
      });
    });

    it.each([
      ["open", { status: "'open'" }],
      ["awaiting_tools", { status: "'awaiting_tools'", outcome: drainedJson() }],
      ["completed", { status: "'completed'", outcome: drainedJson() }],
      [
        "degraded refusal, partial",
        {
          status: "'degraded'",
          degrade_reason: "'refusal'",
          outcome: partialJson,
          apology: "'sorry'",
        },
      ],
      [
        "degraded stuck_loop_cumulative, drained",
        { status: "'degraded'", degrade_reason: "'stuck_loop_cumulative'", outcome: drainedJson() },
      ],
      ["failed with no outcome", { status: "'failed'" }],
      ["failed with a drained outcome", { status: "'failed'", outcome: drainedJson() }],
      ["failed with a partial outcome", { status: "'failed'", outcome: partialJson }],
    ])("accept an iteration %s", async (_, columns) => {
      const { turn } = await openTurn();

      expect(await iterationRow(turn.id, columns)).toBeNull();
    });

    it("refuse a second row for one iteration, and an iteration of no turn", async () => {
      const { turn } = await openTurn();
      await iterationRow(turn.id, {});

      expect(await iterationRow(turn.id, {})).toEqual({
        code: "23505",
        constraint: "uq_turn_iterations_turn_iteration",
      });
      expect(await iterationRow(randomUUID(), {})).toEqual({
        code: "23503",
        constraint: "turn_iterations_turn_id_turns_id_fk",
      });
    });

    it.each([
      ["started with an outcome", { outcome: `'{"kind":"unknown"}'::jsonb` }],
      ["settled with no outcome", { status: "'settled'" }],
      [
        "settled synthetic",
        { status: "'settled'", outcome: `'{"kind":"synthetic","content":"x"}'::jsonb` },
      ],
      [
        "synthetic with a settled outcome",
        {
          status: "'synthetic'",
          synthetic_reason: "'call_cap'",
          outcome: `'{"kind":"ok","content":"x"}'::jsonb`,
        },
      ],
      ["synthetic with no outcome", { status: "'synthetic'", synthetic_reason: "'call_cap'" }],
    ])("refuse a tool call %s", async (_, columns) => {
      const { turn } = await openTurn();
      await iterationRow(turn.id, {});

      expect(await toolRow(turn.id, columns)).toEqual({
        code: "23514",
        constraint: "chk_turn_tool_results_outcome",
      });
    });

    it("refuse a synthetic reason outside synthetic, a synthetic row without one, and bad positions and leases", async () => {
      const { turn } = await openTurn();
      await iterationRow(turn.id, {});

      expect(await toolRow(turn.id, { synthetic_reason: "'call_cap'" })).toEqual({
        code: "23514",
        constraint: "chk_turn_tool_results_synthetic",
      });
      expect(
        await toolRow(turn.id, {
          status: "'synthetic'",
          outcome: `'{"kind":"synthetic","content":"x"}'::jsonb`,
        }),
      ).toEqual({ code: "23514", constraint: "chk_turn_tool_results_synthetic" });
      expect(await toolRow(turn.id, { position: "-1" })).toEqual({
        code: "23514",
        constraint: "chk_turn_tool_results_position",
      });
      expect(await toolRow(turn.id, { lease: "0" })).toEqual({
        code: "23514",
        constraint: "chk_turn_tool_results_lease",
      });
    });

    it.each([
      ["started", { status: "'started'" }],
      ["settled ok", { status: "'settled'", outcome: `'{"kind":"ok","content":"x"}'::jsonb` }],
      [
        "settled rejected",
        { status: "'settled'", outcome: `'{"kind":"rejected","message":"x"}'::jsonb` },
      ],
      [
        "settled error",
        { status: "'settled'", outcome: `'{"kind":"error","message":"x"}'::jsonb` },
      ],
      ["settled unknown", { status: "'settled'", outcome: `'{"kind":"unknown"}'::jsonb` }],
      [
        "synthetic",
        {
          status: "'synthetic'",
          synthetic_reason: "'not_started'",
          outcome: `'{"kind":"synthetic","content":"x"}'::jsonb`,
        },
      ],
    ])("accept a tool call %s", async (_, columns) => {
      const { turn } = await openTurn();
      await iterationRow(turn.id, {});

      expect(await toolRow(turn.id, columns)).toBeNull();
    });

    it("refuse a second row for one position, and a call of no iteration", async () => {
      const { turn } = await openTurn();
      await iterationRow(turn.id, {});
      await toolRow(turn.id, {});

      expect(await toolRow(turn.id, {})).toEqual({
        code: "23505",
        constraint: "uq_turn_tool_results_position",
      });
      expect(await toolRow(turn.id, { iteration: "2" })).toEqual({
        code: "23503",
        constraint: "fk_turn_tool_results_iteration",
      });
    });
  });
});
