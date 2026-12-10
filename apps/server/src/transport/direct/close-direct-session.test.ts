import { randomUUID } from "node:crypto";
import { err, ok } from "neverthrow";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { hashBearerToken } from "../../util/bearer-token.js";
import { DrizzleTransportStore } from "../store/index.js";
import { channelSessions, inboundMessages } from "../store/schema.js";
import { closeDirectSession } from "./close-direct-session.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const transportStore = new DrizzleTransportStore();

const TOKEN = "token-console";
const TOKEN_HASH = hashBearerToken(TOKEN);

let channelId: string;
let clientId: string;
let conversationId: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

beforeEach(async () => {
  await truncateAll(db);
  ({ conversationId } = await seedConversation(tx));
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

/** An active session at `platformAddress` holding one pending inbound; its id. */
async function sessionAt(platformAddress: string): Promise<string> {
  return tx(async (trx) => {
    const { session } = await transportStore.swapSession(trx, channelId, platformAddress, {
      conversationId,
      receive: "routed",
    });
    await transportStore.insertKeyedUserInbound(trx, {
      channelSessionId: session.id,
      conversationId,
      content: "hello",
      platformTs: new Date(),
      idempotencyKey: `direct:${randomUUID()}`,
    });
    return session.id;
  });
}

function closeAt(address: string, tokenHash: string) {
  return tx((trx) =>
    closeDirectSession({ transportStore }, trx, { channelId, tokenHash, address }),
  );
}

async function statuses() {
  const rows = await db
    .select({ address: channelSessions.platformAddress, status: channelSessions.status })
    .from(channelSessions);
  return Object.fromEntries(rows.map((r) => [r.address, r.status]));
}

describe("closeDirectSession", () => {
  it("closes the client's active session at the address and keeps its rows", async () => {
    const sessionId = await sessionAt(`${clientId}/main`);

    expect(await closeAt("main", TOKEN_HASH)).toEqual(ok({ closedSessionId: sessionId }));
    expect(await statuses()).toEqual({ [`${clientId}/main`]: "closed" });
    const inbound = await db.select({ status: inboundMessages.batchStatus }).from(inboundMessages);
    expect(inbound).toEqual([{ status: "pending" }]);
  });

  it("answers null when the address has no active session", async () => {
    await sessionAt(`${clientId}/main`);
    expectOk(await closeAt("main", TOKEN_HASH));

    expect(await closeAt("main", TOKEN_HASH)).toEqual(ok({ closedSessionId: null }));
    expect(await closeAt("never-used", TOKEN_HASH)).toEqual(ok({ closedSessionId: null }));
  });

  it("touches no other client's session and no unprefixed one at the same address", async () => {
    const otherId = expectOk(
      await tx((trx) =>
        transportStore.insertDirectClient(trx, {
          name: "laptop",
          tokenHash: hashBearerToken("token-laptop"),
        }),
      ),
    ).id;
    await sessionAt(`${otherId}/main`);
    await sessionAt("main");

    expect(await closeAt("main", TOKEN_HASH)).toEqual(ok({ closedSessionId: null }));
    expect(await statuses()).toEqual({ [`${otherId}/main`]: "active", main: "active" });
  });

  it("refuses an unknown token as unauthorized and closes nothing", async () => {
    await sessionAt(`${clientId}/main`);

    expect(await closeAt("main", hashBearerToken("nope"))).toEqual(err({ kind: "unauthorized" }));
    expect(await statuses()).toEqual({ [`${clientId}/main`]: "active" });
  });

  it("refuses a rotated-out token and closes nothing", async () => {
    await sessionAt(`${clientId}/main`);
    expectOk(
      await tx((trx) =>
        transportStore.rotateDirectClientToken(trx, {
          name: "console",
          tokenHash: hashBearerToken("token-new"),
        }),
      ),
    );

    expect(await closeAt("main", TOKEN_HASH)).toEqual(err({ kind: "unauthorized" }));
    expect(await statuses()).toEqual({ [`${clientId}/main`]: "active" });
  });

  it("refuses a revoked client's token and closes nothing", async () => {
    await sessionAt(`${clientId}/main`);
    expectOk(
      await tx((trx) =>
        transportStore.revokeDirectClient(trx, { name: "console", now: new Date() }),
      ),
    );

    expect(await closeAt("main", TOKEN_HASH)).toEqual(err({ kind: "unauthorized" }));
    expect(await statuses()).toEqual({ [`${clientId}/main`]: "active" });
  });
});
