import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import {
  type InboundContent,
  renderInboundText,
} from "../../agent/conversation/inbound-content.js";
import { DrizzleAgentStore } from "../../agent/store/index.js";
import type { StoredContent } from "../../agent/stored-content.js";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation as seedStampedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { NormalizedImageResult } from "../attachment-original.js";
import { DrizzleTransportStore } from "./index.js";
import {
  type AttachmentRejection,
  attachmentOriginals,
  boundaryPending,
  channelSessions,
  channels,
  inboundMessages as inboundMessagesTable,
  replyDeliveries,
  userIdentities,
} from "./schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleTransportStore;
let agentStore: DrizzleAgentStore;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleTransportStore();
  agentStore = new DrizzleAgentStore();
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

// --- Helpers ---

async function seedChannel(type = "direct"): Promise<string> {
  return (
    await tx((trx) => store.createChannel(trx, { type, credentials: {}, identityMode: "fixed" }))
  ).id;
}

let profileNameCounter = 0;
async function seedConversation(): Promise<{
  userId: string;
  profileId: string;
  conversationId: string;
}> {
  const userId = (await tx((trx) => agentStore.createUser(trx))).id;
  profileNameCounter += 1;
  const profileId = (
    await tx((trx) =>
      agentStore
        .createProfile(trx, {
          userId: null,
          name: `test-${profileNameCounter}`,
          basePrompt: "prompt",
          model: "model",
          toolSet: [],
        })
        .then(expectOk),
    )
  ).id;
  const conversationId = (
    await tx((trx) => agentStore.createConversation(trx, { userId, profileId, isPrivate: true }))
  ).id;
  return { userId, profileId, conversationId };
}

async function seedSession(
  channelId: string,
  conversationId: string,
  platformAddress = "addr-1",
): Promise<string> {
  return (
    await tx((trx) =>
      store.swapSession(trx, channelId, platformAddress, { conversationId, receive: "routed" }),
    )
  ).session.id;
}

async function activeSessionIds(channelId: string, platformAddress: string): Promise<string[]> {
  const rows = await db
    .select({ id: channelSessions.id })
    .from(channelSessions)
    .where(
      and(
        eq(channelSessions.channelId, channelId),
        eq(channelSessions.platformAddress, platformAddress),
        eq(channelSessions.status, "active"),
      ),
    );
  return rows.map((row) => row.id);
}

// --- Tests ---

