/// <reference path="../../../test/vitest.d.ts" />

/**
 * `revokeDirectClient` against a rotation of the client's sessions, on two
 * real connections: PGlite has one, so the unit tier can't race them. A
 * rotation takes a user's addresses in order.
 */

import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { DrizzleAgentStore } from "../../agent/store/index.js";
import * as schema from "../../db/schemas.js";
import { type Transaction, transactor } from "../../db/transactor.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../../test/integration-file.js";
import { DrizzleTransportStore } from "../store/index.js";
import { channelSessions, channels } from "../store/schema.js";
import { addDirectClient } from "./add-client.js";
import { clientAddress } from "./client-address.js";
import { revokeDirectClient } from "./revoke-client.js";

const transportStore = new DrizzleTransportStore();
const agentStore = new DrizzleAgentStore();

let rotationSql: ReturnType<typeof postgres>;
let revokeSql: ReturnType<typeof postgres>;
let observerSql: ReturnType<typeof postgres>;

beforeAll(() => {
  rotationSql = postgres(fileDatabaseUrl(), { max: 1 });
  revokeSql = postgres(fileDatabaseUrl(), { max: 1 });
  observerSql = postgres(fileDatabaseUrl(), { max: 1 });
});

afterAll(async () => {
  await Promise.all([rotationSql.end(), revokeSql.end(), observerSql.end()]);
});

it("waits for a rotation that holds the first of the client's sessions", async () => {
  const observer = drizzle(observerSql, { schema });
  const runInTx = transactor(observer);
  const [pidRow] = await revokeSql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  const { pid } = expectDefined(pidRow, "the revoke's pid");
  const [direct] = await observer
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.type, "direct"));
  const channelId = expectDefined(direct, "the seeded direct channel").id;
  const { id: clientId } = expectOk(
    await addDirectClient({ runInTx, transportStore }, { name: "console" }),
  );
  const conversationId = await runInTx(async (trx) => {
    const { id: profileId } = expectOk(
      await agentStore.createProfile(trx, {
        userId: null,
        name: "revoke-race",
        basePrompt: "p",
        model: "m",
        toolSet: [],
      }),
    );
    const userId = fileDefaultUserId();
    return (await agentStore.createConversation(trx, { userId, profileId, isPrivate: true })).id;
  });
  const swap = (trx: Transaction, address: string) =>
    transportStore.swapSession(trx, channelId, clientAddress(clientId, address), {
      conversationId,
      receive: "routed",
    });
  // The second address's row comes first in the table, which a plain UPDATE follows.
  await runInTx((trx) => swap(trx, "b"));
  await runInTx((trx) => swap(trx, "a"));

  const revoking = await drizzle(rotationSql, { schema }).transaction(
    async (trx) => {
      await swap(trx, "a");
      const revoke = Promise.allSettled([
        revokeDirectClient(
          { runInTx: transactor(drizzle(revokeSql, { schema })), transportStore },
          { name: "console", now: new Date() },
        ),
      ]);
      await vi.waitFor(
        async () => {
          const [activity] = await observerSql<{ wait: string | null }[]>`
            SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid = ${pid}`;
          expect(activity?.wait).toBe("Lock");
        },
        { timeout: 5_000, interval: 10 },
      );
      await swap(trx, "b");
      return { revoke };
    },
    { isolationLevel: "repeatable read" },
  );

  const [revoked] = await revoking.revoke;
  expect(revoked.status).toBe("fulfilled");
  expect(
    await observer
      .select({ address: channelSessions.platformAddress })
      .from(channelSessions)
      .where(
        and(
          eq(channelSessions.conversationId, conversationId),
          eq(channelSessions.status, "active"),
        ),
      ),
  ).toEqual([]);
});
