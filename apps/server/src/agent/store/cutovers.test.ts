import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { DrizzleCutoverStore } from "./cutovers.js";
import { messages, orchestrationCutovers } from "./schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleCutoverStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const at = (iso: string) => new Date(iso);

async function seedActivity(args: { inboundAt: Date[]; messageAt: Date[] }): Promise<void> {
  const { conversationId, stamp } = await seedConversation(tx);
  await db.insert(inboundMessages).values(
    args.inboundAt.map((createdAt) => ({
      source: "scheduled" as const,
      batchStatus: "pending" as const,
      idempotencyKey: `task:${createdAt.toISOString()}`,
      conversationId,
      content: "fire",
      platformTs: createdAt,
      createdAt,
    })),
  );
  await db.insert(messages).values(
    args.messageAt.map((createdAt) => ({
      conversationId,
      role: "assistant" as const,
      content: "reply",
      lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
      outputTokens: 1,
      createdAt,
      ...stamp,
    })),
  );
}

describe("DrizzleCutoverStore", () => {
  describe("insertOrReadCutover", () => {
    it("inserts the row in rearming on a database that has none", async () => {
      const cutover = await tx((trx) => store.insertOrReadCutover(trx, "inngest_to_temporal"));

      expect(cutover.status).toBe("rearming");
      const rows = await db.select().from(orchestrationCutovers);
      expect(rows).toEqual([
        {
          id: cutover.id,
          kind: "inngest_to_temporal",
          status: "rearming",
          createdAt: cutover.createdAt,
        },
      ]);
    });

    it("reads the existing row on a second call, its id, created_at and status unchanged", async () => {
      const first = await tx((trx) => store.insertOrReadCutover(trx, "inngest_to_temporal"));
      const second = await tx((trx) => store.insertOrReadCutover(trx, "inngest_to_temporal"));

      expect(second).toEqual(first);
      expect(await db.select().from(orchestrationCutovers)).toHaveLength(1);
    });

    it("reads done once the row is done: the no-op SET writes no status", async () => {
      const first = await tx((trx) => store.insertOrReadCutover(trx, "inngest_to_temporal"));
      await tx((trx) => store.completeCutover(trx, first.id));

      const read = await tx((trx) => store.insertOrReadCutover(trx, "inngest_to_temporal"));

      expect(read).toEqual({ ...first, status: "done" });
    });

    it("lands concurrent calls on one row", async () => {
      const [a, b] = await Promise.all([
        tx((trx) => store.insertOrReadCutover(trx, "inngest_to_temporal")),
        tx((trx) => store.insertOrReadCutover(trx, "inngest_to_temporal")),
      ]);

      expect(a.id).toBe(b.id);
      expect(await db.select().from(orchestrationCutovers)).toHaveLength(1);
    });
  });

  describe("completeCutover", () => {
    it("moves a rearming row to done", async () => {
      const { id } = await tx((trx) => store.insertOrReadCutover(trx, "inngest_to_temporal"));

      expect(await tx((trx) => store.completeCutover(trx, id))).toEqual({ kind: "transitioned" });
      const [row] = await db.select().from(orchestrationCutovers);
      expect(row?.status).toBe("done");
    });

    it("is stale on a done row, naming the status it found", async () => {
      const { id } = await tx((trx) => store.insertOrReadCutover(trx, "inngest_to_temporal"));
      await tx((trx) => store.completeCutover(trx, id));

      expect(await tx((trx) => store.completeCutover(trx, id))).toEqual({
        kind: "stale",
        status: "done",
      });
    });
  });

  it("shareCutoverStatus reads the row's status", async () => {
    const { id } = await tx((trx) => store.insertOrReadCutover(trx, "inngest_to_temporal"));
    expect(await tx((trx) => store.shareCutoverStatus(trx, id))).toBe("rearming");
    await tx((trx) => store.completeCutover(trx, id));
    expect(await tx((trx) => store.shareCutoverStatus(trx, id))).toBe("done");
  });

  describe("findCutoverStop", () => {
    it("is null on a database with no inbound and no message", async () => {
      expect(await tx((trx) => store.findCutoverStop(trx, at("2026-12-08T12:00:00Z")))).toBeNull();
    });

    it("is the newest message when it is newer than every inbound", async () => {
      await seedActivity({
        inboundAt: [at("2026-12-08T10:00:00Z")],
        messageAt: [at("2026-12-08T09:00:00Z"), at("2026-12-08T10:30:00Z")],
      });

      expect(await tx((trx) => store.findCutoverStop(trx, at("2026-12-08T12:00:00Z")))).toEqual(
        at("2026-12-08T10:30:00Z"),
      );
    });

    it("is the newest inbound when it is newer than every message", async () => {
      await seedActivity({
        inboundAt: [at("2026-12-08T11:00:00Z")],
        messageAt: [at("2026-12-08T10:30:00Z")],
      });

      expect(await tx((trx) => store.findCutoverStop(trx, at("2026-12-08T12:00:00Z")))).toEqual(
        at("2026-12-08T11:00:00Z"),
      );
    });

    it("reads only rows strictly before the bound", async () => {
      await seedActivity({
        inboundAt: [at("2026-12-08T12:00:00Z"), at("2026-12-08T13:00:00Z")],
        messageAt: [at("2026-12-08T11:59:59.999Z"), at("2026-12-08T12:00:00Z")],
      });

      expect(await tx((trx) => store.findCutoverStop(trx, at("2026-12-08T12:00:00Z")))).toEqual(
        at("2026-12-08T11:59:59.999Z"),
      );
    });
  });
});
