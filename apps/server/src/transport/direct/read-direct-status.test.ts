import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { err, ok } from "neverthrow";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DrizzleAgentStore, type LockedConversation } from "../../agent/store/index.js";
import type { StoredContent } from "../../agent/stored-content.js";
import type { Database, Transaction, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { mockTransportStore } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { hashBearerToken } from "../../util/bearer-token.js";
import { DrizzleTransportStore } from "../store/index.js";
import { inboundMessages } from "../store/schema.js";
import { readDirectStatus } from "./read-direct-status.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const transportStore = new DrizzleTransportStore();
const agentStore = new DrizzleAgentStore();

const TOKEN = "token-console";
const TOKEN_HASH = hashBearerToken(TOKEN);

let channelId: string;
let clientId: string;
let conv: Awaited<ReturnType<typeof seedConversation>>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

beforeEach(async () => {
  await truncateAll(db);
  conv = await seedConversation(tx);
  await tx(async (trx) => {
    channelId = (
      await transportStore.createChannel(trx, {
        type: "direct",
        credentials: {},
        identityMode: "fixed",
      })
    ).id;
    clientId = expectOk(
      await transportStore.insertDirectClient(trx, {
        name: "console",
        tokenHash: hashBearerToken(TOKEN),
      }),
    ).id;
  });
});

afterAll(async () => {
  await close();
});

/** A keyed `user` inbound on a session at `platformAddress`, as an accept writes it. */
async function inboundAt(platformAddress: string, onChannel: string): Promise<string> {
  return tx(async (trx) => {
    const { session } = await transportStore.swapSession(trx, onChannel, platformAddress, {
      conversationId: conv.conversationId,
      receive: "routed",
    });
    return (
      await transportStore.insertKeyedUserInbound(trx, {
        channelSessionId: session.id,
        conversationId: conv.conversationId,
        content: "hello",
        platformTs: new Date(),
        idempotencyKey: `direct:${randomUUID()}`,
      })
    ).id;
  });
}

function clientInbound(): Promise<string> {
  return inboundAt(`${clientId}/main`, channelId);
}

function read(inboundMessageId: string, tokenHash: string) {
  return tx((trx) =>
    readDirectStatus({ transportStore }, trx, { channelId, tokenHash, inboundMessageId }),
  );
}

async function lock(trx: Transaction): Promise<LockedConversation> {
  return expectDefined(
    await agentStore.lockConversationForTurn(trx, conv.conversationId),
    "the conversation",
  );
}

async function admit(inboundIds: ReadonlyArray<string>) {
  return tx(async (trx) =>
    agentStore.admitTurn(trx, await lock(trx), {
      executionKey: `turn:${randomUUID()}`,
      batchSource: "user",
      inboundIds,
      deferredIds: [],
      probedCooldownEpoch: null,
    }),
  );
}

async function fail(executionKey: string, failureKind: "internal" | "abandoned" | "operator") {
  await tx(async (trx) => agentStore.failTurn(trx, await lock(trx), executionKey, failureKind));
}

/** The turn's user row and an assistant row of `reply`, whose id it returns. */
async function persist(trx: Transaction, turnId: string, inboundId: string, reply: StoredContent) {
  const stamp = { ...conv.stamp, lastInboundMessageId: inboundId, firstInboundMessageId: null };
  const user = await agentStore.insertMessage(trx, {
    conversationId: conv.conversationId,
    role: "user",
    content: "hello",
    ...stamp,
  });
  await agentStore.setTurnUserMessage(trx, turnId, 0, user.id);
  const replyRow = await agentStore.insertMessage(trx, {
    conversationId: conv.conversationId,
    role: "assistant",
    content: reply,
    ...stamp,
  });
  return replyRow.id;
}

async function complete(inboundId: string, reply: StoredContent): Promise<string> {
  const turn = await admit([inboundId]);
  return tx(async (trx) => {
    const replyId = await persist(trx, turn.id, inboundId, reply);
    await agentStore.completeTurn(trx, await lock(trx), turn.id, replyId);
    return replyId;
  });
}

async function requestInterrupt(turnId: string) {
  await tx(async (trx) =>
    agentStore.requestInterrupt(trx, await lock(trx), turnId, `inbound-ready-${randomUUID()}`),
  );
}

/** A turn on the row, interrupted once its user row and closing row are written. */
async function interrupt(inboundId: string) {
  const turn = await admit([inboundId]);
  await requestInterrupt(turn.id);
  await tx(async (trx) => {
    const closing = await persist(trx, turn.id, inboundId, "Stopped to read your new message.");
    expect(await agentStore.interruptTurn(trx, await lock(trx), turn.id, closing)).toMatchObject({
      kind: "transitioned",
    });
  });
}

/** A turn on the row, released before its user row. */
async function release(inboundId: string) {
  const turn = await admit([inboundId]);
  await requestInterrupt(turn.id);
  expect(
    await tx(async (trx) => agentStore.releaseTurn(trx, await lock(trx), turn.id)),
  ).toMatchObject({ kind: "transitioned" });
}

describe("readDirectStatus", () => {
  it("reads an accepted row no turn has taken as pending", async () => {
    expect(await read(await clientInbound(), TOKEN_HASH)).toEqual(ok({ state: "pending" }));
  });

  it("reads a claimed row as running", async () => {
    const id = await clientInbound();
    await admit([id]);

    expect(await read(id, TOKEN_HASH)).toEqual(ok({ state: "running" }));
  });

  it("reads an answered row as its turn's reply id and prose", async () => {
    const id = await clientInbound();
    const messageId = await complete(id, [
      { type: "thinking", thinking: "hm", signature: "sig" },
      { type: "text", text: "Hi " },
      { type: "text", text: "there" },
    ]);

    expect(await read(id, TOKEN_HASH)).toEqual(
      ok({ state: "answered", messageId, text: "Hi there" }),
    );
  });

  it("reads a reply stored as a string as its text", async () => {
    const id = await clientInbound();
    const messageId = await complete(id, "plain reply");

    expect(await read(id, TOKEN_HASH)).toEqual(
      ok({ state: "answered", messageId, text: "plain reply" }),
    );
  });

  it("reads a reply of images only with empty text", async () => {
    const id = await clientInbound();
    const messageId = await complete(id, [
      {
        type: "image_ref",
        path: "generated/a.png",
        mediaType: "image/png",
        width: 1,
        height: 1,
        bytes: 1,
        original: { path: "generated/a.png", mediaType: "image/png" },
      },
    ]);

    expect(await read(id, TOKEN_HASH)).toEqual(ok({ state: "answered", messageId, text: "" }));
  });

  it("reads a row its failed turn released as failed, with the kind", async () => {
    const id = await clientInbound();
    const turn = await admit([id]);
    await fail(turn.executionKey, "internal");

    expect(await read(id, TOKEN_HASH)).toEqual(ok({ state: "failed", failureKind: "internal" }));
  });

  it("reads a row its abandoned turn released as failed, with the operator kind", async () => {
    const id = await clientInbound();
    const turn = await admit([id]);
    await fail(turn.executionKey, "operator");

    expect(await read(id, TOKEN_HASH)).toEqual(ok({ state: "failed", failureKind: "operator" }));
  });

  it("reads the newest turn that held the row", async () => {
    const id = await clientInbound();
    await fail((await admit([id])).executionKey, "internal");
    const retry = await admit([id]);

    expect(await read(id, TOKEN_HASH)).toEqual(ok({ state: "running" }));

    await fail(retry.executionKey, "abandoned");

    expect(await read(id, TOKEN_HASH)).toEqual(ok({ state: "failed", failureKind: "abandoned" }));
  });

  it("reads a row its interrupted turn answered as interrupted, with no reply", async () => {
    const id = await clientInbound();
    await interrupt(id);

    expect(await read(id, TOKEN_HASH)).toEqual(ok({ state: "interrupted" }));
  });

  it("reads a row its newest turn released as pending", async () => {
    const id = await clientInbound();
    await release(id);

    expect(await read(id, TOKEN_HASH)).toEqual(ok({ state: "pending" }));
  });

  it("reads a released row a later turn took as that turn's state", async () => {
    const id = await clientInbound();
    await release(id);
    const retry = await admit([id]);

    expect(await read(id, TOKEN_HASH)).toEqual(ok({ state: "running" }));

    await fail(retry.executionKey, "internal");

    expect(await read(id, TOKEN_HASH)).toEqual(ok({ state: "failed", failureKind: "internal" }));
  });

  it("reads a released row a later turn interrupted as interrupted", async () => {
    const id = await clientInbound();
    await release(id);
    await interrupt(id);

    expect(await read(id, TOKEN_HASH)).toEqual(ok({ state: "interrupted" }));
  });

  it("reads a row released after a failure as pending", async () => {
    const id = await clientInbound();
    await fail((await admit([id])).executionKey, "internal");
    await release(id);

    expect(await read(id, TOKEN_HASH)).toEqual(ok({ state: "pending" }));
  });

  it("reads a pending row whose failed turn held another row only as pending", async () => {
    const other = await clientInbound();
    await fail((await admit([other])).executionKey, "internal");

    expect(await read(await clientInbound(), TOKEN_HASH)).toEqual(ok({ state: "pending" }));
  });

  it("answers not_found for another client's row", async () => {
    const otherId = expectOk(
      await tx((trx) =>
        transportStore.insertDirectClient(trx, {
          name: "laptop",
          tokenHash: hashBearerToken("token-laptop"),
        }),
      ),
    ).id;
    const theirs = await inboundAt(`${otherId}/main`, channelId);

    expect(await read(theirs, TOKEN_HASH)).toEqual(err({ kind: "not_found" }));
    expect(await read(theirs, hashBearerToken("token-laptop"))).toEqual(ok({ state: "pending" }));
  });

  it("answers not_found for a row on an unprefixed address", async () => {
    expect(await read(await inboundAt("main", channelId), TOKEN_HASH)).toEqual(
      err({ kind: "not_found" }),
    );
  });

  it("answers not_found for the client's address on another channel", async () => {
    const otherChannel = (
      await tx((trx) =>
        transportStore.createChannel(trx, {
          type: "direct-other",
          credentials: {},
          identityMode: "fixed",
        }),
      )
    ).id;

    expect(await read(await inboundAt(`${clientId}/main`, otherChannel), TOKEN_HASH)).toEqual(
      err({ kind: "not_found" }),
    );
  });

  it.each([
    ["an unknown id", "0190f5a0-0000-7000-8000-000000000000"],
    ["an id that is no UUID", "not-a-uuid"],
    ["an upper-case UUID", "0190F5A0-0000-7000-8000-000000000000"],
  ])("answers not_found for %s", async (_label, id) => {
    expect(await read(id, TOKEN_HASH)).toEqual(err({ kind: "not_found" }));
  });

  it("answers unauthorized for an unknown token", async () => {
    const id = await clientInbound();

    expect(await read(id, hashBearerToken("nope"))).toEqual(err({ kind: "unauthorized" }));
  });

  it("answers unauthorized for a revoked client's token", async () => {
    const id = await clientInbound();
    expectOk(
      await tx((trx) =>
        transportStore.revokeDirectClient(trx, { name: "console", now: new Date() }),
      ),
    );

    expect(await read(id, TOKEN_HASH)).toEqual(err({ kind: "unauthorized" }));
  });

  it("answers unauthorized for a rotated-out token, and reads with the new one", async () => {
    const id = await clientInbound();
    expectOk(
      await tx((trx) =>
        transportStore.rotateDirectClientToken(trx, {
          name: "console",
          tokenHash: hashBearerToken("token-new"),
        }),
      ),
    );

    expect(await read(id, TOKEN_HASH)).toEqual(err({ kind: "unauthorized" }));
    expect(await read(id, hashBearerToken("token-new"))).toEqual(ok({ state: "pending" }));
  });

  it("throws on a keyed row held legacy, which only turn batching's backfill writes", async () => {
    const id = await clientInbound();
    await db
      .update(inboundMessages)
      .set({ batchStatus: "legacy" })
      .where(eq(inboundMessages.id, id));

    await expect(read(id, TOKEN_HASH)).rejects.toThrow(/legacy/);
  });

  it("throws on an answered row whose turn is not completed", async () => {
    const id = await clientInbound();
    await admit([id]);
    await db
      .update(inboundMessages)
      .set({ batchStatus: "answered" })
      .where(eq(inboundMessages.id, id));

    await expect(read(id, TOKEN_HASH)).rejects.toThrow(/not ended/);
  });

  it("throws on a pending row whose newest turn is interrupted, which answers its rows", async () => {
    const id = await clientInbound();
    await interrupt(id);
    await db
      .update(inboundMessages)
      .set({ batchStatus: "pending", turnId: null })
      .where(eq(inboundMessages.id, id));

    await expect(read(id, TOKEN_HASH)).rejects.toThrow(/interrupted/);
  });

  it("throws on a keyed row held exempt, which only a pipeline row carries", async () => {
    // A `user` row on a session can't be exempt (chk_inbound_batch_exempt), so the read is stubbed.
    const stubbed = mockTransportStore({
      findActiveDirectClient: vi.fn().mockResolvedValue({ id: clientId }),
      findClientInbound: vi.fn().mockResolvedValue({
        conversationId: conv.conversationId,
        batchStatus: "exempt",
        turnId: null,
      }),
    });
    const id = "0190f5a0-0000-7000-8000-000000000000";

    await expect(
      tx((trx) =>
        readDirectStatus({ transportStore: stubbed }, trx, {
          channelId,
          tokenHash: TOKEN_HASH,
          inboundMessageId: id,
        }),
      ),
    ).rejects.toThrow(/exempt/);
  });
});
