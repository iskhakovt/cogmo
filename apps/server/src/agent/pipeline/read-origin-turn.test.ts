import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation, seedSession } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  admitScheduledTurn,
  completeWithReply,
  preparedTurn,
  readOpenTurn,
  turnPreparation,
} from "../../test/turn-preparation.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { type ReplyDeliveryStatus, replyDeliveries } from "../../transport/store/schema.js";
import { DrizzleAgentStore } from "../store/index.js";
import { readOriginTurn } from "./read-origin-turn.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();
const transport = new DrizzleTransportStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const read = (turnId: string) =>
  readOriginTurn({ runInTx: tx, turnStore: store, transportStore: transport }, { turnId });

async function seedOrigin() {
  const conv = await seedConversation(tx);
  const turnId = await admitScheduledTurn(db, tx, conv.conversationId, "start the pipeline");
  return { conv, turnId, turn: await readOpenTurn(tx, turnId) };
}

/** The origin completed, its reply's one delivery `status`. */
async function repliedWith(status: Extract<ReplyDeliveryStatus, "owed" | "delivered">) {
  const conv = await turnPreparation(tx);
  const { turnId } = await preparedTurn(db, tx, conv, "start the pipeline");
  const turn = await readOpenTurn(tx, turnId);
  const sessionId = await seedSession(tx, conv.conversationId);
  const replyMessageId = await completeWithReply(tx, conv, turnId, "started");
  await tx((trx) =>
    transport.insertReplyDeliveries(trx, {
      replyMessageId,
      ownerWorkflowId: turn.executionKey,
      deliveries: [{ sessionId, part: "text", status: "owed" }],
    }),
  );
  if (status !== "owed") await db.update(replyDeliveries).set({ status });
  return turnId;
}

describe("readOriginTurn", () => {
  it("waits for an open turn", async () => {
    expect(await read((await seedOrigin()).turnId)).toEqual({ kind: "waiting" });
  });

  it("waits for a paused turn", async () => {
    const { conv, turnId } = await seedOrigin();
    await tx(async (trx) =>
      store.pauseTurn(
        trx,
        expectDefined(await store.lockConversationForTurn(trx, conv.conversationId), "lock"),
        turnId,
        { reason: "provider_unavailable", generation: 1 },
      ),
    );
    expect(await read(turnId)).toEqual({ kind: "waiting" });
  });

  it("waits for a completed turn's reply to go out", async () => {
    expect(await read(await repliedWith("owed"))).toEqual({ kind: "waiting" });
  });

  it("is ready once the completed turn owes no delivery", async () => {
    expect(await read(await repliedWith("delivered"))).toEqual({ kind: "ready" });
  });

  it("is ready for a failed turn, which sends no reply", async () => {
    const { conv, turnId, turn } = await seedOrigin();
    await tx(async (trx) =>
      store.failTurn(
        trx,
        expectDefined(await store.lockConversationForTurn(trx, conv.conversationId), "lock"),
        turn.executionKey,
        "internal",
      ),
    );
    expect(await read(turnId)).toEqual({ kind: "ready" });
  });

  it("is ready for a turn that is gone", async () => {
    expect(await read(randomUUID())).toEqual({ kind: "ready" });
  });
});
