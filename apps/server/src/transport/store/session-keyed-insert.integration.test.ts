/// <reference path="../../../test/vitest.d.ts" />

/**
 * Session and boundary-hold writes raced on two real connections against
 * `uq_sessions_active_address`, the row lock `emit` takes and the hold's row:
 * PGlite has one connection, so the unit tier cannot. The loser's REPEATABLE READ snapshot
 * predates the winner's commit, so its statement raises `40001` and the
 * transactor retries it onto the committed state
 * (design/transport/sessions.md → Lifecycle).
 */

import { randomBytes } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { DrizzleAgentStore } from "../../agent/store/index.js";
import { conversations, profiles } from "../../agent/store/schema.js";
import { findPgErrorByCode } from "../../db/pg-errors.js";
import * as schema from "../../db/schemas.js";
import { type Transaction, transactor } from "../../db/transactor.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../../test/integration-file.js";
import { DrizzleTransportStore } from "./index.js";
import { channelSessions, channels, inboundMessages } from "./schema.js";

const PREFIX = `it-${randomBytes(4).toString("hex")}-`;
const store = new DrizzleTransportStore();
const agentStore = new DrizzleAgentStore();

let winnerSql: ReturnType<typeof postgres>;
let loserSql: ReturnType<typeof postgres>;
let observerSql: ReturnType<typeof postgres>;
let loserPid: number;
let channelId: string;
let profileId: string;
let conversationIds: string[];

beforeAll(async () => {
  // One backend per client, so the loser's transaction runs on the pid polled below.
  winnerSql = postgres(fileDatabaseUrl(), { max: 1 });
  loserSql = postgres(fileDatabaseUrl(), { max: 1 });
  observerSql = postgres(fileDatabaseUrl(), { max: 1 });
  const [row] = await loserSql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  loserPid = expectDefined(row, "loser pid").pid;

  await observer()(async (trx) => {
    channelId = (
      await store.createChannel(trx, {
        type: `${PREFIX}channel`,
        credentials: {},
        identityMode: "mapped",
      })
    ).id;
    profileId = (
      await agentStore
        .createProfile(trx, {
          userId: null,
          name: `${PREFIX}profile`,
          basePrompt: "p",
          model: "m",
          toolSet: [],
        })
        .then(expectOk)
    ).id;
    const userId = fileDefaultUserId();
    conversationIds = [];
    for (const _ of [0, 1]) {
      const conv = await agentStore.createConversation(trx, { userId, profileId, isPrivate: true });
      conversationIds.push(conv.id);
    }
  });
});

afterAll(async () => {
  await observer()(async (trx) => {
    await trx.delete(channelSessions).where(eq(channelSessions.channelId, channelId));
    await trx.delete(channels).where(eq(channels.id, channelId));
    await trx.delete(conversations).where(inArray(conversations.id, conversationIds));
    await trx.delete(profiles).where(eq(profiles.id, profileId));
  });
  await Promise.all([winnerSql.end(), loserSql.end(), observerSql.end()]);
});

function observer() {
  return transactor(drizzle(observerSql, { schema }));
}

function conversation(index: 0 | 1): string {
  return expectDefined(conversationIds[index], "conversation");
}

/**
 * The winner runs `winner` and commits once `loser`, run through the
 * transactor, is waiting on the winner's uncommitted write.
 */
async function race<W, T>(
  winner: (trx: Transaction) => Promise<W>,
  loser: (trx: Transaction) => Promise<T>,
) {
  let attempts = 0;
  const { won, outcome } = await drizzle(winnerSql, { schema }).transaction(async (trx) => {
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
  });
  return { winner: won, loser: await outcome, attempts };
}

function swapOnto(platformAddress: string, index: 0 | 1) {
  return (trx: Transaction) =>
    store.swapSession(trx, channelId, platformAddress, {
      conversationId: conversation(index),
      receive: "routed",
    });
}

async function activeIds(platformAddress: string): Promise<string[]> {
  const rows = await drizzle(observerSql, { schema })
    .select({ id: channelSessions.id })
    .from(channelSessions)
    .where(
      and(
        eq(channelSessions.channelId, channelId),
        eq(channelSessions.platformAddress, platformAddress),
        eq(channelSessions.status, "active"),
      ),
    );
  return rows.map((row) => row.id);
}

