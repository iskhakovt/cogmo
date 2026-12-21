/// <reference path="../../../test/vitest.d.ts" />

/**
 * The Direct reply feed on the real driver and the real bucket
 * (design/transport/direct-ingress.md → Replies, Failure modes): PGlite has
 * one connection, so the unit tier cannot race two deliveries, or an accept
 * and a delivery; and only RustFS shows a clip and an image surviving the
 * round trip through object storage.
 */

import { randomBytes } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Inngest } from "inngest";
import postgres from "postgres";
import * as R from "remeda";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { DrizzleAgentStore } from "../../agent/store/index.js";
import { messages } from "../../agent/store/schema.js";
import type { Transactor } from "../../db/index.js";
import * as schema from "../../db/schemas.js";
import { type Transaction, transactor } from "../../db/transactor.js";
import type { EventPublisher } from "../../inngest/durable.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { asBatchAdapter, assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../../test/integration-file.js";
import { hashBearerToken } from "../../util/bearer-token.js";
import { setup as setupDirectAdapter } from "../adapters/direct.js";
import { type AttachmentStore, createAttachmentStore } from "../attachment-store.js";
import { rotateSessions } from "../sessions/rotate-sessions.js";
import { DrizzleTransportStore, type NewDirectReply } from "../store/index.js";
import { createTransport } from "../transport.js";
import { acceptKeyed } from "./accept-keyed.js";
import { DirectAppendQueue } from "./append-queue.js";
import { clientAddress } from "./client-address.js";
import { DirectReplySignal } from "./reply-signal.js";

const PREFIX = `it-${randomBytes(4).toString("hex")}-`;
const transportStore = new DrizzleTransportStore();
const agentStore = new DrizzleAgentStore();
const owedEvents = new DrizzleOwedEventStore();

let winnerSql: ReturnType<typeof postgres>;
let loserSql: ReturnType<typeof postgres>;
let observerSql: ReturnType<typeof postgres>;
let loserPid: number;
let channelId: string;
let profileId: string;

beforeAll(async () => {
  winnerSql = postgres(fileDatabaseUrl(), { max: 1 });
  loserSql = postgres(fileDatabaseUrl(), { max: 1 });
  observerSql = postgres(fileDatabaseUrl(), { max: 1 });
  const [row] = await loserSql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  loserPid = expectDefined(row, "loser pid").pid;

  await observer()(async (trx) => {
    channelId = (
      await transportStore.createChannel(trx, {
        type: `${PREFIX}direct`,
        credentials: {},
        identityMode: "mapped",
      })
    ).id;
    await transportStore.createWildcardIdentity(trx, { userId: fileDefaultUserId(), channelId });
    profileId = expectOk(
      await agentStore.createProfile(trx, {
        userId: null,
        name: `${PREFIX}profile`,
        basePrompt: "p",
        model: "m",
        toolSet: [],
      }),
    ).id;
  });
});

afterAll(async () => {
  await Promise.all([winnerSql.end(), loserSql.end(), observerSql.end()]);
});

function observer() {
  return transactor(drizzle(observerSql, { schema }));
}

/** A fresh client with a conversation at `main` and an assistant message on it. */
async function addClient(label: string) {
  const name = `${PREFIX}${label}`.slice(0, 32);
  const token = `${PREFIX}${label}-token`;
  const { id } = expectOk(
    await observer()((trx) =>
      transportStore.insertDirectClient(trx, { name, tokenHash: hashBearerToken(token) }),
    ),
  );
  const { conversationId } = expectOk(
    await observer()((trx) => accept(trx, token, `${label}-seed`, "main")),
  );
  const [message] = await drizzle(observerSql, { schema })
    .insert(messages)
    .values({
      conversationId,
      role: "assistant",
      content: "reply",
      profileId,
      model: "m",
      lastInboundMessageId: crypto.randomUUID(),
      outputTokens: 1,
    })
    .returning({ id: messages.id });
  return {
    id,
    token,
    conversationId,
    session: clientAddress(id, "main"),
    messageId: expectDefined(message, "message").id,
  };
}

