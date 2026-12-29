import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeReplyDeliveries } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { endedTurn } from "../../test/turn-ending.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { DrizzleAgentStore } from "../store/index.js";
import { type PersistTurnDeps, persistTurn } from "./persist-turn.js";
import type { ReplyTargetParts } from "./reply-deliveries.js";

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

const TARGETS: ReadonlyArray<ReplyTargetParts> = [
  { sessionId: "s1", parts: ["text", "voice"], batch: true },
  { sessionId: "s2", parts: ["text"], batch: true },
];

async function persistable() {
  const ended = await endedTurn(db, tx, [
    { frames: [{ type: "text_delta", text: "Done." }], stopReason: "end_turn" },
  ]);
  const deliveries = fakeReplyDeliveries();
  const deps: PersistTurnDeps = {
    runInTx: tx,
    agentStore: store,
    transportStore: {
      listRejectedAttachmentOriginals: (trx, ids) =>
        transport.listRejectedAttachmentOriginals(trx, ids),
      insertReplyDeliveries: deliveries.store.insertReplyDeliveries,
      listOwedReplyDeliveries: deliveries.store.listOwedReplyDeliveries,
    },
    attachmentReader: ended.prep.deps.attachmentReader,
    owedEvents: mock<PersistTurnDeps["owedEvents"]>(),
    stageRuns: mock<PersistTurnDeps["stageRuns"]>(),
    relay: mock<PersistTurnDeps["relay"]>(),
    deliveryRouter: { historyChanged: vi.fn() },
  };
  return { ...ended, deps, deliveries: deliveries.rows };
}

describe("persistTurn", () => {
  it("returns the reply's owed delivery ids in delivery order, on a replay too", async () => {
    const ended = await persistable();
    const args = {
      turnId: ended.turnId,
      targets: TARGETS,
      streamed: [{ sessionId: "s1", textCovered: true, mediaSent: [] }],
    };

    const first = await persistTurn(ended.deps, args);
    const replay = await persistTurn(ended.deps, args);

    const owed = ended.deliveries.filter(({ status }) => status === "owed");
    expect(owed.map(({ sessionId, part }) => [sessionId, part])).toEqual([
      ["s1", "voice"],
      ["s2", "text"],
    ]);
    expect(first).toEqual({
      kind: "persisted",
      replyMessageId: expectDefined(owed[0], "owed row").replyMessageId,
      owedDeliveryIds: [owed[1]?.id, owed[0]?.id],
      stage: null,
    });
    expect(replay).toEqual(first);
  });

  it("tells the router of the stored reply, on a replay too", async () => {
    const ended = await persistable();
    const { conversationId } = ended.prep;
    const args = { turnId: ended.turnId, targets: TARGETS, streamed: [] };

    await persistTurn(ended.deps, args);
    await persistTurn(ended.deps, args);

    expect(vi.mocked(ended.deps.deliveryRouter.historyChanged).mock.calls).toEqual([
      [conversationId],
      [conversationId],
    ]);
  });

  it("returns turn_failed and lists nothing for a turn that failed first", async () => {
    const ended = await persistable();
    await tx(async (trx) =>
      store.failTurn(
        trx,
        expectDefined(await store.lockConversationForTurn(trx, ended.prep.conversationId), "lock"),
        ended.turn.executionKey,
        "internal",
      ),
    );

    expect(
      await persistTurn(ended.deps, { turnId: ended.turnId, targets: TARGETS, streamed: [] }),
    ).toEqual({
      kind: "turn_failed",
    });
    expect(ended.deps.transportStore.listOwedReplyDeliveries).not.toHaveBeenCalled();
    expect(ended.deps.deliveryRouter.historyChanged).not.toHaveBeenCalled();
  });
});
