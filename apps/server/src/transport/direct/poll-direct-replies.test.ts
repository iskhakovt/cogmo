import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { messages } from "../../agent/store/schema.js";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { mockAttachmentStore } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { AttachmentStore } from "../attachment-store.js";
import { DrizzleTransportStore, type NewDirectReply } from "../store/index.js";
import { DirectAppendQueue } from "./append-queue.js";
import { createDirectFeedStore } from "./feed-store.js";
import {
  DIRECT_PAGE_MAX_BYTES,
  DIRECT_PAGE_MAX_ENTRIES,
  type PollDirectRepliesDeps,
  pollDirectReplies,
} from "./poll-direct-replies.js";
import { DirectReplySignal } from "./reply-signal.js";
import { writeDirectReply } from "./write-direct-reply.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const transportStore = new DrizzleTransportStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

async function addClient(name: string): Promise<{ id: string; tokenHash: string }> {
  const tokenHash = `hash-${name}`;
  const { id } = expectOk(
    await tx((trx) => transportStore.insertDirectClient(trx, { name, tokenHash })),
  );
  return { id, tokenHash };
}

/** `count` assistant messages in one conversation, which reply entries can name. */
async function seedMessages(count: number): Promise<string[]> {
  const conv = await seedConversation(tx);
  const rows = await db
    .insert(messages)
    .values(
      Array.from({ length: count }, () => ({
        ...conv.stamp,
        conversationId: conv.conversationId,
        role: "assistant" as const,
        content: "reply",
        lastInboundMessageId: crypto.randomUUID(),
        outputTokens: 1,
      })),
    )
    .returning({ id: messages.id });
  return rows.map((row) => row.id);
}

async function seedMessage(): Promise<string> {
  return expectDefined((await seedMessages(1))[0], "message row");
}

function append(entry: NewDirectReply) {
  return tx((trx) => transportStore.appendDirectReply(trx, entry));
}

function notice(clientId: string, text: string): NewDirectReply {
  return { clientId, platformAddress: `${clientId}/main`, kind: "notice", text };
}

/** Objects by key; a key absent reads `missing`. */
function objects(byKey: Record<string, Buffer>): Pick<AttachmentStore, "read"> {
  return mockAttachmentStore({
    read: vi.fn(async (key: string) => {
      const bytes = byKey[key];
      return bytes === undefined ? err({ kind: "missing" as const }) : ok(bytes);
    }),
  });
}

function deps(overrides: Partial<PollDirectRepliesDeps> = {}): PollDirectRepliesDeps {
  return {
    runInTx: tx,
    transportStore,
    attachments: objects({}),
    signal: new DirectReplySignal(),
    ...overrides,
  };
}

function poll(
  d: PollDirectRepliesDeps,
  args: { tokenHash: string; after?: number; waitMs?: number; abort?: AbortSignal },
) {
  return pollDirectReplies(d, {
    tokenHash: args.tokenHash,
    after: args.after ?? 0,
    waitMs: args.waitMs ?? 0,
    abort: args.abort ?? new AbortController().signal,
  });
}

