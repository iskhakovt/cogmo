import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { err, ok } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { Dispatcher } from "../../temporal/flow/dispatcher.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import { cutoverAt, rebuildAt } from "../../test/handovers.js";
import { createTestDatabase } from "../../test/pglite.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { type AgentStore, DrizzleAgentStore } from "../store/index.js";
import { rearmInbound } from "./rearm-inbound.js";

const at = new Date("2026-12-08T12:00:00Z");

function setup(rows: ReadonlyArray<{ conversationId: string; inboundMessageId: string }>) {
  const agentStore = mock<Pick<AgentStore, "listNewestWaitingInbound">>();
  agentStore.listNewestWaitingInbound.mockResolvedValue(rows);
  const dispatcher = mock<Pick<Dispatcher, "emit">>();
  dispatcher.emit.mockResolvedValue(ok(undefined));
  const deps = { runInTx: fakeRunInTx, agentStore, dispatcher };
  return { deps, agentStore, dispatcher };
}

describe("rearmInbound", () => {
  it("re-arms nothing and reads nothing when nothing was written before the row", async () => {
    const { deps, agentStore, dispatcher } = setup([]);

    expect(await rearmInbound(deps, cutoverAt(at, null))).toEqual(ok(0));
    expect(agentStore.listNewestWaitingInbound).not.toHaveBeenCalled();
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("reads rows received within an hour before the stop", async () => {
    const { deps, agentStore } = setup([]);
    const stop = new Date("2026-12-08T11:30:00Z");

    await rearmInbound(deps, cutoverAt(at, stop));

    expect(agentStore.listNewestWaitingInbound).toHaveBeenCalledWith(expect.anything(), {
      after: new Date("2026-12-08T10:30:00Z"),
      before: at,
    });
  });

  it("caps the bound at 24 hours before the row when the stop is older than that less an hour", async () => {
    const { deps, agentStore } = setup([]);
    const stop = new Date("2026-12-07T12:30:00Z");

    await rearmInbound(deps, cutoverAt(at, stop));

    expect(agentStore.listNewestWaitingInbound).toHaveBeenCalledWith(expect.anything(), {
      after: new Date("2026-12-07T12:00:00Z"),
      before: at,
    });
  });

  it("reads the whole day before a rebuild, whenever the stop was", async () => {
    const { deps, agentStore } = setup([]);

    await rearmInbound(deps, rebuildAt(at));

    expect(agentStore.listNewestWaitingInbound).toHaveBeenCalledWith(expect.anything(), {
      after: new Date("2026-12-07T12:00:00Z"),
      before: at,
    });
  });

  it("emits inbound/arrived for each row, one dispatcher call per row, with the edge's id", async () => {
    const { deps, dispatcher } = setup([
      { conversationId: "conv-a", inboundMessageId: "in-1" },
      { conversationId: "conv-b", inboundMessageId: "in-2" },
    ]);

    expect(await rearmInbound(deps, cutoverAt(at, at))).toEqual(ok(2));
    expect(dispatcher.emit.mock.calls).toEqual([
      [
        [
          expect.objectContaining({
            name: "inbound/arrived",
            id: "inbound-arrived-in-1",
            data: { conversationId: "conv-a", inboundMessageId: "in-1" },
          }),
        ],
      ],
      [
        [
          expect.objectContaining({
            name: "inbound/arrived",
            id: "inbound-arrived-in-2",
            data: { conversationId: "conv-b", inboundMessageId: "in-2" },
          }),
        ],
      ],
    ]);
  });

  it("stops at the first refused emit and returns the dispatcher's error", async () => {
    const { deps, dispatcher } = setup([
      { conversationId: "conv-a", inboundMessageId: "in-1" },
      { conversationId: "conv-b", inboundMessageId: "in-2" },
    ]);
    const refusal = { kind: "invalid_event" as const, event: "inbound/arrived", issues: "bad" };
    dispatcher.emit.mockResolvedValueOnce(err(refusal));

    expect(await rearmInbound(deps, cutoverAt(at, at))).toEqual(err(refusal));
    expect(dispatcher.emit).toHaveBeenCalledTimes(1);
  });

  describe("over the store", () => {
    let db: Database;
    let tx: Transactor;
    let close: () => Promise<void>;

    beforeAll(async () => {
      ({ db, tx, close } = await createTestDatabase());
    });

    afterAll(async () => {
      await close();
    });

    it("re-arms each conversation's newest waiting row inside the bounds, with the same ids on a rerun", async () => {
      const store = new DrizzleAgentStore();
      const seeded = await seedConversation(tx);
      const newConversation = async () =>
        (
          await tx((trx) =>
            store.createConversation(trx, {
              userId: seeded.userId,
              profileId: seeded.profileId,
              isPrivate: true,
            }),
          )
        ).id;
      const stop = new Date("2026-12-08T11:30:00Z");
      const bound = new Date(stop.getTime() - 60 * 60 * 1000);
      const inboundAt = async (conversationId: string, createdAt: Date) => {
        const [row] = await db
          .insert(inboundMessages)
          .values({
            source: "scheduled",
            batchStatus: "pending",
            idempotencyKey: `scheduled:${randomUUID()}`,
            conversationId,
            content: "prompt",
            platformTs: createdAt,
          })
          .returning({ id: inboundMessages.id });
        if (row === undefined) throw new Error("no inbound row");
        await db.update(inboundMessages).set({ createdAt }).where(eq(inboundMessages.id, row.id));
        return row.id;
      };
      const atStop = await inboundAt(seeded.conversationId, stop);
      await inboundAt(await newConversation(), bound);
      const inside = await inboundAt(await newConversation(), new Date(bound.getTime() + 1));
      // At the cutover row's time: outside the window, so it re-arms nothing.
      await inboundAt(await newConversation(), at);
      const dispatcher = mock<Pick<Dispatcher, "emit">>();
      dispatcher.emit.mockResolvedValue(ok(undefined));
      const deps = { runInTx: tx, agentStore: store, dispatcher };

      await rearmInbound(deps, cutoverAt(at, stop));
      await rearmInbound(deps, cutoverAt(at, stop));

      const ids = dispatcher.emit.mock.calls.map(([events]) => events.map((event) => event.id));
      const once = [atStop, inside].sort().map((id) => [`inbound-arrived-${id}`]);
      expect(ids).toEqual([...once, ...once]);
    });
  });
});
