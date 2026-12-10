import { eq } from "drizzle-orm";
import { err } from "neverthrow";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DrizzleAgentStore } from "../../agent/store/index.js";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents as owedEventsTable } from "../../temporal/store/schema.js";
import { expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { hashBearerToken } from "../../util/bearer-token.js";
import { DrizzleTransportStore } from "../store/index.js";
import { channelSessions, inboundMessages } from "../store/schema.js";
import { type AcceptKeyedArgs, acceptKeyed } from "./accept-keyed.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const transportStore = new DrizzleTransportStore();
const agentStore = new DrizzleAgentStore();
const owedEvents = new DrizzleOwedEventStore();
const deps = { transportStore, agentStore, owedEvents };

let channelId: string;
let profileId: string;
let clientId: string;

const TOKEN = "token-console";
const SENT_AT = new Date("2026-12-10T09:00:00.123Z");

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

beforeEach(async () => {
  await truncateAll(db);
  await tx(async (trx) => {
    const userId = (await agentStore.createUser(trx)).id;
    profileId = expectOk(
      await agentStore.createProfile(trx, {
        userId: null,
        name: "assistant",
        basePrompt: "p",
        model: "m",
        toolSet: [],
      }),
    ).id;
    channelId = (
      await transportStore.createChannel(trx, {
        type: "direct",
        credentials: {},
        identityMode: "fixed",
      })
    ).id;
    await transportStore.createWildcardIdentity(trx, { userId, channelId });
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

function args(overrides: Partial<AcceptKeyedArgs> = {}): AcceptKeyedArgs {
  return {
    channelId,
    tokenHash: hashBearerToken(TOKEN),
    address: "main",
    text: "hello",
    platformTs: SENT_AT,
    idempotencyKey: "key-1",
    idleTimeoutMs: 0,
    defaultProfileId: profileId,
    receive: "routed",
    ...overrides,
  };
}

function accept(overrides: Partial<AcceptKeyedArgs> = {}) {
  return tx((trx) => acceptKeyed(deps, trx, args(overrides)));
}

async function counts() {
  return {
    inbounds: (await db.select({ id: inboundMessages.id }).from(inboundMessages)).length,
    sessions: (await db.select({ id: channelSessions.id }).from(channelSessions)).length,
    owed: (await db.select({ id: owedEventsTable.id }).from(owedEventsTable)).length,
  };
}

describe("acceptKeyed", () => {
  it("writes the keyed inbound on the client's session and owes its inbound/arrived", async () => {
    const accepted = expectOk(await accept());

    expect(accepted.replayed).toBe(false);
    const [row] = await db
      .select()
      .from(inboundMessages)
      .where(eq(inboundMessages.id, accepted.inboundMessageId));
    expect(row).toMatchObject({
      conversationId: accepted.conversationId,
      content: "hello",
      platformTs: SENT_AT,
      source: "user",
      idempotencyKey: `direct:${clientId}:key-1`,
      batchStatus: "pending",
    });
    const [session] = await db.select().from(channelSessions);
    expect(session).toMatchObject({
      id: row?.channelSessionId,
      channelId,
      platformAddress: `${clientId}/main`,
      conversationId: accepted.conversationId,
      status: "active",
    });
    const [owed] = await db.select({ eventId: owedEventsTable.eventId }).from(owedEventsTable);
    expect(owed?.eventId).toContain(accepted.inboundMessageId);
  });

  it("puts a second key at the same address on the same session", async () => {
    const first = expectOk(await accept());
    const second = expectOk(await accept({ idempotencyKey: "key-2", text: "again" }));

    expect(second.conversationId).toBe(first.conversationId);
    expect(second.inboundMessageId).not.toBe(first.inboundMessageId);
    expect(await counts()).toEqual({ inbounds: 2, sessions: 1, owed: 2 });
  });

  it("replays a seen key with the stored ids and writes nothing", async () => {
    const first = expectOk(await accept());

    expect(expectOk(await accept())).toEqual({ ...first, replayed: true });
    expect(await counts()).toEqual({ inbounds: 1, sessions: 1, owed: 1 });
  });

  it.each([
    ["an emoji", "hello 👋🏽", "café ☕"],
    ["a combining sequence", "e\u0301 and n\u0303", "a\u0308ddress"],
  ])("replays a well-formed non-ASCII payload with %s", async (_label, text, address) => {
    const first = expectOk(await accept({ text, address }));

    expect(expectOk(await accept({ text, address }))).toEqual({ ...first, replayed: true });
  });

  it("compares the time as an instant, whatever offset the replay spells it in", async () => {
    expectOk(await accept());
    const sameInstant = new Date("2026-12-10T10:00:00.123+01:00");

    expect(expectOk(await accept({ platformTs: sameInstant })).replayed).toBe(true);
  });

  it.each([
    ["text", { text: "hello!" }],
    ["sentAt", { platformTs: new Date(SENT_AT.getTime() + 1) }],
    ["address", { address: "other" }],
  ])("refuses a key reused with a different %s and writes nothing", async (_field, changed) => {
    expectOk(await accept());

    expect(await accept(changed)).toEqual(err({ kind: "payload_mismatch" }));
    expect(await counts()).toEqual({ inbounds: 1, sessions: 1, owed: 1 });
  });

  it("scopes keys and addresses by client", async () => {
    const otherToken = "token-laptop";
    const otherId = expectOk(
      await tx((trx) =>
        transportStore.insertDirectClient(trx, {
          name: "laptop",
          tokenHash: hashBearerToken(otherToken),
        }),
      ),
    ).id;
    const mine = expectOk(await accept());
    const theirs = expectOk(await accept({ tokenHash: hashBearerToken(otherToken) }));

    expect(theirs.replayed).toBe(false);
    expect(theirs.conversationId).not.toBe(mine.conversationId);
    const addresses = await db
      .select({ address: channelSessions.platformAddress })
      .from(channelSessions);
    expect(addresses.map((a) => a.address).sort()).toEqual(
      [`${clientId}/main`, `${otherId}/main`].sort(),
    );
  });

  it("refuses an unknown token as unauthorized and writes nothing", async () => {
    expect(await accept({ tokenHash: hashBearerToken("nope") })).toEqual(
      err({ kind: "unauthorized" }),
    );
    expect(await counts()).toEqual({ inbounds: 0, sessions: 0, owed: 0 });
  });

  it("refuses a revoked client's token, a replay included", async () => {
    expectOk(await accept());
    expectOk(
      await tx((trx) =>
        transportStore.revokeDirectClient(trx, { name: "console", now: new Date() }),
      ),
    );

    expect(await accept()).toEqual(err({ kind: "unauthorized" }));
    expect(await accept({ idempotencyKey: "key-2" })).toEqual(err({ kind: "unauthorized" }));
    expect(await counts()).toEqual({ inbounds: 1, sessions: 1, owed: 1 });
  });

  it("refuses a rotated-out token and accepts the new one", async () => {
    expectOk(
      await tx((trx) =>
        transportStore.rotateDirectClientToken(trx, {
          name: "console",
          tokenHash: hashBearerToken("token-new"),
        }),
      ),
    );

    expect(await accept()).toEqual(err({ kind: "unauthorized" }));
    expect(expectOk(await accept({ tokenHash: hashBearerToken("token-new") })).replayed).toBe(
      false,
    );
  });

  it("refuses identity_rejected when the channel admits no sender, writing nothing", async () => {
    const mappedId = (
      await tx((trx) =>
        transportStore.createChannel(trx, {
          type: "direct-mapped",
          credentials: {},
          identityMode: "mapped",
        }),
      )
    ).id;

    expect(await accept({ channelId: mappedId })).toEqual(err({ kind: "identity_rejected" }));
    expect(await counts()).toEqual({ inbounds: 0, sessions: 0, owed: 0 });
  });

  it("opens a new session when the address's session was closed", async () => {
    const first = expectOk(await accept());
    await tx((trx) => transportStore.closeActiveSession(trx, channelId, `${clientId}/main`));

    const second = expectOk(await accept({ idempotencyKey: "key-2" }));

    expect(second.conversationId).not.toBe(first.conversationId);
    expect(await counts()).toMatchObject({ inbounds: 2, sessions: 2 });
  });
});
