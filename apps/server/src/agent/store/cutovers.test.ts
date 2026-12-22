import { randomUUID } from "node:crypto";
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
      const cutover = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));

      expect(cutover.status).toBe("rearming");
      const rows = await db.select().from(orchestrationCutovers);
      expect(rows).toEqual([
        {
          id: cutover.id,
          kind: "inngest_to_temporal",
          status: "rearming",
          namespaceId: "namespace-1",
          createdAt: cutover.createdAt,
        },
      ]);
    });

    it("reads the existing row on a second call, its id, created_at and status unchanged", async () => {
      const first = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));
      const second = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));

      expect(second).toEqual(first);
      expect(await db.select().from(orchestrationCutovers)).toHaveLength(1);
    });

    it("reads done once the row is done", async () => {
      const first = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));
      await tx((trx) => store.completeCutover(trx, first.id));

      const read = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));

      expect(read).toEqual({ ...first, status: "done" });
    });

    it("lands concurrent calls on one row", async () => {
      const [a, b] = await Promise.all([
        tx((trx) => store.insertOrReadCutover(trx, "namespace-1")),
        tx((trx) => store.insertOrReadCutover(trx, "namespace-1")),
      ]);

      expect(a.id).toBe(b.id);
      expect(await db.select().from(orchestrationCutovers)).toHaveLength(1);
    });
  });

  it("reads the current row for another namespace, and inserts none", async () => {
    const first = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));

    expect(await tx((trx) => store.insertOrReadCutover(trx, "namespace-2"))).toEqual(first);
    expect(await tx((trx) => store.findCutoverTo(trx, "namespace-2"))).toBeUndefined();
  });

  describe("a rebuild", () => {
    /** Supersede the current row and insert the next, as the command's transaction does. */
    const rebuildOnto = (namespaceId: string, from: "rearming" | "done", id: string) =>
      tx(async (trx) => {
        expect(await store.supersedeCutover(trx, id, from)).toEqual({ kind: "transitioned" });
        const next = await store.insertRebuild(trx, namespaceId);
        if (next === undefined) throw new Error("conflict");
        return next;
      });

    it.each(["rearming", "done"] as const)("replaces a %s row as the current one", async (from) => {
      const first = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));
      if (from === "done") await tx((trx) => store.completeCutover(trx, first.id));

      const next = await rebuildOnto("namespace-2", from, first.id);

      expect(next).toMatchObject({
        kind: "temporal_rebuild",
        status: "rearming",
        namespaceId: "namespace-2",
      });
      expect(await tx((trx) => store.findCurrentCutover(trx))).toEqual(next);
      expect(await tx((trx) => store.findCutoverTo(trx, "namespace-1"))).toEqual({
        ...first,
        status: "superseded",
      });
    });

    it("supersedes nothing when the row left the status it was read in", async () => {
      const { id } = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));

      expect(await tx((trx) => store.supersedeCutover(trx, id, "done"))).toEqual({
        kind: "stale",
        status: "rearming",
      });
    });

    it("leaves the old row current when a row names the namespace already", async () => {
      const first = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));
      const second = await rebuildOnto("namespace-2", "rearming", first.id);

      await expect(rebuildOnto("namespace-1", "rearming", second.id)).rejects.toThrow("conflict");

      expect(await tx((trx) => store.findCurrentCutover(trx))).toEqual(second);
    });

    it("inserts nothing beside a current row", async () => {
      const first = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));

      expect(await tx((trx) => store.insertRebuild(trx, "namespace-2"))).toBeUndefined();

      expect(await db.select().from(orchestrationCutovers)).toHaveLength(1);
      expect(await tx((trx) => store.findCurrentCutover(trx))).toEqual(first);
    });

    it("refuses to read a table whose rows are all superseded", async () => {
      const { id } = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));
      await tx((trx) => store.supersedeCutover(trx, id, "rearming"));

      await expect(tx((trx) => store.insertOrReadCutover(trx, "namespace-1"))).rejects.toThrow(
        "none current",
      );
    });
  });

  it("refuses a second move from Inngest and a second current row, whatever wrote them", async () => {
    const row = (kind: "inngest_to_temporal" | "temporal_rebuild", status: "superseded" | "done") =>
      db.insert(orchestrationCutovers).values({ kind, status, namespaceId: randomUUID() });
    await row("inngest_to_temporal", "superseded");
    await row("temporal_rebuild", "superseded");
    await row("temporal_rebuild", "done");

    await expect(row("inngest_to_temporal", "superseded")).rejects.toMatchObject({
      cause: { constraint: "uq_orchestration_cutovers_inngest" },
    });
    await expect(row("temporal_rebuild", "done")).rejects.toMatchObject({
      cause: { constraint: "uq_orchestration_cutovers_current" },
    });
  });

  describe("completeCutover", () => {
    it("moves a rearming row to done", async () => {
      const { id } = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));

      expect(await tx((trx) => store.completeCutover(trx, id))).toEqual({ kind: "transitioned" });
      const [row] = await db.select().from(orchestrationCutovers);
      expect(row?.status).toBe("done");
    });

    it("is stale on a done row, naming the status it found", async () => {
      const { id } = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));
      await tx((trx) => store.completeCutover(trx, id));

      expect(await tx((trx) => store.completeCutover(trx, id))).toEqual({
        kind: "stale",
        status: "done",
      });
    });
  });

  it("shareCutoverStatus reads the row's status", async () => {
    const { id } = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));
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