describe("DrizzleTransportStore", () => {
  describe("channels", () => {
    it("creates and lists channels", async () => {
      await seedChannel("direct");
      await seedChannel("telegram");

      const all = await tx((trx) => store.getAllChannels(trx));
      expect(all).toHaveLength(2);
      expect(all.map((c) => c.type).sort()).toEqual(["direct", "telegram"]);
    });

    it("finds channel by type", async () => {
      await seedChannel("direct");

      const found = await tx((trx) => store.getChannelByType(trx, "direct"));
      expect(found).toBeDefined();
      expect(found?.identityMode).toBe("fixed");
    });

    it("returns null for unknown channel type", async () => {
      expect(await tx((trx) => store.getChannelByType(trx, "nonexistent"))).toBeUndefined();
    });

    it("reads a channel's identity mode by id, and undefined for an id with no row", async () => {
      const { id } = await tx((trx) =>
        store.createChannel(trx, { type: "telegram", credentials: {}, identityMode: "mapped" }),
      );

      expect(await tx((trx) => store.getChannelIdentityMode(trx, id))).toBe("mapped");
      expect(
        await tx((trx) =>
          store.getChannelIdentityMode(trx, "00000000-0000-7000-8000-000000000000"),
        ),
      ).toBeUndefined();
    });

    it("getChannelByType stays on the oldest channel of a type after it is updated", async () => {
      const telegram = () =>
        tx((trx) =>
          store.createChannel(trx, { type: "telegram", credentials: {}, identityMode: "mapped" }),
        );
      const { id: oldest } = await telegram();
      await telegram();
      // Adversarial setup: an in-place UPDATE writes a new row version after the
      // second channel's.
      await db.execute(sql`UPDATE channels SET identity_mode = identity_mode WHERE id = ${oldest}`);

      expect((await tx((trx) => store.getChannelByType(trx, "telegram")))?.id).toBe(oldest);
    });

    it("insertOrRecoverFixedChannel recovers the stored channel for a repeated type", async () => {
      const first = await tx((trx) => store.insertOrRecoverFixedChannel(trx, "web"));
      const second = await tx((trx) => store.insertOrRecoverFixedChannel(trx, "web"));

      expect(first.kind).toBe("new");
      expect(second).toEqual({ kind: "recovered", id: first.id });
      const channel = await tx((trx) => store.getChannelByType(trx, "web"));
      expect(channel).toEqual({ id: first.id, identityMode: "fixed", credentials: {} });
    });

    it("keys only fixed channels on their type", async () => {
      const mapped = () =>
        tx((trx) =>
          store.createChannel(trx, { type: "web", credentials: {}, identityMode: "mapped" }),
        );
      await mapped();
      await mapped();

      const fixed = await tx((trx) => store.insertOrRecoverFixedChannel(trx, "web"));
      expect(fixed.kind).toBe("new");
      await expect(seedChannel("web")).rejects.toThrow();
    });

    it("refuses an identity mode other than fixed, mapped or create", async () => {
      // Adversarial setup: past the store, whose types admit only the three modes.
      await expect(
        db.execute(sql`
          INSERT INTO channels (type, credentials, identity_mode) VALUES ('web', '{}', 'shared')
        `),
      ).rejects.toMatchObject({
        cause: {
          message: expect.stringMatching(/invalid input value for enum channel_identity_mode/),
        },
      });
    });
  });

  describe("sessions", () => {
    it("creates and resolves a session", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId, "user-123");

      const session = await tx((trx) => store.resolveSession(trx, channelId, "user-123"));
      expect(session).toEqual({
        id: sessionId,
        channelId,
        platformAddress: "user-123",
        conversationId,
        status: "active",
        receive: "routed",
        openedAt: expect.any(Date),
      });
    });

    it("resolveSession ignores closed sessions", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId, "user-123");

      await tx((trx) => store.closeSession(trx, sessionId));

      expect(await tx((trx) => store.resolveSession(trx, channelId, "user-123"))).toBeUndefined();
    });

    it("getSession returns by ID", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId);

      const session = await tx((trx) => store.getSession(trx, sessionId));
      expect(session?.id).toBe(sessionId);
      expect(session?.status).toBe("active");
    });

    it("closeSession sets status to closed", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId);

      await tx((trx) => store.closeSession(trx, sessionId));

      const session = await tx((trx) => store.getSession(trx, sessionId));
      expect(session?.status).toBe("closed");
    });

    it("getActiveSessionsForConversation returns active sessions", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();

      const id1 = await seedSession(channelId, conversationId, "addr-1");
      await seedSession(channelId, conversationId, "addr-2");

      // Close one
      await tx((trx) => store.closeSession(trx, id1));

      const active = await tx((trx) => store.getActiveSessionsForConversation(trx, conversationId));
      expect(active).toHaveLength(1);
      expect(active[0]?.platformAddress).toBe("addr-2");
    });

    it("the active-address key is per channel: two channels may hold the same address", async () => {
      const channelA = await seedChannel("direct");
      const channelB = await seedChannel("telegram");
      const { conversationId } = await seedConversation();

      await seedSession(channelA, conversationId, "shared-addr");
      const onB = await tx((trx) =>
        store.swapSession(trx, channelB, "shared-addr", { conversationId, receive: "routed" }),
      );

      expect(onB.closedIds).toEqual([]);
      expect(await activeSessionIds(channelA, "shared-addr")).toHaveLength(1);
      expect(await activeSessionIds(channelB, "shared-addr")).toEqual([onB.session.id]);
    });

    it("closeSession is a conditional transition: closed, then stale, and not_found for an unknown id", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId);

      expect(await tx((trx) => store.closeSession(trx, sessionId))).toEqual({ kind: "closed" });
      expect(await tx((trx) => store.closeSession(trx, sessionId))).toEqual({
        kind: "stale",
        status: "closed",
      });
      expect(
        await tx((trx) => store.closeSession(trx, "00000000-0000-7000-8000-000000000000")),
      ).toEqual({ kind: "not_found" });
    });

    it("closeActiveSession closes the address's active row in one statement, then finds none", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId, "addr-end");
      const other = await seedSession(channelId, conversationId, "addr-other");

      expect(await tx((trx) => store.closeActiveSession(trx, channelId, "addr-end"))).toEqual({
        kind: "closed",
        sessionId,
      });
      expect(await tx((trx) => store.closeActiveSession(trx, channelId, "addr-end"))).toEqual({
        kind: "none",
      });
      expect((await tx((trx) => store.getSession(trx, other)))?.status).toBe("active");
    });

    it("lockSession reads the row whatever its status, and undefined for an unknown id", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId, "addr-lock");

      expect(await tx((trx) => store.lockSession(trx, sessionId))).toMatchObject({
        id: sessionId,
        status: "active",
      });
      await tx((trx) => store.closeSession(trx, sessionId));
      expect(await tx((trx) => store.lockSession(trx, sessionId))).toMatchObject({
        id: sessionId,
        status: "closed",
      });
      expect(
        await tx((trx) => store.lockSession(trx, "00000000-0000-7000-8000-000000000000")),
      ).toBeUndefined();
    });

    it("a closed session frees the address: the next swap closes nothing and opens a new row", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const { conversationId: conv2 } = await seedConversation();
      const first = await seedSession(channelId, conversationId, "addr-rotate");
      await tx((trx) => store.closeSession(trx, first));

      const second = await tx((trx) =>
        store.swapSession(trx, channelId, "addr-rotate", {
          conversationId: conv2,
          receive: "routed",
        }),
      );

      expect(second.closedIds).toEqual([]);
      expect(second.session.id).not.toBe(first);
      expect(await activeSessionIds(channelId, "addr-rotate")).toEqual([second.session.id]);
    });

    it("swapSession closes all prior active sessions on (channelId, platformAddress) and opens a new one", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const { conversationId: conv2 } = await seedConversation();
      const oldId = await seedSession(channelId, conversationId, "addr-swap");

      const {
        session: { id: newId },
        closedIds,
      } = await tx((trx) =>
        store.swapSession(trx, channelId, "addr-swap", {
          conversationId: conv2,
          receive: "routed",
        }),
      );

      expect(closedIds).toEqual([oldId]);
      expect(newId).not.toBe(oldId);
      expect(await activeSessionIds(channelId, "addr-swap")).toEqual([newId]);
      expect((await tx((trx) => store.getSession(trx, oldId)))?.status).toBe("closed");
      expect((await tx((trx) => store.getSession(trx, newId)))?.status).toBe("active");
      // resolveSession returns the new one (most recent)
      expect((await tx((trx) => store.resolveSession(trx, channelId, "addr-swap")))?.id).toBe(
        newId,
      );
    });

    it("swapSession works when no prior session exists on the address", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();

      const {
        session: { id },
        closedIds,
      } = await tx((trx) =>
        store.swapSession(trx, channelId, "fresh-addr", {
          conversationId,
          receive: "routed",
        }),
      );

      expect(closedIds).toEqual([]);
      expect((await tx((trx) => store.getSession(trx, id)))?.status).toBe("active");
      expect((await tx((trx) => store.resolveSession(trx, channelId, "fresh-addr")))?.id).toBe(id);
    });

    it("swapSession does not touch sessions on other addresses", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const otherId = await seedSession(channelId, conversationId, "other-addr");

      await tx((trx) =>
        store.swapSession(trx, channelId, "addr-a", {
          conversationId,
          receive: "routed",
        }),
      );

      expect((await tx((trx) => store.getSession(trx, otherId)))?.status).toBe("active");
    });
  });

  describe("inbound messages", () => {
    it("persists and retrieves inbound messages", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId);

      const { id } = await tx((trx) =>
        store.persistInbound(trx, {
          channelSessionId: sessionId,
          conversationId,
          content: "Hello",
          platformTs: new Date("2026-01-01T12:00:00Z"),
          source: "user",
        }),
      );

      const rows = await db
        .select({
          id: inboundMessagesTable.id,
          content: inboundMessagesTable.content,
          source: inboundMessagesTable.source,
        })
        .from(inboundMessagesTable)
        .where(eq(inboundMessagesTable.conversationId, conversationId));
      expect(rows).toEqual([{ id, content: "Hello", source: "user" }]);
    });

    it("writes a stage's prompt once per key, and keeps its first content", async () => {
      const { conversationId } = await seedConversation();
      const insert = (content: string) =>
        tx((trx) =>
          store.insertKeyedPipelineInbound(trx, {
            conversationId,
            content,
            platformTs: new Date("2026-01-01T12:00:00Z"),
            idempotencyKey: "pipeline:run-1:draft:0",
          }),
        );

      const first = await insert("the prompt");
      const again = await insert("another prompt");

      expect([first.inserted, again.inserted]).toEqual([true, false]);
      expect(again.id).toBe(first.id);
      const rows = await db
        .select({
          id: inboundMessagesTable.id,
          content: inboundMessagesTable.content,
          source: inboundMessagesTable.source,
          batchStatus: inboundMessagesTable.batchStatus,
        })
        .from(inboundMessagesTable);
      expect(rows).toEqual([
        { id: first.id, content: "the prompt", source: "pipeline", batchStatus: "exempt" },
      ]);
    });

    it("rejects a malformed block at the content column", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId);
      // A document with no path, data or bytes: the shape the schema's refine refuses.
      const malformed = [
        { type: "document", mediaType: "application/pdf", name: "x.pdf" },
      ] as unknown as InboundContent;

      await expect(
        tx((trx) =>
          store.persistInbound(trx, {
            channelSessionId: sessionId,
            conversationId,
            content: malformed,
            platformTs: new Date("2026-01-01T12:00:00Z"),
            source: "user",
          }),
        ),
      ).rejects.toThrow(ZodError);
    });

    it("persists a scheduled inbound and finds it by idempotencyKey", async () => {
      const { conversationId } = await seedConversation();

      const { id } = await tx((trx) =>
        store.persistInbound(trx, {
          source: "scheduled",
          idempotencyKey: "task-1:2026-05-14T09:00:00.000Z",
          conversationId,
          content: "morning briefing",
          platformTs: new Date("2026-05-14T09:00:00.000Z"),
        }),
      );

      const found = await tx((trx) =>
        store.findInboundByIdempotencyKey(trx, "task-1:2026-05-14T09:00:00.000Z"),
      );
      expect(found).toEqual({ id, conversationId });

      const missing = await tx((trx) =>
        store.findInboundByIdempotencyKey(trx, "task-1:2026-05-14T10:00:00.000Z"),
      );
      expect(missing).toBeUndefined();
    });

    it("rejects a second scheduled inbound with the same idempotencyKey", async () => {
      // The partial unique index is the DB-level safety net against a
      // concurrent retry that slips past `findInboundByIdempotencyKey`.
      const { conversationId } = await seedConversation();
      const insert = (key: string) =>
        tx((trx) =>
          store.persistInbound(trx, {
            source: "scheduled",
            idempotencyKey: key,
            conversationId,
            content: "ping",
            platformTs: new Date(),
          }),
        );

      await insert("task-1:2026-05-14T09:00:00.000Z");
      await expect(insert("task-1:2026-05-14T09:00:00.000Z")).rejects.toThrow();
    });

    it("rejects a scheduled inbound without a idempotencyKey at the DB constraint", async () => {
      // Type narrowing prevents a TS caller from constructing this shape,
      // but the check constraint must also catch raw inserts (migrations,
      // adhoc psql, future store changes).
      const { conversationId } = await seedConversation();
      await expect(
        tx(async (trx) => {
          await trx.insert(inboundMessagesTable).values({
            source: "scheduled",
            batchStatus: "pending",
            conversationId,
            content: "ping",
            platformTs: new Date(),
          });
        }),
      ).rejects.toThrow();
    });

    it("persists a pipeline-stage inbound keyed on the stage cursor", async () => {
      const { conversationId } = await seedConversation();
      const key = "pipeline:019d0000-0000-7000-8000-0000000000aa:gather-context:0";

      const { id } = await tx((trx) =>
        store.persistInbound(trx, {
          source: "pipeline",
          idempotencyKey: key,
          conversationId,
          content: "stage prompt",
          platformTs: new Date("2026-09-12T09:00:00.000Z"),
        }),
      );

      expect(await tx((trx) => store.findInboundByIdempotencyKey(trx, key))).toEqual({
        id,
        conversationId,
      });
    });

    it("writes a chat inbound pending with no turn, and a pipeline-stage inbound exempt", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId, "addr-1");
      const user = await tx((trx) =>
        store.persistInbound(trx, {
          source: "user",
          channelSessionId: sessionId,
          conversationId,
          content: "hello",
          platformTs: new Date(),
        }),
      );
      const fire = await tx((trx) =>
        store.persistInbound(trx, {
          source: "scheduled",
          idempotencyKey: "task-1:2026-09-12T09:00:00.000Z",
          conversationId,
          content: "briefing",
          platformTs: new Date(),
        }),
      );
      const stage = await tx((trx) =>
        store.persistInbound(trx, {
          source: "pipeline",
          idempotencyKey: "pipeline:run-1:draft:0",
          conversationId,
          content: "stage prompt",
          platformTs: new Date(),
        }),
      );

      const rows = await db
        .select({
          id: inboundMessagesTable.id,
          batchStatus: inboundMessagesTable.batchStatus,
          turnId: inboundMessagesTable.turnId,
        })
        .from(inboundMessagesTable)
        .where(eq(inboundMessagesTable.conversationId, conversationId))
        .orderBy(inboundMessagesTable.id);
      expect(rows).toEqual([
        { id: user.id, batchStatus: "pending", turnId: null },
        { id: fire.id, batchStatus: "pending", turnId: null },
        { id: stage.id, batchStatus: "exempt", turnId: null },
      ]);
    });

    it("getNewestInboundId returns the conversation's newest chat inbound", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const { conversationId: otherConversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId, "addr-1");
      expect(await tx((trx) => store.getNewestInboundId(trx, conversationId))).toBeNull();

      const persistUser = (conversation: string, content: string) =>
        tx((trx) =>
          store.persistInbound(trx, {
            source: "user",
            channelSessionId: sessionId,
            conversationId: conversation,
            content,
            platformTs: new Date(),
          }),
        );
      await persistUser(conversationId, "first");
      // UUIDv7 is time-ordered per millisecond — ensure distinct timestamps
      await new Promise((r) => setTimeout(r, 2));
      const newest = await persistUser(conversationId, "second");
      await new Promise((r) => setTimeout(r, 2));
      await persistUser(otherConversationId, "elsewhere");
      await tx((trx) =>
        store.persistInbound(trx, {
          source: "pipeline",
          idempotencyKey: "pipeline:run-1:draft:0",
          conversationId,
          content: "stage prompt",
          platformTs: new Date(),
        }),
      );

      expect(await tx((trx) => store.getNewestInboundId(trx, conversationId))).toBe(newest.id);
    });

    it("rejects a pipeline inbound without a key at the DB constraint", async () => {
      const { conversationId } = await seedConversation();
      await expect(
        tx(async (trx) => {
          await trx.insert(inboundMessagesTable).values({
            source: "pipeline",
            batchStatus: "exempt",
            conversationId,
            content: "stage prompt",
            platformTs: new Date(),
          });
        }),
      ).rejects.toThrow();
    });
  });

  describe("listTurnChats", () => {
    it("lists the chat of each message the turn took, newest first", async () => {
      const { conversationId } = await seedStampedConversation(tx);
      const sent = async (
        type: string,
        identityMode: "fixed" | "mapped",
        platformAddress: string,
      ) =>
        tx(async (trx) => {
          const channel = await store.createChannel(trx, { type, credentials: {}, identityMode });
          const { session } = await store.swapSession(trx, channel.id, platformAddress, {
            conversationId,
            receive: "routed",
          });
          const inbound = await store.persistInbound(trx, {
            source: "user",
            channelSessionId: session.id,
            conversationId,
            content: "hello",
            platformTs: new Date(),
          });
          return inbound.id;
        });
      const inboundIds = [
        await sent("telegram", "mapped", "42"),
        await sent("web", "fixed", "browser"),
      ];
      const turn = await tx(async (trx) => {
        const locked = await agentStore.lockConversationForTurn(trx, conversationId);
        return agentStore.admitTurn(trx, expectDefined(locked, "conversation"), {
          executionKey: "turn:1",
          batchSource: "user",
          inboundIds,
          deferredIds: [],
          probedCooldownEpoch: null,
        });
      });
      await sent("telegram", "mapped", "43");

      expect(await tx((trx) => store.listTurnChats(trx, turn.id))).toEqual([
        { channelType: "web", platformAddress: "browser", identityMode: "fixed" },
        { channelType: "telegram", platformAddress: "42", identityMode: "mapped" },
      ]);
    });
  });

  describe("getSourceSessions", () => {
    it("returns the sessions that sent the named inbound rows", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId, "addr-1");

      const { id: inboundId } = await tx((trx) =>
        store.persistInbound(trx, {
          channelSessionId: sessionId,
          conversationId,
          content: "hello",
          platformTs: new Date(),
          source: "user",
        }),
      );

      const result = await tx((trx) =>
        store.getSourceSessions(trx, { conversationId, inboundIds: [inboundId] }),
      );
      expect(result).toHaveLength(1);
      expect(result[0]?.id).toBe(sessionId);
    });

    it("excludes sessions with receive='none'", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();

      const { channelSessions: csTable } = await import("./schema.js");
      const [mutedSession] = await db
        .insert(csTable)
        .values({
          channelId,
          platformAddress: "muted-addr",
          conversationId,
          status: "active",
          receive: "none",
        })
        .returning({ id: csTable.id });

      const { id: inboundId } = await tx((trx) =>
        store.persistInbound(trx, {
          channelSessionId: mutedSession!.id,
          conversationId,
          content: "hello",
          platformTs: new Date(),
          source: "user",
        }),
      );

      const result = await tx((trx) =>
        store.getSourceSessions(trx, { conversationId, inboundIds: [inboundId] }),
      );
      expect(result).toHaveLength(0);
    });

    it("excludes closed sessions", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId);

      const { id: inboundId } = await tx((trx) =>
        store.persistInbound(trx, {
          channelSessionId: sessionId,
          conversationId,
          content: "hello",
          platformTs: new Date(),
          source: "user",
        }),
      );

      await tx((trx) => store.closeSession(trx, sessionId));

      const result = await tx((trx) =>
        store.getSourceSessions(trx, { conversationId, inboundIds: [inboundId] }),
      );
      expect(result).toHaveLength(0);
    });

    it("reads only the named rows, whatever their order", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const s1 = await seedSession(channelId, conversationId, "addr-1");
      const s2 = await seedSession(channelId, conversationId, "addr-2");

      const { id: firstInbound } = await tx((trx) =>
        store.persistInbound(trx, {
          channelSessionId: s1,
          conversationId,
          content: "first",
          platformTs: new Date(),
          source: "user",
        }),
      );
      await new Promise((r) => setTimeout(r, 2));
      const { id: secondInbound } = await tx((trx) =>
        store.persistInbound(trx, {
          channelSessionId: s2,
          conversationId,
          content: "second",
          platformTs: new Date(),
          source: "user",
        }),
      );

      // Only the named rows' sessions: s2's message, not s1's below it.
      const result = await tx((trx) =>
        store.getSourceSessions(trx, { conversationId, inboundIds: [secondInbound] }),
      );
      expect(firstInbound < secondInbound).toBe(true);
      expect(result).toHaveLength(1);
      expect(result[0]?.platformAddress).toBe("addr-2");
    });

    it("returns distinct sessions when one session has multiple messages", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId);

      await tx((trx) =>
        store.persistInbound(trx, {
          channelSessionId: sessionId,
          conversationId,
          content: "first",
          platformTs: new Date(),
          source: "user",
        }),
      );
      await new Promise((r) => setTimeout(r, 2));
      const { id: lastInbound } = await tx((trx) =>
        store.persistInbound(trx, {
          channelSessionId: sessionId,
          conversationId,
          content: "second",
          platformTs: new Date(),
          source: "user",
        }),
      );

      const result = await tx((trx) =>
        store.getSourceSessions(trx, { conversationId, inboundIds: [lastInbound] }),
      );
      expect(result).toHaveLength(1);
    });
  });

  describe("getReceiveAllSessions", () => {
    it("returns only receive='all' sessions", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();

      // Routed session — should NOT appear
      await seedSession(channelId, conversationId, "addr-routed");

      // All session — should appear
      const { channelSessions: csTable } = await import("./schema.js");
      const [allSession] = await db
        .insert(csTable)
        .values({
          channelId,
          platformAddress: "addr-all",
          conversationId,
          status: "active",
          receive: "all",
        })
        .returning({ id: csTable.id });

      // A Telegram group's — should NOT appear
      await db.insert(csTable).values({
        channelId: await seedChannel("telegram"),
        platformAddress: "-100",
        conversationId,
        status: "active",
        receive: "all",
      });

      const result = await tx((trx) => store.getReceiveAllSessions(trx, conversationId));
      expect(result).toHaveLength(1);
      expect(result[0]?.id).toBe(allSession!.id);
    });
  });

  describe("identity resolution", () => {
    it("resolves wildcard identity", async () => {
      const userId = (await tx((trx) => agentStore.createUser(trx))).id;
      const channelId = await seedChannel();

      await tx((trx) => store.createWildcardIdentity(trx, { userId, channelId }));

      const resolved = await tx((trx) => store.resolveUser(trx, channelId, "any-handle"));
      expect(resolved?.userId).toBe(userId);
    });

    it("resolves exact handle match", async () => {
      const userId = (await tx((trx) => agentStore.createUser(trx))).id;
      const channelId = await seedChannel();

      // Insert exact identity via raw db (store only exposes wildcard creation)
      const { userIdentities } = await import("./schema.js");
      await db.insert(userIdentities).values({
        userId,
        channelId,
        platformHandle: "alice",
        isWildcard: false,
        autoCreated: false,
      });

      const resolved = await tx((trx) => store.resolveUser(trx, channelId, "alice"));
      expect(resolved?.userId).toBe(userId);
    });

    it("prefers wildcard over exact match", async () => {
      const wildcardUser = (await tx((trx) => agentStore.createUser(trx))).id;
      const exactUser = (await tx((trx) => agentStore.createUser(trx))).id;
      const channelId = await seedChannel();

      await tx((trx) => store.createWildcardIdentity(trx, { userId: wildcardUser, channelId }));

      const { userIdentities } = await import("./schema.js");
      await db.insert(userIdentities).values({
        userId: exactUser,
        channelId,
        platformHandle: "bob",
        isWildcard: false,
        autoCreated: false,
      });

      // Wildcard checked first in resolveUser implementation
      const resolved = await tx((trx) => store.resolveUser(trx, channelId, "bob"));
      expect(resolved?.userId).toBe(wildcardUser);
    });

    it.each(["mapped", "create"] as const)(
      "ignores a wildcard row on a %s channel, which admits only its handles",
      async (identityMode) => {
        const wildcardUser = (await tx((trx) => agentStore.createUser(trx))).id;
        const listedUser = (await tx((trx) => agentStore.createUser(trx))).id;
        const { id: channelId } = await tx((trx) =>
          store.createChannel(trx, { type: "telegram", credentials: {}, identityMode }),
        );
        await tx((trx) => store.createWildcardIdentity(trx, { userId: wildcardUser, channelId }));
        await tx((trx) =>
          store.createIdentity(trx, { userId: listedUser, channelId, platformHandle: "111" }),
        );

        expect(await tx((trx) => store.resolveUser(trx, channelId, "999"))).toBeUndefined();
        expect(await tx((trx) => store.resolveUser(trx, channelId, "111"))).toEqual({
          userId: listedUser,
        });
      },
    );

    it("returns null when no identity matches", async () => {
      const channelId = await seedChannel();
      expect(await tx((trx) => store.resolveUser(trx, channelId, "unknown"))).toBeUndefined();
    });

    it("resolveIdentity returns the matched identity row with its user", async () => {
      const userId = (await tx((trx) => agentStore.createUser(trx))).id;
      const channelId = await seedChannel();
      const { userIdentities } = await import("./schema.js");
      const [row] = await db
        .insert(userIdentities)
        .values({
          userId,
          channelId,
          platformHandle: "carol",
          isWildcard: false,
          autoCreated: false,
        })
        .returning({ id: userIdentities.id });

      const resolved = await tx((trx) => store.resolveIdentity(trx, channelId, "carol"));

      expect(resolved).toEqual({ identityId: row?.id, userId });
      expect(await tx((trx) => store.resolveIdentity(trx, channelId, "nobody"))).toBeUndefined();
    });

    it("resolveIdentity returns the wildcard row on a wildcard channel", async () => {
      const userId = (await tx((trx) => agentStore.createUser(trx))).id;
      const channelId = await seedChannel();
      const wildcard = await tx((trx) => store.createWildcardIdentity(trx, { userId, channelId }));

      const resolved = await tx((trx) => store.resolveIdentity(trx, channelId, "any-handle"));

      expect(resolved).toEqual({ identityId: wildcard.id, userId });
    });
  });

  describe("a chat a system move took off the conversation", () => {
    async function movedChat(moved: { receive: "none" | "routed" | "all" }) {
      const { conversationId, userId, profileId } = await seedConversation();
      const channelId = await seedChannel("telegram");
      const at = [channelId, "chat"] as const;
      const { session } = await tx((trx) =>
        store.swapSession(trx, ...at, { conversationId, receive: moved.receive }),
      );
      const { id: inboundId } = await tx((trx) =>
        store.persistInbound(trx, {
          source: "user",
          channelSessionId: session.id,
          conversationId,
          content: "question",
          platformTs: new Date(),
        }),
      );
      const onto = await tx((trx) =>
        agentStore.createConversation(trx, { userId, profileId, isPrivate: true }),
      );
      await tx((trx) =>
        store.moveSession(trx, ...at, { conversationId: onto.id, receive: "routed" }),
      );
      return {
        channelId,
        sessionId: session.id,
        turn: { conversationId, inboundIds: [inboundId] },
      };
    }

    it("counts among the reply's channel types, and not the conversation's", async () => {
      const { turn } = await movedChat({ receive: "routed" });
      expect(await tx((trx) => store.getReplyChannelTypes(trx, turn))).toEqual(["telegram"]);
      expect(await tx((trx) => store.getActiveChannelTypes(trx, turn.conversationId))).toEqual([]);
    });

    it("gets no reply when it was muted", async () => {
      const { sessionId, turn } = await movedChat({ receive: "none" });
      expect(await tx((trx) => store.getSourceSessions(trx, turn))).toEqual([]);
      expect(await tx((trx) => store.getReplySession(trx, sessionId))).toBeUndefined();
    });

    it("counts as left once its session closes, unless it is a Web UI tab", async () => {
      const chat = await movedChat({ receive: "routed" });
      await tx((trx) => store.closeActiveSession(trx, chat.channelId, "chat"));
      expect(await tx((trx) => store.findLeftChats(trx, chat.turn))).toEqual([
        { channelId: chat.channelId, platformAddress: "chat" },
      ]);

      await truncateAll(db);
      const tab = await movedChat({ receive: "all" });
      await tx((trx) => store.closeActiveSession(trx, tab.channelId, "chat"));
      expect(await tx((trx) => store.findLeftChats(trx, tab.turn))).toEqual([]);
    });
  });

  describe("getActiveChannelTypes", () => {
    it("lists each active session's channel type once, in name order", async () => {
      const { conversationId } = await seedConversation();
      const web = await seedChannel("web");
      const telegram = await seedChannel("telegram");
      await seedSession(web, conversationId, "web-1");
      await seedSession(telegram, conversationId, "tg-1");
      await seedSession(web, conversationId, "web-2");

      await expect(tx((trx) => store.getActiveChannelTypes(trx, conversationId))).resolves.toEqual([
        "telegram",
        "web",
      ]);
    });
  });

  describe("getVoiceMaxReplyChars", () => {
    /** A session no row has, so the conversation's active sessions decide alone. */
    const ELSEWHERE = crypto.randomUUID();

    it("counts the channel of the session the clip goes to once its chat has moved", async () => {
      const channelId = await seedChannel("telegram");
      await db.execute(
        sql`UPDATE channels SET voice_max_reply_chars = 1500 WHERE id = ${channelId}`,
      );
      const { conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId);
      await tx((trx) => store.closeSession(trx, sessionId));

      expect(
        await tx((trx) => store.getVoiceMaxReplyChars(trx, { conversationId, sessionId })),
      ).toBe(1500);
    });

    it("returns null when the conversation has no active sessions", async () => {
      const { conversationId } = await seedConversation();
      expect(
        await tx((trx) =>
          store.getVoiceMaxReplyChars(trx, { conversationId, sessionId: ELSEWHERE }),
        ),
      ).toBeNull();
    });

    it("returns the default cap (700) for a single fresh channel", async () => {
      const channelId = await seedChannel("telegram");
      const { conversationId } = await seedConversation();
      await seedSession(channelId, conversationId);

      expect(
        await tx((trx) =>
          store.getVoiceMaxReplyChars(trx, { conversationId, sessionId: ELSEWHERE }),
        ),
      ).toBe(700);
    });

    it("takes the MIN cap across multiple active sessions on different channels", async () => {
      // Two channels with different caps — the min wins so the
      // most-restrictive cost ceiling is honoured.
      const ch1 = await seedChannel("telegram");
      const ch2 = await seedChannel("slack");
      await db.execute(sql`UPDATE channels SET voice_max_reply_chars = 1500 WHERE id = ${ch1}`);
      await db.execute(sql`UPDATE channels SET voice_max_reply_chars = 300 WHERE id = ${ch2}`);
      const { conversationId } = await seedConversation();
      await seedSession(ch1, conversationId, "addr-1");
      await seedSession(ch2, conversationId, "addr-2");

      expect(
        await tx((trx) =>
          store.getVoiceMaxReplyChars(trx, { conversationId, sessionId: ELSEWHERE }),
        ),
      ).toBe(300);
    });

    it("ignores closed sessions when computing the cap", async () => {
      const ch1 = await seedChannel("telegram");
      const ch2 = await seedChannel("slack");
      await db.execute(sql`UPDATE channels SET voice_max_reply_chars = 1500 WHERE id = ${ch1}`);
      await db.execute(sql`UPDATE channels SET voice_max_reply_chars = 100 WHERE id = ${ch2}`);
      const { conversationId } = await seedConversation();
      const activeSessionId = await seedSession(ch1, conversationId, "addr-1");
      const closedSessionId = await seedSession(ch2, conversationId, "addr-2");
      await tx((trx) => store.closeSession(trx, closedSessionId));
      // Active session id retained for clarity — only its channel's cap should drive the result.
      expect(activeSessionId).toBeDefined();

      // Only ch1 (1500) is active; ch2's tiny 100 is closed and excluded.
      expect(
        await tx((trx) =>
          store.getVoiceMaxReplyChars(trx, { conversationId, sessionId: ELSEWHERE }),
        ),
      ).toBe(1500);
    });
  });

  describe("chat default profile", () => {
    it("returns undefined when no default is pinned", async () => {
      const channelId = await seedChannel("telegram");
      const got = await tx((trx) => store.getChatDefaultProfile(trx, channelId, "addr-x"));
      expect(got).toBeUndefined();
    });

    it("sets, reads, and clears a chat default profile", async () => {
      const channelId = await seedChannel("telegram");
      const { profileId } = await seedConversation();

      await tx((trx) =>
        store.setChatDefaultProfile(trx, { channelId, platformAddress: "addr-1", profileId }),
      );

      const got = await tx((trx) => store.getChatDefaultProfile(trx, channelId, "addr-1"));
      expect(got).toEqual({ profileId });

      await tx((trx) => store.clearChatDefaultProfile(trx, channelId, "addr-1"));
      expect(
        await tx((trx) => store.getChatDefaultProfile(trx, channelId, "addr-1")),
      ).toBeUndefined();
    });

    it("setChatDefaultProfile is an upsert keyed on (channelId, platformAddress)", async () => {
      const channelId = await seedChannel("telegram");
      const { profileId: p1 } = await seedConversation();
      const { profileId: p2 } = await seedConversation();

      await tx((trx) =>
        store.setChatDefaultProfile(trx, {
          channelId,
          platformAddress: "addr-1",
          profileId: p1,
        }),
      );
      await tx((trx) =>
        store.setChatDefaultProfile(trx, {
          channelId,
          platformAddress: "addr-1",
          profileId: p2,
        }),
      );

      expect(await tx((trx) => store.getChatDefaultProfile(trx, channelId, "addr-1"))).toEqual({
        profileId: p2,
      });
    });

    it("scopes defaults by (channelId, platformAddress)", async () => {
      const ch1 = await seedChannel("telegram");
      const ch2 = await seedChannel("slack");
      const { profileId: p1 } = await seedConversation();
      const { profileId: p2 } = await seedConversation();

      await tx((trx) =>
        store.setChatDefaultProfile(trx, {
          channelId: ch1,
          platformAddress: "addr-1",
          profileId: p1,
        }),
      );
      await tx((trx) =>
        store.setChatDefaultProfile(trx, {
          channelId: ch1,
          platformAddress: "addr-2",
          profileId: p2,
        }),
      );
      await tx((trx) =>
        store.setChatDefaultProfile(trx, {
          channelId: ch2,
          platformAddress: "addr-1",
          profileId: p2,
        }),
      );

      expect(await tx((trx) => store.getChatDefaultProfile(trx, ch1, "addr-1"))).toEqual({
        profileId: p1,
      });
      expect(await tx((trx) => store.getChatDefaultProfile(trx, ch1, "addr-2"))).toEqual({
        profileId: p2,
      });
      expect(await tx((trx) => store.getChatDefaultProfile(trx, ch2, "addr-1"))).toEqual({
        profileId: p2,
      });
    });

    it("clearChatDefaultProfile is idempotent when no row exists", async () => {
      const channelId = await seedChannel("telegram");
      await tx((trx) => store.clearChatDefaultProfile(trx, channelId, "addr-1"));
      // No throw; nothing to assert beyond reaching here.
    });

    it("cascades on channel delete — removeChannel sweeps the chat defaults with it", async () => {
      // Confirms the ON DELETE CASCADE on channel_id: removing a channel
      // (e.g. operator rotates a Telegram bot) takes its chat-default rows
      // with it, so a re-registered channel doesn't inherit stale pins.
      // removeChannel currently does manual deletes in FK order then deletes
      // the channel itself — the cascade fires on that final delete.
      const channelId = await seedChannel("telegram");
      const { profileId } = await seedConversation();
      await tx((trx) =>
        store.setChatDefaultProfile(trx, { channelId, platformAddress: "addr-1", profileId }),
      );
      await tx((trx) =>
        store.setChatDefaultProfile(trx, { channelId, platformAddress: "addr-2", profileId }),
      );

      await tx((trx) => store.removeChannel(trx, channelId));

      // Both rows should be swept by the FK cascade on the channels delete.
      // Query each address back through the store rather than poking raw SQL
      // — the public API gives us the typed assertion for free.
      expect(
        await tx((trx) => store.getChatDefaultProfile(trx, channelId, "addr-1")),
      ).toBeUndefined();
      expect(
        await tx((trx) => store.getChatDefaultProfile(trx, channelId, "addr-2")),
      ).toBeUndefined();
    });

    it("removeChannel takes a channel's sessions, owed deliveries, holds and pending inbounds, and leaves the conversation", async () => {
      const channelId = await seedChannel("telegram");
      const { conversationId, userId, stamp } = await seedStampedConversation(tx);
      const sessionId = await seedSession(channelId, conversationId);
      await tx((trx) =>
        store.createIdentity(trx, { userId, channelId, platformHandle: "handle-1" }),
      );
      const { id: inboundId } = await tx((trx) =>
        store.persistInbound(trx, {
          channelSessionId: sessionId,
          conversationId,
          content: "waiting",
          platformTs: new Date(),
          source: "user",
        }),
      );
      const { id: replyMessageId } = await tx((trx) =>
        agentStore.insertMessage(trx, {
          conversationId,
          role: "assistant",
          content: "reply",
          lastInboundMessageId: inboundId,
          firstInboundMessageId: null,
          ...stamp,
        }),
      );
      await db.insert(replyDeliveries).values({
        replyMessageId,
        ownerWorkflowId: "handle-message:wake-1",
        sessionId,
        part: "text",
        status: "owed",
      });
      await db.insert(boundaryPending).values({
        channelId,
        platformAddress: "addr-2",
        platformUserHandle: "handle-1",
        priorConversationId: conversationId,
        promptMessageId: "2",
        bufferedInbounds: [],
        expiresAt: new Date(),
      });

      await tx((trx) => store.removeChannel(trx, channelId));

      for (const table of [
        channels,
        channelSessions,
        userIdentities,
        inboundMessagesTable,
        replyDeliveries,
        boundaryPending,
      ]) {
        expect(await db.select().from(table)).toEqual([]);
      }
      expect(await tx((trx) => agentStore.getConversation(trx, conversationId))).toBeDefined();
    });

    it("agentStore.deleteProfile succeeds when a chat default references the profile", async () => {
      // Integration check: deleteProfile only ref-counts conversations and
      // messages; it relies on the FK cascade on profile_id to sweep
      // chat_default_profiles. If a future change flips that FK to RESTRICT
      // (matching the profile_class pattern), deleteProfile will start
      // raising an opaque PG FK error — this test catches that regression.
      const channelId = await seedChannel("telegram");
      profileNameCounter += 1;
      const profileId = (
        await tx((trx) =>
          agentStore
            .createProfile(trx, {
              userId: null,
              name: `pin-only-${profileNameCounter}`,
              basePrompt: "prompt",
              model: "model",
              toolSet: [],
            })
            .then(expectOk),
        )
      ).id;
      await tx((trx) =>
        store.setChatDefaultProfile(trx, { channelId, platformAddress: "addr-1", profileId }),
      );

      await tx((trx) => agentStore.deleteProfile(trx, profileId).then(expectOk));

      // Both the profile and its chat-default binding should be gone.
      expect(
        await tx((trx) => store.getChatDefaultProfile(trx, channelId, "addr-1")),
      ).toBeUndefined();
    });

    it("cascades on profile delete — affected chats unpin silently", async () => {
      // Confirms the ON DELETE CASCADE on profile_id: deleting a pinned
      // profile sweeps the binding rather than raising an FK violation,
      // so the chat falls back to the global default on the next /new.
      // Use a profile with no conversation refs (conversations.profile_id
      // is RESTRICT, so deleting through it would fail for unrelated reasons).
      const channelId = await seedChannel("telegram");
      profileNameCounter += 1;
      const profileId = (
        await tx((trx) =>
          agentStore
            .createProfile(trx, {
              userId: null,
              name: `pinned-only-${profileNameCounter}`,
              basePrompt: "prompt",
              model: "model",
              toolSet: [],
            })
            .then(expectOk),
        )
      ).id;
      await tx((trx) =>
        store.setChatDefaultProfile(trx, { channelId, platformAddress: "addr-1", profileId }),
      );

      await db.execute(sql`DELETE FROM profiles WHERE id = ${profileId}`);

      expect(
        await tx((trx) => store.getChatDefaultProfile(trx, channelId, "addr-1")),
      ).toBeUndefined();
    });
  });

  describe("findReachableChannelsForUserProfile", () => {
    it("returns the user's reachable channel for the profile", async () => {
      const { userId, profileId, conversationId } = await seedConversation();
      const channelId = await seedChannel();
      await seedSession(channelId, conversationId, "addr-1");

      const result = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, userId, profileId),
      );
      expect(result).toEqual([
        {
          channelId,
          channelType: "direct",
          platformAddress: "addr-1",
          receive: "routed",
          current: { sessionId: expect.any(String), conversationId, openedAt: expect.any(Date) },
        },
      ]);
    });

    it("returns an empty array when the user has no prior session for the profile", async () => {
      const { userId, profileId } = await seedConversation();

      const result = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, userId, profileId),
      );
      expect(result).toEqual([]);
    });

    it("includes closed sessions — reachability is independent of conversation lifecycle", async () => {
      // A `/end`-ed Telegram chat still has a reachable chat_id; rotation
      // can swapSession onto a fresh conversation. The query is the source
      // of `(channelId, platformAddress)` tuples, not a live-session check.
      const { userId, profileId, conversationId } = await seedConversation();
      const channelId = await seedChannel();
      const sessionId = await seedSession(channelId, conversationId);
      await tx((trx) => store.closeSession(trx, sessionId));

      const result = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, userId, profileId),
      );
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ channelId, current: null });
    });

    it("returns the active session of an address whose closed one has the higher id", async () => {
      // The database's clock stepped back between the two.
      const { userId, profileId, conversationId } = await seedConversation();
      const channelId = await seedChannel();
      const active = await seedSession(channelId, conversationId);
      await db.insert(channelSessions).values({
        id: "ffffffff-ffff-7fff-bfff-ffffffffffff",
        channelId,
        platformAddress: "addr-1",
        conversationId,
        receive: "routed",
        status: "closed",
      });

      const result = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, userId, profileId),
      );
      expect(result).toMatchObject([{ current: { sessionId: active } }]);
    });

    it("leaves out a chat on a group's conversation, even one with an older private one", async () => {
      const { userId, profileId, conversationId } = await seedConversation();
      const channelId = await seedChannel("telegram");
      const { id: group } = await tx((trx) =>
        agentStore.createConversation(trx, { userId, profileId, isPrivate: false }),
      );
      await seedSession(channelId, conversationId, "42");
      const old = await seedSession(channelId, conversationId, "43");
      await tx((trx) => store.closeSession(trx, old));
      await seedSession(channelId, group, "43");

      const result = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, userId, profileId),
      );
      expect(result.map((channel) => channel.platformAddress)).toEqual(["42"]);
    });

    it("leaves out a Telegram group whose conversation is marked private, open or closed", async () => {
      const { userId, profileId, conversationId } = await seedConversation();
      const telegram = await seedChannel("telegram");
      const direct = await seedChannel();
      const dm = await seedSession(telegram, conversationId, "42");
      const group = await seedSession(telegram, conversationId, "-100");
      const closed = await seedSession(telegram, conversationId, "-200");
      await tx((trx) => store.closeSession(trx, closed));
      await seedSession(direct, conversationId, "-300");

      const result = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, userId, profileId),
      );
      expect(result.map((channel) => channel.platformAddress).sort()).toEqual(["-300", "42"]);

      // What is sent on the conversation leaves the group out too.
      const active = await tx((trx) => store.getActiveSessionsForConversation(trx, conversationId));
      expect(active.map((session) => session.platformAddress).sort()).toEqual(["-300", "42"]);
      expect(await tx((trx) => store.getReplySession(trx, group))).toBeUndefined();
      await tx((trx) => store.closeSession(trx, dm));
      expect(await tx((trx) => store.getActiveChannelTypes(trx, conversationId))).toEqual([
        "direct",
      ]);
    });

    it("leaves out a revoked Direct client's addresses and keeps an active one's", async () => {
      const { userId, profileId, conversationId } = await seedConversation();
      const channelId = await seedChannel();
      const addClient = async (name: string) =>
        expectOk(
          await tx((trx) => store.insertDirectClient(trx, { name, tokenHash: `hash-${name}` })),
        ).id;
      const revoked = await addClient("console");
      const active = await addClient("laptop");
      const sessionId = await seedSession(channelId, conversationId, `${revoked}/closed`);
      await tx((trx) => store.closeSession(trx, sessionId));
      await seedSession(channelId, conversationId, `${revoked}/main`);
      await seedSession(channelId, conversationId, `${active}/main`);
      expectOk(
        await tx((trx) => store.revokeDirectClient(trx, { name: "console", now: new Date() })),
      );

      const result = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, userId, profileId),
      );
      expect(result.map((ch) => ch.platformAddress)).toEqual([`${active}/main`]);

      // The rows are active still: nothing closed them.
      const sessions = await tx((trx) =>
        store.getActiveSessionsForConversation(trx, conversationId),
      );
      expect(sessions.map((session) => session.platformAddress)).toEqual([`${active}/main`]);
    });

    it("keeps another channel's address that reads like a revoked client's", async () => {
      const { userId, profileId, conversationId } = await seedConversation();
      const { id: client } = expectOk(
        await tx((trx) => store.insertDirectClient(trx, { name: "console", tokenHash: "hash" })),
      );
      await seedSession(await seedChannel("web"), conversationId, `${client}/main`);
      expectOk(
        await tx((trx) => store.revokeDirectClient(trx, { name: "console", now: new Date() })),
      );

      const [channels, sessions] = await tx(async (trx) => [
        await store.findReachableChannelsForUserProfile(trx, userId, profileId),
        await store.getActiveSessionsForConversation(trx, conversationId),
      ]);
      expect(channels).toHaveLength(1);
      expect(sessions).toHaveLength(1);
    });

    it("dedups on (channelId, platformAddress) — newest session's receive mode wins", async () => {
      // A rotation on the same chat closes the old row and opens a fresh one
      // with the same (channelId, platformAddress). The query must collapse
      // them and return the newer `receive` mode.
      const { userId, profileId, conversationId } = await seedConversation();
      const channelId = await seedChannel();
      // First session: receive='all' (Web UI style)
      await tx((trx) =>
        store.swapSession(trx, channelId, "shared-addr", { conversationId, receive: "all" }),
      );
      await new Promise((r) => setTimeout(r, 5));
      // Rotation onto the same address: receive='routed'
      await tx((trx) =>
        store.swapSession(trx, channelId, "shared-addr", {
          conversationId,
          receive: "routed",
        }),
      );

      const result = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, userId, profileId),
      );
      expect(result).toEqual([
        {
          channelId,
          channelType: "direct",
          platformAddress: "shared-addr",
          receive: "routed",
          current: { sessionId: expect.any(String), conversationId, openedAt: expect.any(Date) },
        },
      ]);
    });

    it("leaves Web UI tabs out while another channel reaches the user", async () => {
      const { userId, profileId, conversationId } = await seedConversation();
      const web = await seedChannel("web");
      const telegram = await seedChannel("telegram");
      await tx((trx) => store.swapSession(trx, web, "tab-1", { conversationId, receive: "all" }));
      const reachable = async () =>
        (await tx((trx) => store.findReachableChannelsForUserProfile(trx, userId, profileId))).map(
          (channel) => channel.platformAddress,
        );

      // The tabs are the only way to reach the user.
      expect(await reachable()).toEqual(["tab-1"]);

      const chat = await seedSession(telegram, conversationId, "42");
      expect(await reachable()).toEqual(["42"]);

      await tx((trx) => store.closeSession(trx, chat));
      expect(await reachable()).toEqual(["42"]);
    });

    it("keeps the tabs of a user whose only other address is a Direct one no client reads", async () => {
      const { userId, profileId, conversationId } = await seedConversation();
      const web = await seedChannel("web");
      const direct = await seedChannel("direct");
      await tx((trx) => store.swapSession(trx, web, "tab-1", { conversationId, receive: "all" }));
      await seedSession(direct, conversationId, "local");
      const reachable = async () =>
        (await tx((trx) => store.findReachableChannelsForUserProfile(trx, userId, profileId)))
          .map((channel) => channel.platformAddress)
          .sort();

      expect(await reachable()).toEqual(["local", "tab-1"]);

      const { id: client } = expectOk(
        await tx((trx) => store.insertDirectClient(trx, { name: "laptop", tokenHash: "hash" })),
      );
      await seedSession(direct, conversationId, `${client}/main`);
      expect(await reachable()).toEqual([`${client}/main`, "local"].sort());
    });

    it("scopes by both userId AND profileId — does not leak across users", async () => {
      const a = await seedConversation();
      const b = await seedConversation();
      const channelId = await seedChannel();
      await seedSession(channelId, a.conversationId, "addr-a");
      await seedSession(channelId, b.conversationId, "addr-b");

      const result = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, a.userId, b.profileId),
      );
      expect(result).toEqual([]);
    });

    it("returns distinct channels (one per (channelId, platformAddress)) across conversations", async () => {
      // Two conversations on the same profile, each with its own Telegram
      // session — the user reached the bot from two chats. Both should
      // surface as separate reachable channels for the rotation.
      const { userId, profileId, conversationId: conv1 } = await seedConversation();
      const conv2 = (
        await tx((trx) =>
          agentStore.createConversation(trx, { userId, profileId, isPrivate: true }),
        )
      ).id;
      const channelId = await seedChannel();
      await seedSession(channelId, conv1, "chat-1");
      await seedSession(channelId, conv2, "chat-2");

      const result = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, userId, profileId),
      );
      expect(result).toHaveLength(2);
      const addrs = result.map((r) => r.platformAddress).sort();
      expect(addrs).toEqual(["chat-1", "chat-2"]);
    });

    it("excludes addresses currently bound to an active session on a different profile", async () => {
      // Cross-profile hijack regression: the user historically chatted on
      // profile A via chat X, then `/new`-switched the chat to profile B.
      // Profile A's old session is closed; profile B's session is active.
      // A scheduled fire on profile A must NOT rotate chat X back onto a
      // profile-A conversation — that would close the user's active
      // profile-B session and silently switch their context.
      const userId = (await tx((trx) => agentStore.createUser(trx))).id;
      profileNameCounter += 1;
      const profileA = (
        await tx((trx) =>
          agentStore
            .createProfile(trx, {
              userId: null,
              name: `cross-profile-a-${profileNameCounter}`,
              basePrompt: "p",
              model: "m",
              toolSet: [],
            })
            .then(expectOk),
        )
      ).id;
      profileNameCounter += 1;
      const profileB = (
        await tx((trx) =>
          agentStore
            .createProfile(trx, {
              userId: null,
              name: `cross-profile-b-${profileNameCounter}`,
              basePrompt: "p",
              model: "m",
              toolSet: [],
            })
            .then(expectOk),
        )
      ).id;
      const convA = (
        await tx((trx) =>
          agentStore.createConversation(trx, { userId, profileId: profileA, isPrivate: true }),
        )
      ).id;
      const convB = (
        await tx((trx) =>
          agentStore.createConversation(trx, { userId, profileId: profileB, isPrivate: true }),
        )
      ).id;
      const channelId = await seedChannel();
      // Step 1: profile-A session on chat X, then closed (simulates /new).
      const sessionA = await seedSession(channelId, convA, "chat-X");
      await tx((trx) => store.closeSession(trx, sessionA));
      // Step 2: profile-B session on chat X is currently active.
      await seedSession(channelId, convB, "chat-X");

      const reachableForA = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, userId, profileA),
      );
      // chat X is excluded: rotating would hijack the active profile-B session.
      expect(reachableForA).toEqual([]);

      // Profile B can still see chat X as its own reachable channel.
      const reachableForB = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, userId, profileB),
      );
      expect(reachableForB).toHaveLength(1);
      expect(reachableForB[0]?.platformAddress).toBe("chat-X");
    });

    it("includes addresses where the other-profile session is itself closed", async () => {
      // The exclusion is keyed on an ACTIVE other-profile session. A
      // user who used profile B briefly and then closed it should not
      // permanently lose chat-X reachability on profile A.
      const userId = (await tx((trx) => agentStore.createUser(trx))).id;
      profileNameCounter += 1;
      const profileA = (
        await tx((trx) =>
          agentStore
            .createProfile(trx, {
              userId: null,
              name: `closed-other-a-${profileNameCounter}`,
              basePrompt: "p",
              model: "m",
              toolSet: [],
            })
            .then(expectOk),
        )
      ).id;
      profileNameCounter += 1;
      const profileB = (
        await tx((trx) =>
          agentStore
            .createProfile(trx, {
              userId: null,
              name: `closed-other-b-${profileNameCounter}`,
              basePrompt: "p",
              model: "m",
              toolSet: [],
            })
            .then(expectOk),
        )
      ).id;
      const convA = (
        await tx((trx) =>
          agentStore.createConversation(trx, { userId, profileId: profileA, isPrivate: true }),
        )
      ).id;
      const convB = (
        await tx((trx) =>
          agentStore.createConversation(trx, { userId, profileId: profileB, isPrivate: true }),
        )
      ).id;
      const channelId = await seedChannel();
      await seedSession(channelId, convA, "chat-X");
      const sessionB = await seedSession(channelId, convB, "chat-X");
      await tx((trx) => store.closeSession(trx, sessionB));

      const reachableForA = await tx((trx) =>
        store.findReachableChannelsForUserProfile(trx, userId, profileA),
      );
      expect(reachableForA).toHaveLength(1);
      expect(reachableForA[0]?.platformAddress).toBe("chat-X");
    });
  });

  describe("peekPriorClosedConversation", () => {
    async function seedUserMessage(
      conversationId: string,
      profileId: string,
      content: StoredContent,
    ): Promise<void> {
      await tx((trx) =>
        agentStore.insertMessage(trx, {
          conversationId,
          role: "user",
          content,
          profileId,
          model: "test",
          lastInboundMessageId: "00000000-0000-7000-8000-000000000000",
          firstInboundMessageId: null,
        }),
      );
    }

    it("returns the snapshot when the prior session is closed and meets the turn gate", async () => {
      const channelId = await seedChannel();
      const { profileId, conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId, "chat-A");
      for (let i = 0; i < 3; i++) {
        await seedUserMessage(conversationId, profileId, `hello world ${i}`);
      }
      await tx((trx) => store.closeSession(trx, sessionId));

      const peek = await tx((trx) =>
        store.peekPriorClosedConversation(trx, channelId, "chat-A", 3, 25),
      );
      expect(peek?.conversationId).toBe(conversationId);
      expect(peek?.userTurnCount).toBe(3);
      expect(peek?.firstUserSnippet).toBe("hello world 0");
      expect(peek?.alias).toBeNull();
      expect(peek?.lastMessageAt).toBeInstanceOf(Date);
    });

    it("returns undefined when prior has fewer than minUserTurns", async () => {
      const channelId = await seedChannel();
      const { profileId, conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId, "chat-B");
      await seedUserMessage(conversationId, profileId, "single message");
      await tx((trx) => store.closeSession(trx, sessionId));

      const peek = await tx((trx) =>
        store.peekPriorClosedConversation(trx, channelId, "chat-B", 3, 25),
      );
      expect(peek).toBeUndefined();
    });

    it("counts the user's own messages, not tool results or harness prompts", async () => {
      const channelId = await seedChannel();
      const { profileId, conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId, "chat-T");
      await seedUserMessage(conversationId, profileId, "what's the weather?");
      await seedUserMessage(conversationId, profileId, [
        { type: "tool_result", toolUseId: "t1", content: "sunny" },
      ]);
      await seedUserMessage(conversationId, profileId, [
        { type: "text", text: "Please complete your response.", harness: "continuation" },
      ]);
      await tx((trx) => store.closeSession(trx, sessionId));

      const peekAt = (minUserTurns: number) =>
        tx((trx) => store.peekPriorClosedConversation(trx, channelId, "chat-T", minUserTurns, 25));
      expect(await peekAt(2)).toBeUndefined();
      expect((await peekAt(1))?.userTurnCount).toBe(1);
    });

    it("returns undefined when the prior session is still active", async () => {
      const channelId = await seedChannel();
      const { profileId, conversationId } = await seedConversation();
      await seedSession(channelId, conversationId, "chat-C");
      for (let i = 0; i < 3; i++) {
        await seedUserMessage(conversationId, profileId, `m${i}`);
      }

      const peek = await tx((trx) =>
        store.peekPriorClosedConversation(trx, channelId, "chat-C", 3, 25),
      );
      expect(peek).toBeUndefined();
    });

    it("returns undefined when no session exists on the address", async () => {
      const channelId = await seedChannel();
      const peek = await tx((trx) =>
        store.peekPriorClosedConversation(trx, channelId, "never-used", 3, 25),
      );
      expect(peek).toBeUndefined();
    });

    it("shows a forwarded opening message as its sender and body", async () => {
      const channelId = await seedChannel();
      const { profileId, conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId, "chat-F");
      const forwarded = {
        origin: "user",
        from: "Alice",
        sentAt: "2023-11-14T22:13:20.000Z",
      } as const;
      // 2ms apart so uuidv7 ids sort by insertion order.
      await seedUserMessage(
        conversationId,
        profileId,
        renderInboundText("see you at 8", forwarded),
      );
      await new Promise((r) => setTimeout(r, 2));
      await seedUserMessage(conversationId, profileId, "two");
      await new Promise((r) => setTimeout(r, 2));
      await seedUserMessage(conversationId, profileId, "three");
      await tx((trx) => store.closeSession(trx, sessionId));

      const peek = await tx((trx) =>
        store.peekPriorClosedConversation(trx, channelId, "chat-F", 3, 40),
      );
      expect(peek?.firstUserSnippet).toBe("Fwd from Alice: see you at 8");
    });

    it("truncates the snippet at snippetMaxChars", async () => {
      const channelId = await seedChannel();
      const { profileId, conversationId } = await seedConversation();
      const sessionId = await seedSession(channelId, conversationId, "chat-D");
      // 2ms between inserts so uuidv7 ids sort by insertion order (random low
      // bits don't) — firstUserSnippet must resolve to the long opening message.
      await seedUserMessage(
        conversationId,
        profileId,
        "this is a very long opening message that exceeds the cap",
      );
      await new Promise((r) => setTimeout(r, 2));
      await seedUserMessage(conversationId, profileId, "two");
      await new Promise((r) => setTimeout(r, 2));
      await seedUserMessage(conversationId, profileId, "three");
      await tx((trx) => store.closeSession(trx, sessionId));

      const peek = await tx((trx) =>
        store.peekPriorClosedConversation(trx, channelId, "chat-D", 3, 10),
      );
      expect(peek?.firstUserSnippet).toHaveLength(10);
      expect(peek?.firstUserSnippet?.endsWith("…")).toBe(true);
    });
  });

  describe("boundary pending", () => {
    it("creates, fetches by address, fetches by id, appends, and deletes", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const expiresAt = new Date("2026-06-01T00:00:00Z");

      const created = await tx((trx) =>
        store.createBoundaryPending(trx, {
          channelId,
          platformAddress: "chat-7",
          platformUserHandle: "tg-user-123",
          priorConversationId: conversationId,
          promptMessageId: "tg:42",
          bufferedInbounds: [
            {
              content: "first",
              platformTs: "2026-05-19T12:00:00.000Z",
            },
          ],
          expiresAt,
        }),
      );

      const byAddr = await tx((trx) => store.getBoundaryPendingByAddress(trx, channelId, "chat-7"));
      expect(byAddr?.id).toBe(created.id);
      expect(byAddr?.platformUserHandle).toBe("tg-user-123");
      expect(byAddr?.priorConversationId).toBe(conversationId);
      expect(byAddr?.promptMessageId).toBe("tg:42");
      expect(byAddr?.bufferedInbounds).toHaveLength(1);
      expect(byAddr?.bufferedInbounds[0]?.content).toBe("first");

      await tx((trx) =>
        store.appendBoundaryBuffer(trx, created.id, {
          content: "second",
          platformTs: "2026-05-19T12:00:05.000Z",
        }),
      );

      const afterAppend = await tx((trx) => store.getBoundaryPendingById(trx, created.id));
      expect(afterAppend?.bufferedInbounds).toHaveLength(2);
      expect(afterAppend?.bufferedInbounds[1]?.content).toBe("second");

      await tx((trx) => store.deleteBoundaryPending(trx, created.id));
      expect(await tx((trx) => store.getBoundaryPendingById(trx, created.id))).toBeUndefined();
    });

    it("UNIQUE (channel_id, platform_address) allows the same address across DIFFERENT channels", async () => {
      // Invariant guard against accidental over-scoping of the unique
      // constraint: chat ids from different channels (e.g. telegram and
      // direct) can collide as opaque strings; the schema must scope per
      // channel. Without the channel_id in the uniqueness key, a user on
      // Telegram with chat-id "42" and a Direct-channel client with
      // address "42" would compete for the same boundary slot.
      const chA = await seedChannel("telegram");
      const chB = await seedChannel("direct");
      const { conversationId: convA } = await seedConversation();
      const { conversationId: convB } = await seedConversation();
      const expiresAt = new Date("2026-06-01T00:00:00Z");

      await tx((trx) =>
        store.createBoundaryPending(trx, {
          channelId: chA,
          platformAddress: "42",
          platformUserHandle: "tg-1",
          priorConversationId: convA,
          promptMessageId: "tg:1",
          bufferedInbounds: [{ content: "x", platformTs: "2026-05-19T12:00:00.000Z" }],
          expiresAt,
        }),
      );
      // Same platform_address on a DIFFERENT channel must succeed.
      await tx((trx) =>
        store.createBoundaryPending(trx, {
          channelId: chB,
          platformAddress: "42",
          platformUserHandle: "direct-1",
          priorConversationId: convB,
          promptMessageId: "d:1",
          bufferedInbounds: [{ content: "y", platformTs: "2026-05-19T12:00:00.000Z" }],
          expiresAt,
        }),
      );

      const onA = await tx((trx) => store.getBoundaryPendingByAddress(trx, chA, "42"));
      const onB = await tx((trx) => store.getBoundaryPendingByAddress(trx, chB, "42"));
      expect(onA?.priorConversationId).toBe(convA);
      expect(onB?.priorConversationId).toBe(convB);
      expect(onA?.id).not.toBe(onB?.id);
    });

    it("UNIQUE (channel_id, platform_address) rejects a second hold on the same chat", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const expiresAt = new Date("2026-06-01T00:00:00Z");

      await tx((trx) =>
        store.createBoundaryPending(trx, {
          channelId,
          platformAddress: "chat-9",
          platformUserHandle: "tg-user-1",
          priorConversationId: conversationId,
          promptMessageId: "tg:1",
          bufferedInbounds: [
            {
              content: "x",
              platformTs: "2026-05-19T12:00:00.000Z",
            },
          ],
          expiresAt,
        }),
      );

      await expect(
        tx((trx) =>
          store.createBoundaryPending(trx, {
            channelId,
            platformAddress: "chat-9",
            platformUserHandle: "tg-user-2",
            priorConversationId: conversationId,
            promptMessageId: "tg:2",
            bufferedInbounds: [
              {
                content: "y",
                platformTs: "2026-05-19T12:00:01.000Z",
              },
            ],
            expiresAt,
          }),
        ),
      ).rejects.toThrow();
    });

    it("listExpiredBoundaryPending returns only rows whose expires_at < cutoff", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();

      const past = new Date("2026-05-19T11:00:00Z");
      const future = new Date("2026-05-19T13:00:00Z");

      const expiredId = (
        await tx((trx) =>
          store.createBoundaryPending(trx, {
            channelId,
            platformAddress: "chat-old",
            platformUserHandle: "u-1",
            priorConversationId: conversationId,
            promptMessageId: "tg:1",
            bufferedInbounds: [{ content: "x", platformTs: "2026-05-19T10:00:00.000Z" }],
            expiresAt: past,
          }),
        )
      ).id;
      await tx((trx) =>
        store.createBoundaryPending(trx, {
          channelId,
          platformAddress: "chat-new",
          platformUserHandle: "u-2",
          priorConversationId: conversationId,
          promptMessageId: "tg:2",
          bufferedInbounds: [{ content: "y", platformTs: "2026-05-19T12:30:00.000Z" }],
          expiresAt: future,
        }),
      );

      const cutoff = new Date("2026-05-19T12:00:00Z");
      const expired = await tx((trx) => store.listExpiredBoundaryPending(trx, cutoff, 10));
      expect(expired).toHaveLength(1);
      expect(expired[0]?.id).toBe(expiredId);
      expect(expired[0]?.platformAddress).toBe("chat-old");
    });

    it("listExpiredBoundaryPending returns at most `limit` rows, oldest expiry first", async () => {
      const channelId = await seedChannel();
      const { conversationId } = await seedConversation();
      const create = (platformAddress: string, expiresAt: Date) =>
        tx((trx) =>
          store.createBoundaryPending(trx, {
            channelId,
            platformAddress,
            platformUserHandle: "u-1",
            priorConversationId: conversationId,
            promptMessageId: "tg:1",
            bufferedInbounds: [{ content: "x", platformTs: "2026-05-19T10:00:00.000Z" }],
            expiresAt,
          }),
        );
      await create("chat-c", new Date("2026-05-19T11:30:00Z"));
      const oldest = await create("chat-a", new Date("2026-05-19T11:00:00Z"));
      const middle = await create("chat-b", new Date("2026-05-19T11:15:00Z"));

      const cutoff = new Date("2026-05-19T12:00:00Z");
      const batch = await tx((trx) => store.listExpiredBoundaryPending(trx, cutoff, 2));

      expect(batch.map((row) => row.id)).toEqual([oldest.id, middle.id]);
    });

    it("appendBoundaryBuffer is a no-op for a missing id", async () => {
      await tx((trx) =>
        store.appendBoundaryBuffer(trx, "00000000-0000-7000-8000-000000000001", {
          content: "x",
          platformTs: "2026-05-19T12:00:00.000Z",
        }),
      );
      // Reaching this point without throwing is the assertion.
    });
  });

  describe("attachment originals", () => {
    const IMAGE: NormalizedImageResult = {
      kind: "image",
      path: "inbound/a.normalized.jpg",
      mediaType: "image/jpeg",
      width: 2000,
      height: 1500,
      bytes: 412_345,
    };
    const CRASHED: NormalizedImageResult = { kind: "placeholder", reason: "decode_crashed" };

    /** The records for `paths`, read past the store. */
    function find(paths: ReadonlyArray<string>) {
      return tx((trx) =>
        trx
          .select({
            originalPath: attachmentOriginals.originalPath,
            state: attachmentOriginals.state,
            result: attachmentOriginals.result,
          })
          .from(attachmentOriginals)
          .where(inArray(attachmentOriginals.originalPath, [...paths]))
          .orderBy(attachmentOriginals.originalPath),
      );
    }

    function claim(path: string) {
      return tx((trx) => store.claimAttachmentDecode(trx, path));
    }

    it("finds a finished record, and none while it decodes or before it exists", async () => {
      const findFinished = (path: string) =>
        tx((trx) => store.findFinishedAttachmentOriginal(trx, path));
      expect(await findFinished("inbound/a.jpg")).toBeNull();
      await claim("inbound/a.jpg");
      expect(await findFinished("inbound/a.jpg")).toBeNull();
      await tx((trx) => store.finishAttachmentDecode(trx, "inbound/a.jpg", IMAGE));
      expect(await findFinished("inbound/a.jpg")).toEqual({ state: "ready", result: IMAGE });
    });

    it("claims a decoding record again with one more attempt", async () => {
      expect(await claim("inbound/a.jpg")).toEqual({ kind: "claimed", attempt: 1 });
      expect(await claim("inbound/a.jpg")).toEqual({ kind: "claimed", attempt: 2 });
      expect(await claim("inbound/a.jpg")).toEqual({ kind: "claimed", attempt: 3 });
      expect(await find(["inbound/a.jpg"])).toEqual([
        { originalPath: "inbound/a.jpg", state: "decoding", result: null },
      ]);
    });

    it("finishes a decoding record as ready, and a claim then returns it as existing", async () => {
      await claim("inbound/a.jpg");

      expect(await tx((trx) => store.finishAttachmentDecode(trx, "inbound/a.jpg", IMAGE))).toEqual({
        kind: "finished",
      });
      expect(await claim("inbound/a.jpg")).toEqual({
        kind: "existing",
        original: { state: "ready", result: IMAGE },
      });
    });

    it("returns a rejected record as existing", async () => {
      await db.execute(
        sql`INSERT INTO attachment_originals (original_path, state, decode_attempts, rejection)
          VALUES ('inbound/a.pdf', 'rejected', 0, 'bad_request')`,
      );

      expect(await claim("inbound/a.pdf")).toEqual({
        kind: "existing",
        original: { state: "rejected" },
      });
    });

    it("finishes nothing when no record exists", async () => {
      expect(await tx((trx) => store.finishAttachmentDecode(trx, "inbound/a.jpg", IMAGE))).toEqual({
        kind: "absent",
      });
      expect(await find(["inbound/a.jpg"])).toEqual([]);
    });

    it("leaves a ready record as it stands and returns it as stale", async () => {
      await tx((trx) => store.claimAttachmentDecode(trx, "inbound/a.jpg"));
      await tx((trx) => store.finishAttachmentDecode(trx, "inbound/a.jpg", CRASHED));

      expect(await tx((trx) => store.finishAttachmentDecode(trx, "inbound/a.jpg", IMAGE))).toEqual({
        kind: "stale",
        original: { state: "ready", result: CRASHED },
      });
      expect(await find(["inbound/a.jpg"])).toEqual([
        { originalPath: "inbound/a.jpg", state: "ready", result: CRASHED },
      ]);
    });

    it("abandons a decoding record and leaves a ready one alone", async () => {
      await tx((trx) => store.claimAttachmentDecode(trx, "inbound/a.jpg"));
      await tx((trx) => store.claimAttachmentDecode(trx, "inbound/b.jpg"));
      await tx((trx) => store.finishAttachmentDecode(trx, "inbound/b.jpg", IMAGE));

      expect(await tx((trx) => store.abandonAttachmentDecode(trx, "inbound/a.jpg"))).toEqual({
        kind: "abandoned",
      });
      expect(await tx((trx) => store.abandonAttachmentDecode(trx, "inbound/b.jpg"))).toEqual({
        kind: "stale",
      });

      expect(await find(["inbound/a.jpg", "inbound/b.jpg"])).toEqual([
        { originalPath: "inbound/b.jpg", state: "ready", result: IMAGE },
      ]);
      expect(await claim("inbound/a.jpg")).toEqual({ kind: "claimed", attempt: 1 });
    });

    /** The state and rejection of the records for `paths`, read past the store. */
    function rejections(paths: ReadonlyArray<string>) {
      return tx((trx) =>
        trx
          .select({
            originalPath: attachmentOriginals.originalPath,
            state: attachmentOriginals.state,
            rejection: attachmentOriginals.rejection,
          })
          .from(attachmentOriginals)
          .where(inArray(attachmentOriginals.originalPath, [...paths]))
          .orderBy(attachmentOriginals.originalPath),
      );
    }

    function reject(paths: ReadonlyArray<string>, rejection: AttachmentRejection) {
      return tx((trx) => store.rejectAttachmentOriginals(trx, paths, rejection));
    }

    it("rejects a new or ready original and leaves a decoding one decoding", async () => {
      await claim("inbound/a.jpg");
      await tx((trx) => store.finishAttachmentDecode(trx, "inbound/a.jpg", IMAGE));
      await claim("inbound/b.jpg");

      const rejected = await reject(
        ["inbound/a.jpg", "inbound/b.jpg", "inbound/c.pdf", "inbound/c.pdf"],
        "too_large",
      );

      expect(rejected).toBe(2);
      expect(await find(["inbound/a.jpg", "inbound/b.jpg", "inbound/c.pdf"])).toEqual([
        { originalPath: "inbound/a.jpg", state: "rejected", result: null },
        { originalPath: "inbound/b.jpg", state: "decoding", result: null },
        { originalPath: "inbound/c.pdf", state: "rejected", result: null },
      ]);
      expect(await rejections(["inbound/a.jpg", "inbound/b.jpg", "inbound/c.pdf"])).toEqual([
        { originalPath: "inbound/a.jpg", state: "rejected", rejection: "too_large" },
        { originalPath: "inbound/b.jpg", state: "decoding", rejection: null },
        { originalPath: "inbound/c.pdf", state: "rejected", rejection: "too_large" },
      ]);
      expect(await claim("inbound/c.pdf")).toEqual({
        kind: "existing",
        original: { state: "rejected" },
      });
    });

    it("leaves a rejected original with its first rejection", async () => {
      await reject(["inbound/c.pdf"], "bad_request");

      expect(await reject(["inbound/c.pdf"], "too_large")).toBe(0);
      expect(await rejections(["inbound/c.pdf"])).toEqual([
        { originalPath: "inbound/c.pdf", state: "rejected", rejection: "bad_request" },
      ]);
      expect(await reject([], "bad_request")).toBe(0);
    });

    it("lists which originals were rejected", async () => {
      await claim("inbound/a.jpg");
      await tx((trx) => store.finishAttachmentDecode(trx, "inbound/a.jpg", IMAGE));
      await reject(["inbound/c.pdf"], "bad_request");

      expect(
        await tx((trx) =>
          store.listRejectedAttachmentOriginals(trx, [
            "inbound/a.jpg",
            "inbound/c.pdf",
            "inbound/none.pdf",
          ]),
        ),
      ).toEqual(["inbound/c.pdf"]);
      expect(await tx((trx) => store.listRejectedAttachmentOriginals(trx, []))).toEqual([]);
    });

    it.each([
      [
        "a ready record with no result",
        "ready",
        null,
        null,
        "chk_attachment_originals_ready_result",
      ],
      [
        "a decoding record with a result",
        "decoding",
        CRASHED,
        null,
        "chk_attachment_originals_decoding_result",
      ],
      [
        "a rejected record with a result",
        "rejected",
        CRASHED,
        "bad_request",
        "chk_attachment_originals_rejected_result",
      ],
      [
        "a rejected record with no rejection",
        "rejected",
        null,
        null,
        "chk_attachment_originals_rejection",
      ],
      [
        "a ready record with a rejection",
        "ready",
        CRASHED,
        "too_large",
        "chk_attachment_originals_rejection",
      ],
    ] as const)("rejects %s", async (_, state, result, rejection, constraint) => {
      const json = result === null ? null : JSON.stringify(result);
      await expect(
        db.execute(
          sql`INSERT INTO attachment_originals (original_path, state, result, decode_attempts, rejection)
            VALUES ('inbound/a.jpg', ${state}, ${json}::jsonb, 1, ${rejection}::attachment_rejection)`,
        ),
      ).rejects.toMatchObject({ cause: { message: expect.stringContaining(constraint) } });
    });

    it("validates the result against its schema on write and on read", async () => {
      await tx((trx) => store.claimAttachmentDecode(trx, "inbound/a.jpg"));
      const unknownReason = {
        kind: "placeholder",
        reason: "corrupt",
      } as unknown as NormalizedImageResult;
      await expect(
        tx((trx) => store.finishAttachmentDecode(trx, "inbound/a.jpg", unknownReason)),
      ).rejects.toThrow();

      await db.execute(
        sql`INSERT INTO attachment_originals (original_path, state, result, decode_attempts)
          VALUES ('inbound/b.jpg', 'ready', '{"kind":"image","path":"inbound/b.jpg"}'::jsonb, 1)`,
      );
      await expect(find(["inbound/b.jpg"])).rejects.toThrow();
    });
  });
});
