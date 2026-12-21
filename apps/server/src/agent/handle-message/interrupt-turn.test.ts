import { randomUUID } from "node:crypto";
import { and, asc, eq, gt } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transaction, Transactor } from "../../db/index.js";
import type { ContentFrame, Message } from "../../llm/types.js";
import { logger } from "../../logger.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { endedTurn, type ScriptStep } from "../../test/turn-ending.js";
import { admitScheduledTurn, completeWithReply } from "../../test/turn-preparation.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import type { AttachmentReader } from "../attachments/attachment-reader.js";
import { UNKNOWN_TOOL_RESULT } from "../loop/control.js";
import { DrizzleAgentStore } from "../store/index.js";
import {
  conversations,
  messages,
  turnIterations,
  turns,
  turnToolResults,
} from "../store/schema.js";
import { rowHeads } from "../transcript-head.js";
import { recordTurnUserMessage } from "../turn/record-turn-user-message.js";
import { type InterruptTurnDeps, interruptTurn } from "./interrupt-turn.js";
import { INTERRUPT_NOTICE_BLOCK } from "./replay-interrupted-turn.js";

/** The store with the message stamp read `S8`'s closing row copies. */
class StampedStore extends DrizzleAgentStore {
  async getMessageStamp(trx: Transaction, messageId: string) {
    const [row] = await trx
      .select({ profileId: messages.profileId, model: messages.model })
      .from(messages)
      .where(eq(messages.id, messageId));
    return row;
  }
}

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new StampedStore();
const owedEventStore = new DrizzleOwedEventStore();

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

const say = (text: string): ContentFrame => ({ type: "text_delta", text });
const TOOL_ROUND: ScriptStep = {
  frames: [say("Looking."), { type: "tool_start", id: "t1", name: "tool_a", input: { q: "x" } }],
  stopReason: "tool_use",
  results: ["ok"],
};
const REPLY: ScriptStep = { frames: [say("Done.")], stopReason: "end_turn" };
const CLOSING: Message = { role: "assistant", content: [INTERRUPT_NOTICE_BLOCK] };

function deps(attachmentReader: AttachmentReader = mock<AttachmentReader>()) {
  return {
    runInTx: tx,
    agentStore: store,
    transportStore: new DrizzleTransportStore(),
    attachmentReader,
    owedEvents: owedEventStore,
    relay: { wake: vi.fn(async () => undefined) },
  } satisfies InterruptTurnDeps;
}

/** Ask the turn to stop, as routing does; past the store, since the fixtures admit `scheduled` turns. */
async function request(turnId: string): Promise<void> {
  await db
    .update(turns)
    .set({ batchSource: "user", interruptWakeId: `inbound-ready-${randomUUID()}` })
    .where(eq(turns.id, turnId));
}

/**
 * A prepared turn whose loop ran `TOOL_ROUND` then `REPLY` live, its rows
 * kept through iteration `keep`, carrying a request.
 */
async function preparedTurn(keep: number) {
  const ended = await endedTurn(db, tx, [TOOL_ROUND, REPLY]);
  await db
    .delete(turnToolResults)
    .where(and(eq(turnToolResults.turnId, ended.turnId), gt(turnToolResults.iteration, keep)));
  await db
    .delete(turnIterations)
    .where(and(eq(turnIterations.turnId, ended.turnId), gt(turnIterations.iteration, keep)));
  await request(ended.turnId);
  const args = { conversationId: ended.prep.conversationId, turnId: ended.turnId, generation: 0 };
  return { ...ended, args, deps: deps(ended.prep.deps.attachmentReader) };
}

/** The rows after the turn's user row, in order. */
async function rowsAfter(conversationId: string, userMessageId: string) {
  return db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), gt(messages.id, userMessageId)))
    .orderBy(asc(messages.id));
}

async function readTurn(turnId: string) {
  return expectDefined(await tx((trx) => store.getTurn(trx, turnId)), "turn");
}

async function writeUserRow(conversationId: string, turnId: string): Promise<string> {
  const turn = await readTurn(turnId);
  const { profileId } = expectDefined(
    (await db.select().from(conversations).where(eq(conversations.id, conversationId)))[0],
    "conversation",
  );
  const recorded = await recordTurnUserMessage(
    { runInTx: tx, turnStore: store, transcriptStore: store },
    {
      conversationId,
      turnId,
      generation: turn.pauses,
      row: {
        profileId,
        model: "user-row-model",
        content: "question",
        lastInboundMessageId: expectDefined(turn.inboundIds[0], "inbound"),
      },
    },
  );
  return expectOk(recorded).userMessageId;
}

