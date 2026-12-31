import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { admitUserTurn } from "../../test/turn-preparation.js";
import type { AttachmentStore } from "../../transport/attachment-store.js";
import { DrizzleAgentStore } from "../store/index.js";
import type { StoredContent } from "../stored-content.js";
import { readConversationImage } from "./read-conversation-image.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();
const BYTES = Buffer.from("image");

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

const IMAGE: StoredContent = [
  { type: "text", text: "Image 1: normalized/a.jpg", harness: "image_label" },
  {
    type: "image_ref",
    path: "normalized/a.jpg",
    mediaType: "image/jpeg",
    width: 8,
    height: 8,
    bytes: 5,
    original: { path: "inbound/a.png", mediaType: "image/png" },
  },
  {
    type: "document_ref",
    path: "inbound/doc.pdf",
    mediaType: "application/pdf",
    name: "doc.pdf",
    bytes: 5,
  },
];

type Seeded = Awaited<ReturnType<typeof seedConversation>>;

/** Another conversation of the same user and profile. */
async function sibling({ userId, profileId }: Seeded): Promise<string> {
  const created = await tx((trx) =>
    store.createConversation(trx, { userId, profileId, isPrivate: true }),
  );
  return created.id;
}

async function conversationWith(content: StoredContent) {
  const seeded = await seedConversation(tx);
  const { conversationId, stamp } = seeded;
  await tx((trx) =>
    store.insertMessage(trx, {
      conversationId,
      role: "user",
      content,
      lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
      firstInboundMessageId: null,
      ...stamp,
    }),
  );
  return seeded;
}

async function read(conversationId: string, path: string) {
  const readObject = vi.fn<AttachmentStore["read"]>().mockResolvedValue(ok(BYTES));
  const result = await readConversationImage(
    { runInTx: tx, store, attachments: { read: readObject } },
    { conversationId, path },
  );
  return { result, asked: readObject.mock.calls.length };
}

const REFUSED = { kind: "not_in_conversation" };

describe("readConversationImage", () => {
  it.each(["normalized/a.jpg", "inbound/a.png"])(
    "reads an image its user sent: %s",
    async (path) => {
      const { conversationId } = await conversationWith(IMAGE);
      const { result } = await read(conversationId, path);
      expect(result._unsafeUnwrap()).toEqual(BYTES);
    },
  );

  it("asks storage nothing for another conversation's image", async () => {
    const other = await sibling(await conversationWith(IMAGE));
    const { result, asked } = await read(other, "normalized/a.jpg");
    expect(result._unsafeUnwrapErr()).toEqual(REFUSED);
    expect(asked).toBe(0);
  });

  it.each([
    ["a document", "inbound/doc.pdf"],
    ["a workspace file", "notes/plan.md"],
    ["a path only the text names", "inbound/named.png"],
  ])("refuses %s", async (_name, path) => {
    const { conversationId } = await conversationWith([
      ...(IMAGE as Exclude<StoredContent, string>),
      { type: "text", text: "use inbound/named.png" },
    ]);
    expect((await read(conversationId, path)).result._unsafeUnwrapErr()).toEqual(REFUSED);
  });

  it("reads an image one of the conversation's turns generated, and no other's", async () => {
    const seeded = await seedConversation(tx);
    const { conversationId } = seeded;
    const { turnId } = await admitUserTurn(db, tx, conversationId, "draw a cat");
    const path = `generated/${turnId}/1/0/1.png`;
    expect((await read(conversationId, path)).result._unsafeUnwrap()).toEqual(BYTES);

    const other = await sibling(seeded);
    expect((await read(other, path)).result._unsafeUnwrapErr()).toEqual(REFUSED);
    for (const altered of [`generated/${turnId}/../x.png`, `generated/${turnId}/1/0`]) {
      expect((await read(conversationId, altered)).result._unsafeUnwrapErr()).toEqual(REFUSED);
    }
  });
});
