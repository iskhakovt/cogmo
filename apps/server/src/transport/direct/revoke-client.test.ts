import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DrizzleAgentStore } from "../../agent/store/index.js";
import type { Database, Transactor } from "../../db/index.js";
import { expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleTransportStore } from "../store/index.js";
import { channelSessions } from "../store/schema.js";
import { addDirectClient } from "./add-client.js";
import { clientAddress } from "./client-address.js";
import { revokeDirectClient } from "./revoke-client.js";

const NOW = new Date("2026-12-23T12:00:00.000Z");
const transportStore = new DrizzleTransportStore();
const agentStore = new DrizzleAgentStore();

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let channelId: string;
let conversationId: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterAll(async () => {
  await close();
});

beforeEach(async () => {
  await truncateAll(db);
  await tx(async (trx) => {
    const { id: userId } = await agentStore.createUser(trx);
    const { id: profileId } = expectOk(
      await agentStore.createProfile(trx, {
        userId: null,
        name: "p",
        basePrompt: "p",
        model: "m",
        toolSet: [],
      }),
    );
    channelId = (
      await transportStore.createChannel(trx, {
        type: "direct",
        credentials: {},
        identityMode: "fixed",
      })
    ).id;
    conversationId = (
      await agentStore.createConversation(trx, { userId, profileId, isPrivate: true })
    ).id;
  });
});

async function addClient(name: string): Promise<string> {
  return expectOk(await addDirectClient({ runInTx: tx, transportStore }, { name })).id;
}

function openSession(platformAddress: string, channel = channelId) {
  return tx((trx) =>
    transportStore.swapSession(trx, channel, platformAddress, {
      conversationId,
      receive: "routed",
    }),
  );
}

async function statuses(): Promise<Record<string, string>> {
  const rows = await db
    .select({ address: channelSessions.platformAddress, status: channelSessions.status })
    .from(channelSessions);
  return Object.fromEntries(rows.map(({ address, status }) => [address, status]));
}

describe("revokeDirectClient", () => {
  it("closes every session of the client and no other's", async () => {
    const revoked = await addClient("console");
    const kept = await addClient("laptop");
    await openSession(clientAddress(revoked, "main"));
    await openSession(clientAddress(revoked, "work"));
    await openSession(clientAddress(kept, "main"));
    await openSession("chat-42");

    expectOk(
      await revokeDirectClient({ runInTx: tx, transportStore }, { name: "console", now: NOW }),
    );

    expect(await statuses()).toEqual({
      [clientAddress(revoked, "main")]: "closed",
      [clientAddress(revoked, "work")]: "closed",
      [clientAddress(kept, "main")]: "active",
      "chat-42": "active",
    });
  });

  it("leaves another channel's session at the same address open", async () => {
    const client = await addClient("console");
    const web = await tx((trx) =>
      transportStore.createChannel(trx, { type: "web", credentials: {}, identityMode: "fixed" }),
    );
    await openSession(clientAddress(client, "main"), web.id);

    expectOk(
      await revokeDirectClient({ runInTx: tx, transportStore }, { name: "console", now: NOW }),
    );

    expect(await statuses()).toEqual({ [clientAddress(client, "main")]: "active" });
  });

  it("closes nothing for a name no active client has", async () => {
    const client = await addClient("console");
    await openSession(clientAddress(client, "main"));

    const revoked = await revokeDirectClient(
      { runInTx: tx, transportStore },
      { name: "ghost", now: NOW },
    );

    expect(revoked._unsafeUnwrapErr()).toEqual({ kind: "not_found" });
    expect(await statuses()).toEqual({ [clientAddress(client, "main")]: "active" });
  });
});