describe("session writes against a concurrent writer (real Postgres)", () => {
  it("swap vs swap: the loser retries past 40001 and closes the winner's row", async () => {
    const address = `${PREFIX}swap`;
    const { winner, loser, attempts } = await race(swapOnto(address, 0), swapOnto(address, 1));

    expect(winner.closedIds).toEqual([]);
    assertKind(loser, "fulfilled");
    expect(loser.value.closedIds).toEqual([winner.session.id]);
    expect(attempts).toBe(2);
    expect(await activeIds(address)).toEqual([loser.value.session.id]);
  });

  it("a plain insert, the control: the loser fails with 23505, which is not retried", async () => {
    const address = `${PREFIX}plain`;
    const { winner, loser, attempts } = await race(swapOnto(address, 0), (trx) =>
      trx.insert(channelSessions).values({
        channelId,
        platformAddress: address,
        conversationId: conversation(1),
        status: "active",
        receive: "routed",
      }),
    );

    assertKind(loser, "rejected");
    expect(findPgErrorByCode(loser.error, ["23505"])).toMatchObject({
      constraint_name: "uq_sessions_active_address",
    });
    expect(attempts).toBe(1);
    expect(await activeIds(address)).toEqual([winner.session.id]);
  });

  it("close vs emit's locked read: the loser retries past 40001 and sees the closed row", async () => {
    const address = `${PREFIX}lock`;
    const { session } = await observer()(swapOnto(address, 0));

    const { winner, loser, attempts } = await race(
      (trx) => store.closeSession(trx, session.id),
      (trx) => store.lockSession(trx, session.id),
    );

    expect(winner).toEqual({ kind: "closed" });
    assertKind(loser, "fulfilled");
    expect(loser.value).toMatchObject({ id: session.id, status: "closed" });
    expect(attempts).toBe(2);
  });

  it.each([
    {
      left: "/new",
      leave: async (trx: Transaction, at: string) => void (await swapOnto(at, 1)(trx)),
    },
    {
      left: "/end",
      leave: async (trx: Transaction, at: string) =>
        void (await store.closeActiveSession(trx, channelId, at)),
    },
  ])(
    "$left vs a system move: the move's retry reads that the user left",
    async ({ left, leave }) => {
      const address = `${PREFIX}left-${left}`;
      const { session } = await observer()(swapOnto(address, 0));
      const { id: inboundId } = await observer()((trx) =>
        store.persistInbound(trx, {
          source: "user",
          channelSessionId: session.id,
          conversationId: conversation(0),
          content: "question",
          platformTs: new Date(),
        }),
      );
      onTestFinished(async () => {
        await observer()((trx) =>
          trx.delete(inboundMessages).where(eq(inboundMessages.id, inboundId)),
        );
      });

      // The mover's order, as in `startPipelineRun`: who left, then the swap.
      const { loser, attempts } = await race(
        (trx) => leave(trx, address),
        async (trx) => {
          const chats = await store.findLeftChats(trx, {
            conversationId: conversation(0),
            inboundIds: [inboundId],
          });
          if (chats.length > 0) return chats;
          await store.moveSession(trx, channelId, address, {
            conversationId: conversation(1),
            receive: "routed",
          });
          return chats;
        },
      );

      assertKind(loser, "fulfilled");
      expect(loser.value).toEqual([{ channelId, platformAddress: address }]);
      expect(attempts).toBe(2);
    },
  );
});

describe("a message appended against its hold's resolution (real Postgres)", () => {
  function hold(platformAddress: string) {
    return observer()((trx) =>
      store.createBoundaryPending(trx, {
        channelId,
        platformAddress,
        platformUserHandle: "handle",
        priorConversationId: conversation(0),
        promptMessageId: "1",
        bufferedInbounds: [{ content: "first", platformTs: new Date(0).toISOString() }],
        expiresAt: new Date(),
      }),
    );
  }
  const append = (trx: Transaction, id: string) =>
    store.appendBoundaryBuffer(trx, id, {
      content: "second",
      platformTs: new Date(1).toISOString(),
    });
  /** What a resolution takes from the hold: its buffer, then the row. */
  const drain = async (trx: Transaction, id: string) => {
    const row = await store.getBoundaryPendingById(trx, id);
    await store.deleteBoundaryPending(trx, id);
    return row?.bufferedInbounds.map((entry) => entry.content);
  };

  it("the resolution first: the append retries past 40001 and reports the miss", async () => {
    const { id } = await hold(`${PREFIX}drain-first`);

    const { winner, loser, attempts } = await race(
      (trx) => drain(trx, id),
      (trx) => append(trx, id),
    );

    expect(winner).toEqual(["first"]);
    expect(loser).toEqual({ kind: "fulfilled", value: { kind: "not_found" } });
    expect(attempts).toBe(2);
  });

  it("the append first: the resolution retries past 40001 and drains the message", async () => {
    const { id } = await hold(`${PREFIX}append-first`);

    const { winner, loser, attempts } = await race(
      (trx) => append(trx, id),
      (trx) => drain(trx, id),
    );

    expect(winner).toEqual({ kind: "appended" });
    expect(loser).toEqual({ kind: "fulfilled", value: ["first", "second"] });
    expect(attempts).toBe(2);
  });
});