/** A requested turn with no user row, on a fresh conversation. */
async function bareTurn() {
  const conv = await seedConversation(tx);
  const turnId = await admitScheduledTurn(db, tx, conv.conversationId, "question");
  await request(turnId);
  return { conv, turnId, args: { conversationId: conv.conversationId, turnId, generation: 0 } };
}

describe("interruptTurn", () => {
  it("releases a turn stopped before its user row", async () => {
    const { turnId, args } = await bareTurn();
    const d = deps();

    expect(expectOk(await interruptTurn(d, args))).toEqual({ kind: "released" });
    expect(await readTurn(turnId)).toMatchObject({ status: "failed", failureKind: "released" });
    expect(d.relay.wake).toHaveBeenCalledTimes(1);
    expect(expectOk(await interruptTurn(deps(), args))).toEqual({ kind: "released" });
    expect(await db.select().from(owedEvents)).toHaveLength(1);
  });

  it("keeps the user row and the closing row of a prepared turn with no iteration", async () => {
    const turn = await preparedTurn(0);

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });

    const [closing, ...more] = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(more).toEqual([]);
    expect(closing).toMatchObject({
      role: "assistant",
      content: [INTERRUPT_NOTICE_BLOCK],
      profileId: turn.inputs.snapshot.profileId,
      model: turn.inputs.snapshot.model,
      transcriptHead: null,
    });
    expect(await readTurn(turn.turnId)).toMatchObject({
      status: "interrupted",
      replyMessageId: expectDefined(closing, "closing row").id,
    });
    expect(turn.deps.relay.wake).not.toHaveBeenCalled();
  });

  it("keeps a completed tool round and the closing row after it, each assistant row with its head", async () => {
    const turn = await preparedTurn(1);

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });

    const [round, results] = turn.result.newMessages;
    const kept = [expectDefined(round, "round"), expectDefined(results, "results"), CLOSING];
    const heads = rowHeads(
      { ...turn.result.requests, sent: turn.result.requests.sent.slice(0, 1) },
      kept,
      { historyStart: turn.view.historyStart, compacted: false },
    );
    const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(rows.map((r) => r.role)).toEqual(["assistant", "user", "assistant"]);
    expect(rows.at(-1)?.content).toEqual([INTERRUPT_NOTICE_BLOCK]);
    expect(rows.map((r) => r.transcriptHead)).toEqual(heads);
    expect(heads[2]).not.toBeNull();
  });

  it("makes the closing copy the second block of a stored fragment's row", async () => {
    const turn = await preparedTurn(1);
    const sent = expectDefined(turn.result.requests.sent[0], "first request");
    await tx(async (trx) => {
      const at = { turnId: turn.turnId, iteration: 2, lease: 1 };
      await store.claimIteration(trx, at);
      await store.recordInterruptedFragment(trx, {
        ...at,
        fragment: {
          kind: "partial",
          emitted: { text: "Half an ans", toolUseIds: [] },
          head: { length: sent.length + 2, digest: "a".repeat(64) },
        },
      });
    });

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });

    const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(rows).toHaveLength(3);
    expect(rows.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Half an ans" }, INTERRUPT_NOTICE_BLOCK],
      transcriptHead: expect.objectContaining({ length: sent.length + 3 }),
    });
  });

  it("closes an iteration no attempt acknowledged with an empty fragment, the closing row alone", async () => {
    const turn = await preparedTurn(1);
    await tx((trx) => store.claimIteration(trx, { turnId: turn.turnId, iteration: 2, lease: 1 }));

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });

    const iteration = await tx((trx) => store.getTurnIteration(trx, turn.turnId, 2));
    expect(iteration).toMatchObject({
      status: "interrupted",
      outcome: { kind: "partial", emitted: { text: "", toolUseIds: [] } },
    });
    const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(rows).toHaveLength(3);
    expect(rows.at(-1)?.content).toEqual([INTERRUPT_NOTICE_BLOCK]);
  });

  it("closes an awaiting tool round at the turn's generation, logging a run whose generation differs", async () => {
    const turn = await preparedTurn(1);
    const first = expectDefined(
      await tx((trx) => store.getTurnIteration(trx, turn.turnId, 1)),
      "iteration 1",
    );
    if (first.status !== "completed") throw new Error(`iteration 1 is ${first.status}`);
    const at = { turnId: turn.turnId, iteration: 2, lease: 1 };
    await tx(async (trx) => {
      await store.claimIteration(trx, at);
      await store.recordIterationOutcome(trx, {
        ...at,
        verdict: {
          status: "awaiting_tools",
          intercepted: [],
          outcome: {
            ...first.outcome,
            content: [
              { type: "tool_use", id: "t2", name: "tool_a", input: { q: "y" } },
              { type: "tool_use", id: "t3", name: "tool_a", input: { q: "z" } },
            ],
            head: { length: first.outcome.head.length + 2, digest: "b".repeat(64) },
          },
        },
      });
      await store.startToolCall(trx, { ...at, position: 0 });
    });
    // Past the store: the turn paused twice and resumed, which the run never saw.
    await db.update(turns).set({ pauses: 2 }).where(eq(turns.id, turn.turnId));
    const error = vi.spyOn(logger, "error");

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });

    expect(error).toHaveBeenCalledWith(
      { conversationId: turn.args.conversationId, turnId: turn.turnId, generation: 0, pauses: 2 },
      expect.any(String),
    );
    const results = await db
      .select()
      .from(turnToolResults)
      .where(and(eq(turnToolResults.turnId, turn.turnId), eq(turnToolResults.iteration, 2)))
      .orderBy(asc(turnToolResults.position));
    expect(results).toMatchObject([
      { position: 0, status: "settled", outcome: { kind: "unknown" }, lease: 1 },
      { position: 1, status: "synthetic", syntheticReason: "not_started", lease: 29 },
    ]);
    const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(rows.map((r) => r.role)).toEqual([
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(rows[3]?.content).toEqual([
      expect.objectContaining({ toolUseId: "t2", content: UNKNOWN_TOOL_RESULT }),
      expect.objectContaining({ toolUseId: "t3" }),
    ]);
  });

  it("returns interrupted on a replay, writing no second closing row", async () => {
    const turn = await preparedTurn(1);
    expectOk(await interruptTurn(turn.deps, turn.args));

    expect(expectOk(await interruptTurn(deps(), turn.args))).toEqual({ kind: "interrupted" });
    expect(await rowsAfter(turn.args.conversationId, turn.userMessageId)).toHaveLength(3);
  });

  it("returns terminal for a turn that completed first, writing nothing", async () => {
    const { conv, turnId, args } = await bareTurn();
    await writeUserRow(conv.conversationId, turnId);
    await completeWithReply(tx, conv, turnId, [{ type: "text", text: "Done." }]);

    expect(expectOk(await interruptTurn(deps(), args))).toEqual({
      kind: "terminal",
      status: "completed",
    });
    expect(await db.select().from(messages)).toHaveLength(2);
  });

  it("touches no cooldown the stopped turn probed", async () => {
    const turn = await preparedTurn(1);
    const cooldown = {
      lastErroredAt: "2026-10-01T08:00:00.000Z",
      cooldownSeconds: 60,
      consecutiveFailures: 1,
    };
    await db
      .update(conversations)
      .set({ cooldownState: cooldown })
      .where(eq(conversations.id, turn.args.conversationId));
    await db
      .update(turns)
      .set({ probedCooldownEpoch: cooldown.lastErroredAt })
      .where(eq(turns.id, turn.turnId));

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });
    const [conv] = await db
      .select({ cooldownState: conversations.cooldownState })
      .from(conversations)
      .where(eq(conversations.id, turn.args.conversationId));
    expect(conv).toEqual({ cooldownState: cooldown });
  });

  it("reads and builds again for a user row written after its read, keeping it", async () => {
    const { conv, turnId, args } = await bareTurn();
    let reads = 0;
    async function runInTx<T>(cb: (trx: Transaction) => Promise<T>): Promise<T> {
      const result = await tx(cb);
      // Between the first read and the exit's lock: a late attempt writes the user row.
      if (++reads === 1) await writeUserRow(conv.conversationId, turnId);
      return result;
    }
    const d = { ...deps(), runInTx };

    expect(expectOk(await interruptTurn(d, args))).toEqual({ kind: "interrupted" });
    expect(await readTurn(turnId)).toMatchObject({ status: "interrupted" });
    const [, closing] = await db.select().from(messages).orderBy(asc(messages.id));
    expect(closing).toMatchObject({ content: [INTERRUPT_NOTICE_BLOCK], model: "user-row-model" });
  });

  it("throws after three builds of a turn that moves under every read, writing nothing", async () => {
    const { conv, turnId, args } = await bareTurn();
    await writeUserRow(conv.conversationId, turnId);
    const real = store.getTurn.bind(store);
    const getTurn = vi.spyOn(store, "getTurn").mockImplementation(async (trx, id) => {
      const found = await real(trx, id);
      // Every read finds the turn without the user row the exit's lock finds.
      return found?.status === "open" ? { ...found, userMessageId: null } : found;
    });

    await expect(interruptTurn(deps(), args)).rejects.toThrow("moved under 3 builds");
    expect(getTurn).toHaveBeenCalledTimes(3);
    getTurn.mockRestore();
    expect(await readTurn(turnId)).toMatchObject({ status: "open" });
    expect(await db.select().from(messages)).toHaveLength(1);
  });
});
