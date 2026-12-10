/// <reference path="../../../test/vitest.d.ts" />

/**
 * `acceptKeyed` raced on two real connections (design/transport/direct-ingress.md
 * → Failure modes): PGlite has one connection, so the unit tier cannot. The
 * winner holds its writes uncommitted until the loser, run through the
 * transactor, waits on a lock; the loser's REPEATABLE READ snapshot then
 * predates the winner's commit.
 */

import { randomBytes } from "node:crypto";
import { eq, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DrizzleAgentStore } from "../../agent/store/index.js";
import * as schema from "../../db/schemas.js";
import { type Transaction, transactor } from "../../db/transactor.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../../test/integration-file.js";
import { hashBearerToken } from "../../util/bearer-token.js";
import { DrizzleTransportStore } from "../store/index.js";
import { channelSessions, inboundMessages } from "../store/schema.js";
import { type AcceptKeyedArgs, acceptKeyed } from "./accept-keyed.js";

const PREFIX = `it-${randomBytes(4).toString("hex")}-`;
const transportStore = new DrizzleTransportStore();
const agentStore = new DrizzleAgentStore();
const deps = { transportStore, agentStore, owedEvents: new DrizzleOwedEventStore() };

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

/** A fresh client; returns its id, name and raw token. */
async function addClient(label: string) {
  const name = `${PREFIX}${label}`.slice(0, 32);
  const token = `${PREFIX}${label}-token`;
  const { id } = expectOk(
    await observer()((trx) =>
      transportStore.insertDirectClient(trx, { name, tokenHash: hashBearerToken(token) }),
    ),
  );
  return { id, name, token };
}

function acceptArgs(token: string, overrides: Partial<AcceptKeyedArgs>): AcceptKeyedArgs {
  return {
    channelId,
    tokenHash: hashBearerToken(token),
    address: "main",
    text: "hello",
    platformTs: new Date("2026-12-10T09:00:00.000Z"),
    idempotencyKey: "key-1",
    idleTimeoutMs: 0,
    defaultProfileId: profileId,
    receive: "routed",
    ...overrides,
  };
}

function accepting(token: string, overrides: Partial<AcceptKeyedArgs>) {
  return (trx: Transaction) => acceptKeyed(deps, trx, acceptArgs(token, overrides));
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

async function rowsOf(clientId: string) {
  const db = drizzle(observerSql, { schema });
  const sessions = await db
    .select({ id: channelSessions.id, address: channelSessions.platformAddress })
    .from(channelSessions)
    .where(like(channelSessions.platformAddress, `${clientId}/%`));
  const inbounds = await db
    .select({ id: inboundMessages.id, sessionId: inboundMessages.channelSessionId })
    .from(inboundMessages)
    .where(like(inboundMessages.idempotencyKey, `direct:${clientId}:%`));
  return { sessions, inbounds };
}

describe("acceptKeyed against a concurrent writer (real Postgres)", () => {
  it("revoke vs accept: the accept waits on the client lock, retries past 40001 and is refused", async () => {
    const client = await addClient("revoke");

    const { loser, attempts } = await race(
      (trx) => transportStore.revokeDirectClient(trx, { name: client.name, now: new Date() }),
      accepting(client.token, {}),
    );

    assertKind(loser, "fulfilled");
    expect(loser.value._unsafeUnwrapErr()).toEqual({ kind: "unauthorized" });
    expect(attempts).toBe(2);
    expect(await rowsOf(client.id)).toEqual({ sessions: [], inbounds: [] });
  });

  it("rotate vs accept: the old token's accept retries past 40001 and is refused", async () => {
    const client = await addClient("rotate");

    const { loser, attempts } = await race(
      (trx) =>
        transportStore.rotateDirectClientToken(trx, {
          name: client.name,
          tokenHash: hashBearerToken(`${client.token}-new`),
        }),
      accepting(client.token, {}),
    );

    assertKind(loser, "fulfilled");
    expect(loser.value._unsafeUnwrapErr()).toEqual({ kind: "unauthorized" });
    expect(attempts).toBe(2);
    expect(await rowsOf(client.id)).toEqual({ sessions: [], inbounds: [] });
  });

  it("accept vs revoke: the revoke waits for the accept, which commits first", async () => {
    const client = await addClient("accept-first");

    const { winner, loser, attempts } = await race(accepting(client.token, {}), (trx) =>
      transportStore.revokeDirectClient(trx, { name: client.name, now: new Date() }),
    );

    expect(winner._unsafeUnwrap()).toMatchObject({ replayed: false });
    assertKind(loser, "fulfilled");
    expect(loser.value.isOk()).toBe(true);
    expect(attempts).toBe(1);
    expect((await rowsOf(client.id)).inbounds).toHaveLength(1);
  });

  it("one key at one unused address: the loser rolls back its session and replays", async () => {
    const client = await addClient("same-address");

    const { winner, loser, attempts } = await race(
      accepting(client.token, {}),
      accepting(client.token, {}),
    );

    const won = winner._unsafeUnwrap();
    assertKind(loser, "fulfilled");
    expect(loser.value._unsafeUnwrap()).toEqual({ ...won, replayed: true });
    expect(attempts).toBe(2);
    const rows = await rowsOf(client.id);
    expect(rows.sessions).toHaveLength(1);
    expect(rows.inbounds).toHaveLength(1);
  });

  it("one key at two unused addresses: one row, one session, the loser refused from its retry", async () => {
    const client = await addClient("two-addresses");

    const { winner, loser, attempts } = await race(
      accepting(client.token, { address: "a" }),
      accepting(client.token, { address: "b" }),
    );

    const won = winner._unsafeUnwrap();
    assertKind(loser, "fulfilled");
    expect(loser.value._unsafeUnwrapErr()).toEqual({ kind: "payload_mismatch" });
    expect(attempts).toBe(2);
    const rows = await rowsOf(client.id);
    expect(rows.sessions).toEqual([{ id: expect.any(String), address: `${client.id}/a` }]);
    expect(rows.inbounds).toEqual([{ id: won.inboundMessageId, sessionId: rows.sessions[0]?.id }]);
  });

  it("a close during an accept at its session: the accept retries and opens a new session", async () => {
    const client = await addClient("close");
    const first = expectOk(await observer()(accepting(client.token, {})));

    const { loser, attempts } = await race(
      (trx) => transportStore.closeActiveSession(trx, channelId, `${client.id}/main`),
      accepting(client.token, { idempotencyKey: "key-2" }),
    );

    assertKind(loser, "fulfilled");
    const second = loser.value._unsafeUnwrap();
    expect(second.conversationId).not.toBe(first.conversationId);
    expect(attempts).toBe(2);
    const db = drizzle(observerSql, { schema });
    const active = await db
      .select({ id: channelSessions.id })
      .from(channelSessions)
      .where(eq(channelSessions.platformAddress, `${client.id}/main`));
    expect(active).toHaveLength(2);
  });
});
