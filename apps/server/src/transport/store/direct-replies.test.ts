import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { messages } from "../../agent/store/schema.js";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk, expectPgError } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleDirectClientStore } from "./direct-clients.js";
import { DrizzleDirectReplyStore, type NewDirectReply } from "./direct-replies.js";
import { directReplies, directReplyCursors } from "./schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleDirectReplyStore();
const clients = new DrizzleDirectClientStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const rejected = (statement: Promise<unknown>) =>
  statement.then(
    () => null,
    (error: unknown) => error,
  );

async function addClient(name: string): Promise<string> {
  return expectOk(
    await tx((trx) => clients.insertDirectClient(trx, { name, tokenHash: `hash-${name}` })),
  ).id;
}

/** An assistant message a reply entry can name. */
async function seedMessage(): Promise<string> {
  const conv = await seedConversation(tx);
  const [row] = await db
    .insert(messages)
    .values({
      ...conv.stamp,
      conversationId: conv.conversationId,
      role: "assistant",
      content: "reply",
      lastInboundMessageId: crypto.randomUUID(),
      outputTokens: 1,
    })
    .returning({ id: messages.id });
  return expectDefined(row, "message row").id;
}

function reply(clientId: string, messageId: string, text = "hi"): NewDirectReply {
  return {
    clientId,
    platformAddress: `${clientId}/main`,
    kind: "reply",
    messageId,
    text,
    images: [{ key: "generated/a.png", mediaType: "image/png" }],
  };
}

function voice(clientId: string, messageId: string): NewDirectReply {
  return {
    clientId,
    platformAddress: `${clientId}/main`,
    kind: "voice",
    messageId,
    voice: { key: `direct-voice/${messageId}.ogg`, mediaType: "audio/ogg" },
  };
}

function notice(clientId: string, text = "Something went wrong."): NewDirectReply {
  return { clientId, platformAddress: `${clientId}/main`, kind: "notice", text };
}

function append(entry: NewDirectReply) {
  return tx((trx) => store.appendDirectReply(trx, entry));
}

async function nextPosition(clientId: string) {
  const [row] = await db
    .select({ nextPosition: directReplyCursors.nextPosition })
    .from(directReplyCursors)
    .where(eq(directReplyCursors.clientId, clientId));
  return expectDefined(row, "cursor").nextPosition;
}

function list(clientId: string, after: number, limit: number) {
  return tx((trx) => store.listDirectReplies(trx, { clientId, after, limit }));
}