function accept(trx: Transaction, token: string, key: string, address: string) {
  return acceptKeyed({ transportStore, agentStore, owedEvents }, trx, {
    channelId,
    tokenHash: hashBearerToken(token),
    address,
    text: "hello",
    platformTs: new Date("2026-12-10T09:00:00.000Z"),
    idempotencyKey: key,
    idleTimeoutMs: 0,
    defaultProfileId: profileId,
    receive: "routed",
  });
}

function notice(client: { id: string; session: string }, text: string): NewDirectReply {
  return { clientId: client.id, platformAddress: client.session, kind: "notice", text };
}

/** The loser's backend is waiting on a lock. */
async function loserWaitsOnALock() {
  await vi.waitFor(
    async () => {
      const [activity] = await observerSql<{ wait: string | null }[]>`
        SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid = ${loserPid}`;
      expect(activity?.wait).toBe("Lock");
    },
    { timeout: 5_000, interval: 10 },
  );
}

/**
 * The winner runs `winner` and holds its transaction open while `loser`
 * runs through the transactor on another connection; with `waits`, the
 * winner commits once the loser is waiting on a lock, else once the loser
 * has finished.
 */
async function race<W, T>(
  winner: (trx: Transaction) => Promise<W>,
  loser: (trx: Transaction) => Promise<T>,
  waits: boolean,
) {
  let attempts = 0;
  const { won, outcome } = await drizzle(winnerSql, { schema }).transaction(
    async (trx) => {
      const won = await winner(trx);
      const outcome = transactor(drizzle(loserSql, { schema }))((t) => {
        attempts += 1;
        return loser(t);
      }).then(
        (value) => ({ kind: "fulfilled" as const, value }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      );
      if (waits) {
        await loserWaitsOnALock();
        return { won, outcome };
      }
      return { won, outcome: await outcome };
    },
    { isolationLevel: "repeatable read" },
  );
  return { winner: won, loser: await outcome, attempts };
}

/** The Direct channel's Transport over `runInTx` and `attachments`. */
function feedTransport(runInTx: Transactor, attachments: AttachmentStore) {
  return createTransport({
    channelId,
    defaultUserId: fileDefaultUserId(),
    defaultProfileId: profileId,
    runInTx,
    transportStore,
    agentStore,
    inngest: mock<EventPublisher>(),
    owedEvents,
    owedRelay: mock<OwedEventRelay>(),
    attachments,
    directReplySignal: new DirectReplySignal(),
    directAppendQueue: new DirectAppendQueue(),
    idleTimeoutMs: 0,
  });
}

async function positions(clientId: string) {
  const rows = await observer()((trx) =>
    transportStore.listDirectReplies(trx, { clientId, after: 0, limit: 50 }),
  );
  return rows.map((row) => [row.position, row.kind, row.text]);
}

describe("the reply feed against a concurrent writer (real Postgres)", () => {
  it("two deliveries for one client: the second waits on the cursor, retries past 40001 and takes the next position", async () => {
    const client = await addClient("two");

    const { winner, loser, attempts } = await race(
      (trx) => transportStore.appendDirectReply(trx, notice(client, "first")),
      (trx) => transportStore.appendDirectReply(trx, notice(client, "second")),
      true,
    );

    expect(winner).toEqual({ kind: "appended", position: 1 });
    assertKind(loser, "fulfilled");
    expect(loser.value).toEqual({ kind: "appended", position: 2 });
    expect(attempts).toBe(2);
    expect(await positions(client.id)).toEqual([
      [1, "notice", "first"],
      [2, "notice", "second"],
    ]);
  });

  it("a burst of eight deliveries for one client all land, at positions 1 to 8", async () => {
    const client = await addClient("burst");
    const pool = postgres(fileDatabaseUrl(), { max: 8 });
    try {
      const transport = feedTransport(
        transactor(drizzle(pool, { schema })),
        mock<AttachmentStore>(),
      );
      const texts = R.times(8, (i) => `burst ${i}`);

      const written = await Promise.allSettled(
        texts.map((text) =>
          transport.directReplies.write(client.session, { kind: "notice", text }),
        ),
      );

      expect(written.map((w) => w.status)).toEqual(texts.map(() => "fulfilled"));
      const landed = await positions(client.id);
      expect(landed.map(([position]) => position)).toEqual(R.range(1, 9));
      expect(
        R.sortBy(
          landed.map(([, , text]) => String(text)),
          R.identity(),
        ),
      ).toEqual(texts);
    } finally {
      await pool.end();
    }
  });

  it("a reply's retry racing its first attempt lands once and consumes no position", async () => {
    const client = await addClient("retry");
    const entry: NewDirectReply = {
      clientId: client.id,
      platformAddress: client.session,
      kind: "reply",
      messageId: client.messageId,
      text: "hi",
      images: [],
    };

    const { loser, attempts } = await race(
      (trx) => transportStore.appendDirectReply(trx, entry),
      (trx) => transportStore.appendDirectReply(trx, entry),
      true,
    );

    assertKind(loser, "fulfilled");
    expect(loser.value).toEqual({ kind: "exists" });
    expect(attempts).toBe(2);
    expect(await positions(client.id)).toEqual([[1, "reply", "hi"]]);
  });

  it("an accept holding the client row does not hold up a delivery, which commits at once", async () => {
    const client = await addClient("accept-first");

    const { winner, loser, attempts } = await race(
      (trx) => accept(trx, client.token, "accept-first", "main"),
      (trx) => transportStore.appendDirectReply(trx, notice(client, "meanwhile")),
      false,
    );

    expect(winner.isOk()).toBe(true);
    assertKind(loser, "fulfilled");
    expect(loser.value).toEqual({ kind: "appended", position: 1 });
    expect(attempts).toBe(1);
  });

  it("a delivery holding the cursor row does not hold up an accept, which commits at once", async () => {
    const client = await addClient("delivery-first");

    const { winner, loser, attempts } = await race(
      (trx) => transportStore.appendDirectReply(trx, notice(client, "first")),
      (trx) => accept(trx, client.token, "delivery-first", "main"),
      false,
    );

    expect(winner).toEqual({ kind: "appended", position: 1 });
    assertKind(loser, "fulfilled");
    expect(loser.value._unsafeUnwrap()).toMatchObject({ replayed: false });
    expect(attempts).toBe(1);
  });
});

describe("the reply feed's media round trips (real Postgres, RustFS)", () => {
  function bucket() {
    return createAttachmentStore(
      new S3Client({
        ...(process.env.S3_ENDPOINT && { endpoint: process.env.S3_ENDPOINT }),
        region: process.env.S3_REGION ?? "us-east-1",
        forcePathStyle: true,
        credentials: {
          accessKeyId: expectDefined(process.env.S3_ACCESS_KEY, "S3_ACCESS_KEY"),
          secretAccessKey: expectDefined(process.env.S3_SECRET_KEY, "S3_SECRET_KEY"),
        },
      }),
      process.env.S3_BUCKET ?? "cogmo-files",
    );
  }

  async function adapterAndTransport() {
    const attachments = bucket();
    const transport = feedTransport(observer(), attachments);
    const inngest = mock<Inngest>();
    const { adapter } = await setupDirectAdapter({
      channelId,
      credentials: {},
      transport,
      inngest,
      attachments,
      boundary: { promptTimeoutMs: 30_000, minUserTurns: 3 },
    });
    return { adapter: asBatchAdapter(adapter), transport, attachments, inngest };
  }

  it("a reply's image and its voice clip come back over the feed with their media types", async () => {
    const client = await addClient("media");
    const { adapter, transport, attachments, inngest } = await adapterAndTransport();
    const png = randomBytes(64);
    const ogg = randomBytes(96);
    const imagePath = await attachments.upload(png, "image/png", "generated");
    const context = { messageId: client.messageId };

    await adapter.deliver(
      client.session,
      { text: "a picture", images: [{ data: png, mediaType: "image/png", path: imagePath }] },
      context,
    );
    await expectDefined(adapter.sendVoice, "sendVoice")(
      client.session,
      { audio: ogg, mediaType: "audio/ogg" },
      context,
    );

    const page = expectOk(
      await transport.directReplies.poll(
        hashBearerToken(client.token),
        0,
        0,
        new AbortController().signal,
      ),
    );
    expect(page.position).toBe(2);
    const reply = expectDefined(page.replies[0], "reply");
    const voice = expectDefined(page.replies[1], "voice");
    assertKind(reply, "reply");
    assertKind(voice, "voice");
    expect(reply).toMatchObject({
      address: "main",
      messageId: client.messageId,
      text: "a picture",
    });
    expect(reply.images).toEqual([{ data: png.toString("base64"), mediaType: "image/png" }]);
    expect(voice).toMatchObject({ messageId: client.messageId, expired: false });
    expect(voice.voice).toEqual({ data: ogg.toString("base64"), mediaType: "audio/ogg" });
    expect(inngest.send).not.toHaveBeenCalled();
  });

  it("a client's two addresses rotated onto one conversation each get the reply and its clip", async () => {
    const client = await addClient("rotated");
    const { adapter, transport } = await adapterAndTransport();
    const context = { messageId: client.messageId };
    const sessions = await observer()(async (trx) => {
      expectOk(await accept(trx, client.token, "rotated-work", "work"));
      const { conversationId } = client;
      const channels = (
        await transportStore.findReachableChannelsForUserProfile(
          trx,
          fileDefaultUserId(),
          profileId,
        )
      ).filter((ch) => ch.channelId === channelId && ch.platformAddress.startsWith(client.id));
      expect(channels.map((ch) => ch.platformAddress).sort()).toEqual(
        [client.session, clientAddress(client.id, "work")].sort(),
      );
      await rotateSessions({ transportStore }, trx, { conversationId, channels });
      return transportStore.getActiveSessionsForConversation(trx, conversationId);
    });
    expect(sessions).toHaveLength(2);

    // The router delivers the reply to each session of the conversation.
    for (const session of sessions) {
      await adapter.deliver(session.platformAddress, { text: "to both" }, context);
      await expectDefined(adapter.sendVoice, "sendVoice")(
        session.platformAddress,
        { audio: Buffer.from(session.platformAddress), mediaType: "audio/ogg" },
        context,
      );
    }

    const page = expectOk(
      await transport.directReplies.poll(
        hashBearerToken(client.token),
        0,
        0,
        new AbortController().signal,
      ),
    );
    const byAddress = R.groupBy(page.replies, (reply) => reply.address);
    for (const session of sessions) {
      const address = expectDefined(
        session.platformAddress.split("/").at(-1),
        "the session's address",
      );
      const entries = expectDefined(byAddress[address], `${address}'s entries`);
      const reply = expectDefined(entries[0], `${address}'s reply`);
      const clip = expectDefined(entries[1], `${address}'s clip`);
      assertKind(reply, "reply");
      assertKind(clip, "voice");
      expect(clip.voice?.data).toBe(Buffer.from(session.platformAddress).toString("base64"));
    }
  });

  it("a clip deleted from the bucket comes back expired, and the position advances", async () => {
    const client = await addClient("expired");
    const { adapter, transport, attachments } = await adapterAndTransport();
    await expectDefined(adapter.sendVoice, "sendVoice")(
      client.session,
      { audio: randomBytes(16), mediaType: "audio/ogg" },
      { messageId: client.messageId },
    );
    const [entry] = await observer()((trx) =>
      transportStore.listDirectReplies(trx, { clientId: client.id, after: 0, limit: 1 }),
    );
    await attachments.delete(expectDefined(entry?.voice, "the clip").key);

    const page = expectOk(
      await transport.directReplies.poll(
        hashBearerToken(client.token),
        0,
        0,
        new AbortController().signal,
      ),
    );

    expect(page).toEqual({
      position: 1,
      replies: [
        {
          kind: "voice",
          position: 1,
          address: "main",
          messageId: client.messageId,
          voice: null,
          expired: true,
        },
      ],
    });
  });
});
