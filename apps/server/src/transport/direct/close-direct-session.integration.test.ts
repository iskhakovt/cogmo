/// <reference path="../../../test/vitest.d.ts" />

/**
 * `closeDirectSession` raced against a revoke on two real connections
 * (design/transport/direct-ingress.md → Failure modes): PGlite has one
 * connection, so the unit tier cannot. The winner holds its write uncommitted
 * until the loser, run through the transactor, waits on a lock; the loser's
 * REPEATABLE READ snapshot then predates the winner's commit.
 */

import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DrizzleAgentStore } from "../../agent/store/index.js";
import * as schema from "../../db/schemas.js";
import { type Transaction, transactor } from "../../db/transactor.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../../test/integration-file.js";
import { hashBearerToken } from "../../util/bearer-token.js";
import { DrizzleTransportStore } from "../store/index.js";
import { channelSessions } from "../store/schema.js";
import { closeDirectSession } from "./close-direct-session.js";

const PREFIX = `it-${randomBytes(4).toString("hex")}-`;
const transportStore = new DrizzleTransportStore();
const agentStore = new DrizzleAgentStore();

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

/** A fresh client with an active session at `<id>/main`. */
async function clientWithSession(label: string) {
  const name = `${PREFIX}${label}`.slice(0, 32);
  const token = `${PREFIX}${label}-token`;
  return observer()(async (trx) => {
    const { id } = expectOk(
      await transportStore.insertDirectClient(trx, { name, tokenHash: hashBearerToken(token) }),
    );
    const conversation = await agentStore.createConversation(trx, {
      userId: fileDefaultUserId(),
      profileId,
      isPrivate: true,
    });
    await transportStore.swapSession(trx, channelId, `${id}/main`, {
      conversationId: conversation.id,
      receive: "routed",
    });
    return { id, name, token };
  });
}

function closing(token: string) {
  return (trx: Transaction) =>
    closeDirectSession({ transportStore }, trx, {
      channelId,
      tokenHash: hashBearerToken(token),
      address: "main",
    });
}

/**
 * The winner runs `winner` and commits once `loser`, run through the
 * transactor, is waiting on a lock the winner holds.
 */
async function race<W, T>(
  winner: (trx: Transaction) => Promise<W>,
  loser: (trx: Transaction) => Promise<T>,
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
      await vi.waitFor(
        async () => {
          const [activity] = await observerSql<{ wait: string | null }[]>`
            SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid = ${loserPid}`;
          expect(activity?.wait).toBe("Lock");
        },
        { timeout: 5_000, interval: 10 },
      );
      return { won, outcome };
    },
    { isolationLevel: "repeatable read" },
  );
  return { winner: won, loser: await outcome, attempts };
}

async function sessionStatus(clientId: string) {
  return drizzle(observerSql, { schema })
    .select({ status: channelSessions.status })
    .from(channelSessions)
    .where(eq(channelSessions.platformAddress, `${clientId}/main`));
}

describe("closeDirectSession against a concurrent revoke (real Postgres)", () => {
  it("revoke vs close: the close waits on the client lock, retries past 40001 and is refused", async () => {
    const client = await clientWithSession("revoke");

    const { loser, attempts } = await race(
      (trx) => transportStore.revokeDirectClient(trx, { name: client.name, now: new Date() }),
      closing(client.token),
    );

    assertKind(loser, "fulfilled");
    expect(loser.value._unsafeUnwrapErr()).toEqual({ kind: "unauthorized" });
    expect(attempts).toBe(2);
    expect(await sessionStatus(client.id)).toEqual([{ status: "active" }]);
  });

  it("close vs revoke: the revoke waits for the close, which commits first", async () => {
    const client = await clientWithSession("close-first");

    const { winner, loser, attempts } = await race(closing(client.token), (trx) =>
      transportStore.revokeDirectClient(trx, { name: client.name, now: new Date() }),
    );

    expect(winner._unsafeUnwrap().closedSessionId).toEqual(expect.any(String));
    assertKind(loser, "fulfilled");
    expect(loser.value.isOk()).toBe(true);
    expect(attempts).toBe(1);
    expect(await sessionStatus(client.id)).toEqual([{ status: "closed" }]);
  });
});