describe("DrizzleDirectReplyStore", () => {
  describe("appendDirectReply", () => {
    it("assigns each client gapless positions from 1, in order, whatever the kind", async () => {
      const a = await addClient("a");
      const b = await addClient("b");
      const messageId = await seedMessage();

      expect(await append(reply(a, messageId))).toEqual({ kind: "appended", position: 1 });
      expect(await append(voice(a, messageId))).toEqual({ kind: "appended", position: 2 });
      expect(await append(notice(b))).toEqual({ kind: "appended", position: 1 });
      expect(await append(notice(a))).toEqual({ kind: "appended", position: 3 });

      expect(await nextPosition(a)).toBe(3);
      expect(await nextPosition(b)).toBe(1);
      expect((await list(a, 0, 50)).map((row) => [row.position, row.kind])).toEqual([
        [1, "reply"],
        [2, "voice"],
        [3, "notice"],
      ]);
    });

    it("lands a retried reply or voice once, consuming no position", async () => {
      const a = await addClient("a");
      const messageId = await seedMessage();
      await append(reply(a, messageId));
      await append(voice(a, messageId));

      expect(await append(reply(a, messageId, "a second attempt"))).toEqual({ kind: "exists" });
      expect(await append(voice(a, messageId))).toEqual({ kind: "exists" });

      expect(await nextPosition(a)).toBe(2);
      expect((await list(a, 0, 50)).map((row) => row.text)).toEqual(["hi", ""]);
    });

    it("lands a notice sent twice twice", async () => {
      const a = await addClient("a");

      await append(notice(a));
      await append(notice(a));

      expect((await list(a, 0, 50)).map((row) => row.position)).toEqual([1, 2]);
    });

    it("writes nothing for a revoked client", async () => {
      const a = await addClient("a");
      await tx((trx) => clients.revokeDirectClient(trx, { name: "a", now: new Date() }));

      expect(await append(notice(a))).toEqual({ kind: "revoked" });
      expect(await nextPosition(a)).toBe(0);
      expect(await list(a, 0, 50)).toEqual([]);
    });

    it("writes nothing for an id that is no client's", async () => {
      expect(await append(notice(crypto.randomUUID()))).toEqual({ kind: "no_client" });
      expect(await db.select().from(directReplies)).toEqual([]);
    });
  });

  describe("probeDirectReply", () => {
    it("reads absent, exists, revoked and no_client", async () => {
      const a = await addClient("a");
      const messageId = await seedMessage();
      const probe = (clientId: string) =>
        tx((trx) => store.probeDirectReply(trx, { clientId, messageId, kind: "voice" }));

      expect(await probe(a)).toEqual({ kind: "absent" });
      await append(voice(a, messageId));
      expect(await probe(a)).toEqual({ kind: "exists" });
      await tx((trx) => clients.revokeDirectClient(trx, { name: "a", now: new Date() }));
      expect(await probe(a)).toEqual({ kind: "revoked" });
      expect(await probe(crypto.randomUUID())).toEqual({ kind: "no_client" });
    });
  });

  describe("listDirectReplies", () => {
    it("returns the client's own entries after the position, in order, up to the limit", async () => {
      const a = await addClient("a");
      const b = await addClient("b");
      for (const text of ["1", "2", "3", "4"]) await append(notice(a, text));
      await append(notice(b, "b's"));

      expect(await list(a, 1, 2)).toEqual([
        {
          position: 2,
          platformAddress: `${a}/main`,
          kind: "notice",
          messageId: null,
          text: "2",
          images: [],
          voice: null,
        },
        expect.objectContaining({ position: 3, text: "3" }),
      ]);
      expect(await list(a, 4, 50)).toEqual([]);
      expect((await list(b, 0, 50)).map((row) => row.text)).toEqual(["b's"]);
    });
  });

  describe("the sweep's reads and deletes", () => {
    it("lists entries created before the cutoff, oldest first, and deletes one by id", async () => {
      const a = await addClient("a");
      const messageId = await seedMessage();
      await append(voice(a, messageId));
      await append(notice(a, "new"));
      await db.execute(
        sql`UPDATE direct_replies SET created_at = now() - interval '8 days' WHERE kind = 'voice'`,
      );
      const createdBefore = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

      const expired = await tx((trx) =>
        store.listExpiredDirectReplies(trx, { createdBefore, limit: 100 }),
      );

      expect(expired).toEqual([
        {
          id: expect.any(String),
          voice: { key: `direct-voice/${messageId}.ogg`, mediaType: "audio/ogg" },
        },
      ]);
      const id = expectDefined(expired[0], "expired entry").id;
      expect(await tx((trx) => store.deleteDirectReply(trx, id))).toBe(true);
      expect(await tx((trx) => store.deleteDirectReply(trx, id))).toBe(false);
      expect((await list(a, 0, 50)).map((row) => row.text)).toEqual(["new"]);
    });
  });

  describe("the CHECKs", () => {
    async function insertRaw(values: string) {
      const a = await addClient("raw");
      const messageId = await seedMessage();
      return rejected(
        db.execute(
          sql.raw(
            `INSERT INTO direct_replies (client_id, position, platform_address, kind, message_id, text, images, voice) VALUES ('${a}', 1, 'x', ${values.replaceAll("$msg", `'${messageId}'`)})`,
          ),
        ),
      );
    }

    it.each([
      ["a notice with a message", "'notice', $msg, 't', '[]', NULL", "chk_direct_replies_message"],
      ["a reply with no message", "'reply', NULL, 't', '[]', NULL", "chk_direct_replies_message"],
      ["a voice entry with no clip", "'voice', $msg, '', '[]', NULL", "chk_direct_replies_voice"],
      [
        "a reply with a clip",
        `'reply', $msg, 't', '[]', '{"key":"k","mediaType":"audio/ogg"}'`,
        "chk_direct_replies_voice",
      ],
      [
        "a voice entry with text",
        `'voice', $msg, 't', '[]', '{"key":"k","mediaType":"audio/ogg"}'`,
        "chk_direct_replies_voice_text",
      ],
      [
        "a notice with images",
        `'notice', NULL, 't', '[{"key":"k","mediaType":"image/png"}]', NULL`,
        "chk_direct_replies_images",
      ],
    ])("refuses %s", async (_label, values, constraint) => {
      expectPgError(await insertRaw(values), "23514", constraint);
    });
  });
});