describe("pollDirectReplies", () => {
  it("answers an empty read at once with the request's position when it does not wait", async () => {
    const client = await addClient("a");

    expect(await poll(deps(), { tokenHash: client.tokenHash, after: 3 })).toEqual(
      ok({ position: 3, replies: [] }),
    );
  });

  it("returns each kind with its bytes inlined, on the client's own address", async () => {
    const client = await addClient("a");
    const messageId = await seedMessage();
    await append({
      clientId: client.id,
      platformAddress: `${client.id}/main`,
      kind: "reply",
      messageId,
      text: "here",
      images: [{ key: "generated/a.png", mediaType: "image/png" }],
    });
    await append({
      clientId: client.id,
      platformAddress: `${client.id}/main`,
      kind: "voice",
      messageId,
      voice: { key: "direct-voice/m.ogg", mediaType: "audio/ogg" },
    });
    await append(notice(client.id, "a notice"));
    const attachments = objects({
      "generated/a.png": Buffer.from("png"),
      "direct-voice/m.ogg": Buffer.from("ogg"),
    });

    const page = await poll(deps({ attachments }), { tokenHash: client.tokenHash });

    expect(page).toEqual(
      ok({
        position: 3,
        replies: [
          {
            kind: "reply",
            position: 1,
            address: "main",
            messageId,
            text: "here",
            images: [{ data: Buffer.from("png").toString("base64"), mediaType: "image/png" }],
            expired: false,
          },
          {
            kind: "voice",
            position: 2,
            address: "main",
            messageId,
            voice: { data: Buffer.from("ogg").toString("base64"), mediaType: "audio/ogg" },
            expired: false,
          },
          { kind: "notice", position: 3, address: "main", text: "a notice" },
        ],
      }),
    );
  });

  it("returns an entry whose object is gone expired, without bytes, and advances past it", async () => {
    const client = await addClient("a");
    const messageId = await seedMessage();
    await append({
      clientId: client.id,
      platformAddress: `${client.id}/main`,
      kind: "voice",
      messageId,
      voice: { key: "direct-voice/swept.ogg", mediaType: "audio/ogg" },
    });

    expect(await poll(deps(), { tokenHash: client.tokenHash })).toEqual(
      ok({
        position: 1,
        replies: [
          { kind: "voice", position: 1, address: "main", messageId, voice: null, expired: true },
        ],
      }),
    );
  });

  it("holds at most 50 entries a page", async () => {
    const client = await addClient("a");
    for (let i = 1; i <= DIRECT_PAGE_MAX_ENTRIES + 1; i++) await append(notice(client.id, `${i}`));

    const page = expectOk(await poll(deps(), { tokenHash: client.tokenHash }));

    expect(page.replies).toHaveLength(DIRECT_PAGE_MAX_ENTRIES);
    expect(page.position).toBe(DIRECT_PAGE_MAX_ENTRIES);
  });

  it("ends a page with the entry whose bytes take it to 16 MiB", async () => {
    const client = await addClient("a");
    const half = Buffer.alloc(DIRECT_PAGE_MAX_BYTES / 2);
    const messageIds = await seedMessages(3);
    for (const [i, key] of ["a", "b", "c"].entries()) {
      await append({
        clientId: client.id,
        platformAddress: `${client.id}/main`,
        kind: "reply",
        messageId: expectDefined(messageIds[i], "message"),
        text: key,
        images: [{ key, mediaType: "image/png" }],
      });
    }
    const attachments = objects({ a: half, b: half, c: half });

    const page = expectOk(await poll(deps({ attachments }), { tokenHash: client.tokenHash }));

    expect(page.replies.map((reply) => reply.position)).toEqual([1, 2]);
    expect(page.position).toBe(2);
  });

  it("charges an undecryptable object's bytes against the page, which ends at the budget", async () => {
    const client = await addClient("a");
    const messageIds = await seedMessages(3);
    for (const [i, key] of ["a", "b", "c"].entries()) {
      await append({
        clientId: client.id,
        platformAddress: `${client.id}/main`,
        kind: "reply",
        messageId: expectDefined(messageIds[i], "message"),
        text: key,
        images: [{ key, mediaType: "image/png" }],
      });
    }
    const attachments = mockAttachmentStore({
      read: vi.fn(async () =>
        err({ kind: "undecryptable" as const, bytes: DIRECT_PAGE_MAX_BYTES / 2 }),
      ),
    });

    const page = expectOk(await poll(deps({ attachments }), { tokenHash: client.tokenHash }));

    expect(page.replies).toMatchObject([
      { position: 1, expired: true, images: [] },
      { position: 2, expired: true, images: [] },
    ]);
  });

  it("charges every byte a page reads against its budget, an expired entry's included", async () => {
    const client = await addClient("a");
    const half = Buffer.alloc(DIRECT_PAGE_MAX_BYTES / 2);
    const messageIds = await seedMessages(3);
    for (const [i, key] of ["a", "b", "c"].entries()) {
      await append({
        clientId: client.id,
        platformAddress: `${client.id}/main`,
        kind: "reply",
        messageId: expectDefined(messageIds[i], "message"),
        text: key,
        images: [
          { key, mediaType: "image/png" },
          { key: `${key}-swept`, mediaType: "image/png" },
        ],
      });
    }
    const attachments = objects({ a: half, b: half, c: half });

    const page = expectOk(await poll(deps({ attachments }), { tokenHash: client.tokenHash }));

    expect(page.replies).toMatchObject([
      { position: 1, expired: true, images: [] },
      { position: 2, expired: true, images: [] },
    ]);
  });

  it("ends a poll gathering its page with an empty one when aborted mid-read, as on shutdown", async () => {
    const client = await addClient("a");
    await append({
      clientId: client.id,
      platformAddress: `${client.id}/main`,
      kind: "reply",
      messageId: await seedMessage(),
      text: "here",
      images: [{ key: "generated/a.png", mediaType: "image/png" }],
    });
    const abort = new AbortController();
    const read = vi.fn(
      (_key: string, opts?: { signal?: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          // As the object store's client does: the read rejects with the abort.
          opts?.signal?.addEventListener("abort", () => reject(opts.signal?.reason));
        }),
    );

    const polled = poll(deps({ attachments: mockAttachmentStore({ read }) }), {
      tokenHash: client.tokenHash,
      abort: abort.signal,
    });
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    abort.abort();

    const hung = new Promise((resolve) => setTimeout(() => resolve("hung"), 2_000));
    expect(await Promise.race([polled, hung])).toEqual(ok({ position: 0, replies: [] }));
  });

  it("surfaces a page read's unrelated failure even once the poll is aborted", async () => {
    const client = await addClient("a");
    await append({
      clientId: client.id,
      platformAddress: `${client.id}/main`,
      kind: "reply",
      messageId: await seedMessage(),
      text: "here",
      images: [{ key: "generated/a.png", mediaType: "image/png" }],
    });
    const abort = new AbortController();
    const read = vi.fn(async () => {
      abort.abort();
      throw new TypeError("bucket misconfigured");
    });

    await expect(
      poll(deps({ attachments: mockAttachmentStore({ read }) }), {
        tokenHash: client.tokenHash,
        abort: abort.signal,
      }),
    ).rejects.toThrow("bucket misconfigured");
  });

  it("answers an empty page when shutdown fires during its authorization cutoff", async () => {
    const client = await addClient("a");
    await append(notice(client.id, "ready"));
    const abort = new AbortController();
    let reads = 0;
    const store: PollDirectRepliesDeps["transportStore"] = {
      listDirectReplies: transportStore.listDirectReplies,
      async findActiveDirectClient(trx, tokenHash) {
        reads += 1;
        // The cutoff's transaction is open when shutdown fires.
        if (reads === 2) abort.abort();
        return transportStore.findActiveDirectClient(trx, tokenHash);
      },
    };

    expect(
      await poll(deps({ transportStore: store }), {
        tokenHash: client.tokenHash,
        abort: abort.signal,
      }),
    ).toEqual(ok({ position: 0, replies: [] }));
    expect(reads).toBe(2);
  });

  it("reads only the caller's own feed", async () => {
    const a = await addClient("a");
    const b = await addClient("b");
    await append(notice(a.id, "a's"));

    expect(await poll(deps(), { tokenHash: b.tokenHash })).toEqual(
      ok({ position: 0, replies: [] }),
    );
  });

  it("refuses a token no active client holds", async () => {
    expect(await poll(deps(), { tokenHash: "unknown" })).toEqual(err({ kind: "unauthorized" }));
  });

  it("answers 401 when a rotate commits between gathering the page and answering it", async () => {
    const client = await addClient("a");
    await append({
      clientId: client.id,
      platformAddress: `${client.id}/main`,
      kind: "reply",
      messageId: await seedMessage(),
      text: "here",
      images: [{ key: "generated/a.png", mediaType: "image/png" }],
    });
    const attachments = mockAttachmentStore({
      read: vi.fn(async () => {
        await tx((trx) =>
          transportStore.rotateDirectClientToken(trx, { name: "a", tokenHash: "rotated" }),
        );
        return ok(Buffer.from("png"));
      }),
    });

    expect(await poll(deps({ attachments }), { tokenHash: client.tokenHash })).toEqual(
      err({ kind: "unauthorized" }),
    );
  });

  it("wakes a waiting poll when an entry for its client commits, and reads it", async () => {
    const client = await addClient("a");
    const signal = new DirectReplySignal();
    const { store, listDirectReplies, listed } = watchedStore();
    const d = deps({ signal, transportStore: store });

    const polled = poll(d, { tokenHash: client.tokenHash, waitMs: 20_000 });
    await listed();
    await writeDirectReply(
      {
        feed: createDirectFeedStore({ runInTx: tx, transportStore }),
        appendQueue: new DirectAppendQueue(),
        signal,
      },
      { platformAddress: `${client.id}/main`, reply: { kind: "notice", text: "late" } },
    );

    expect(expectOk(await polled).replies).toEqual([
      { kind: "notice", position: 1, address: "main", text: "late" },
    ]);
    expect(listDirectReplies).toHaveBeenCalledTimes(2);
  });

  it("sees an entry that commits between its empty read and its wait", async () => {
    const client = await addClient("a");
    const signal = new DirectReplySignal();
    let reads = 0;
    let afterRead: (() => Promise<unknown>) | null = null;
    const store: PollDirectRepliesDeps["transportStore"] = {
      findActiveDirectClient: transportStore.findActiveDirectClient,
      async listDirectReplies(trx, params) {
        reads += 1;
        if (reads === 1) {
          // Commits once the read's transaction has ended, before the poll waits.
          afterRead = () =>
            writeDirectReply(
              {
                feed: createDirectFeedStore({ runInTx: tx, transportStore }),
                appendQueue: new DirectAppendQueue(),
                signal,
              },
              { platformAddress: `${client.id}/main`, reply: { kind: "notice", text: "raced" } },
            );
        }
        return transportStore.listDirectReplies(trx, params);
      },
    };
    const runInTx: Transactor = async (cb) => {
      const result = await tx(cb);
      const write = afterRead;
      afterRead = null;
      if (write !== null) await write();
      return result;
    };

    const page = await poll(deps({ signal, transportStore: store, runInTx }), {
      tokenHash: client.tokenHash,
      waitMs: 20_000,
    });

    expect(expectOk(page).replies.map((reply) => reply.position)).toEqual([1]);
    expect(reads).toBe(2);
  });

  it("answers an empty page once the wait elapses", async () => {
    const client = await addClient("a");

    expect(await poll(deps(), { tokenHash: client.tokenHash, after: 2, waitMs: 30 })).toEqual(
      ok({ position: 2, replies: [] }),
    );
  });

  it("ends a wait with an empty page when aborted, as on shutdown", async () => {
    const client = await addClient("a");
    const { store, listed } = watchedStore();
    const abort = new AbortController();

    const polled = poll(deps({ transportStore: store }), {
      tokenHash: client.tokenHash,
      waitMs: 20_000,
      abort: abort.signal,
    });
    await listed();
    abort.abort();

    expect(await polled).toEqual(ok({ position: 0, replies: [] }));
  });

  it("re-checks the token when it wakes: a client revoked meanwhile is refused", async () => {
    const client = await addClient("a");
    const signal = new DirectReplySignal();
    const { store, listed } = watchedStore();

    const polled = poll(deps({ signal, transportStore: store }), {
      tokenHash: client.tokenHash,
      waitMs: 20_000,
    });
    await listed();
    await tx((trx) => transportStore.revokeDirectClient(trx, { name: "a", now: new Date() }));
    signal.notify(client.id);

    expect(await polled).toEqual(err({ kind: "unauthorized" }));
  });
});

/** A store whose list a test can wait on: `listed()` settles once the first read has returned. */
function watchedStore() {
  const listDirectReplies = vi.fn(transportStore.listDirectReplies);
  const store: PollDirectRepliesDeps["transportStore"] = {
    findActiveDirectClient: transportStore.findActiveDirectClient,
    listDirectReplies,
  };
  const listed = () =>
    vi.waitFor(() => expect(listDirectReplies.mock.settledResults[0]?.type).toBe("fulfilled"));
  return { store, listDirectReplies, listed };
}
