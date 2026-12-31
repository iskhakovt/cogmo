/// <reference path="../../../test/vitest.d.ts" />

/**
 * `setAlias` beside a turn's exit write, on real Postgres. Both update the
 * conversation's row, so each may wait for the other's transaction, and the
 * one whose snapshot is older is retried.
 */

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { err, ok } from "neverthrow";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { DrizzleStageRunStore } from "../../agent/pipeline/store/stage-runs.js";
import { DrizzleAgentStore } from "../../agent/store/index.js";
import { messages, profiles, turns } from "../../agent/store/schema.js";
import { completeTurn } from "../../agent/turn/complete-turn.js";
import * as schema from "../../db/schemas.js";
import { type Transaction, type Transactor, transactor } from "../../db/transactor.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import { admitUserTurn, seedRows, turnPreparation } from "../../test/turn-preparation.js";
import { DrizzleTransportStore } from "../store/index.js";
import { channelSessions, replyDeliveries, userIdentities } from "../store/schema.js";
import { createConversations } from "./conversations.js";

const agentStore = new DrizzleAgentStore();
const transportStore = new DrizzleTransportStore();
const relay = mock<Pick<OwedEventRelay, "wake">>();
relay.wake.mockResolvedValue(undefined);

let sql: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle<typeof schema>>;
let tx: Transactor;

beforeAll(() => {
  sql = postgres(fileDatabaseUrl(), { max: 6 });
  db = drizzle(sql, { schema });
  tx = transactor(db);
});

afterAll(async () => {
  await sql?.end();
});

/** A private conversation with an open turn whose user row is written, and its owner's handle. */
async function runningTurn() {
  const prep = await turnPreparation(tx);
  const { conversationId, stamp } = prep;
  await db
    .update(profiles)
    .set({ name: `rename-${randomUUID()}` })
    .where(eq(profiles.id, stamp.profileId));
  const { turnId } = await admitUserTurn(db, tx, conversationId, "question");
  const { userId, session, cursor } = await tx(async (trx) => {
    const conversation = await agentStore.getConversation(trx, conversationId);
    const turn = expectDefined(await agentStore.getTurn(trx, turnId), "turn");
    const [session] = await trx
      .select({ id: channelSessions.id, channelId: channelSessions.channelId })
      .from(channelSessions)
      .where(eq(channelSessions.conversationId, conversationId));
    return {
      userId: expectDefined(conversation, "conversation").userId,
      session: expectDefined(session, "session"),
      cursor: expectDefined(turn.inboundIds.at(-1), "cursor"),
    };
  });
  const [userRow] = await seedRows(tx, prep, [{ role: "user", content: "question" }]);
  await db
    .update(turns)
    .set({ userMessageId: expectDefined(userRow, "user row") })
    .where(eq(turns.id, turnId));

  const { id: sessionId, channelId } = session;
  const handle = randomUUID();
  await db
    .insert(userIdentities)
    .values({ userId, channelId, platformHandle: handle, autoCreated: false });

  const rename = (alias: string | null, runInTx: Transactor, target: string) =>
    createConversations({
      channelId,
      runInTx,
      transportStore,
      agentStore,
      owedEvents: new DrizzleOwedEventStore(),
      relay,
      defaultProfileId: stamp.profileId,
      mcpRegistry: undefined,
      compactConversation: undefined,
    }).setAlias(handle, target, alias);

  /** The turn's completion: its reply and one owed delivery. */
  const complete = (runInTx: Transactor) =>
    completeTurn(
      {
        runInTx,
        turnStore: agentStore,
        transcriptStore: agentStore,
        deliveryStore: transportStore,
        owedEvents: new DrizzleOwedEventStore(),
        relay,
        stageRuns: new DrizzleStageRunStore(),
      },
      {
        conversationId,
        turnId,
        reply: () => ({
          ...stamp,
          lastInboundMessageId: cursor,
          lastMessageOutputTokens: 1,
          messages: [{ role: "assistant", content: "reply" }],
        }),
        deliveries: {
          ownerWorkflowId: `run-${turnId}`,
          rows: [{ sessionId, part: "text", status: "owed" }],
        },
      },
    );

  const another = async () =>
    (
      await tx((trx) =>
        agentStore.createConversation(trx, {
          userId,
          profileId: stamp.profileId,
          isPrivate: true,
        }),
      )
    ).id;

  const nameOf = (id: string) => tx((trx) => agentStore.getAliasForConversation(trx, userId, id));

  /** The turn completed, with one reply stored and one delivery owed. */
  async function expectRepliedOnce() {
    const replies = await db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.role, "assistant")));
    const [reply] = replies;
    expect(replies).toHaveLength(1);
    const [turn] = await db.select().from(turns).where(eq(turns.id, turnId));
    expect(turn).toMatchObject({ status: "completed", replyMessageId: reply?.id });
    const owed = await db
      .select({ status: replyDeliveries.status, replyMessageId: replyDeliveries.replyMessageId })
      .from(replyDeliveries)
      .where(eq(replyDeliveries.sessionId, sessionId));
    expect(owed).toEqual([{ status: "owed", replyMessageId: reply?.id }]);
  }

  return { conversationId, userId, rename, complete, another, nameOf, expectRepliedOnce };
}

/** Counts the attempts of the transactions run through it. */
function counted(before: (trx: Transaction, attempt: number) => Promise<void>) {
  const seen = { attempts: 0 };
  const runInTx: Transactor = (cb) =>
    tx(async (trx) => {
      seen.attempts += 1;
      await before(trx, seen.attempts);
      return cb(trx);
    });
  return { runInTx, seen };
}

const nothing = async () => undefined;

/** A transaction held open once its work is done, until `commit`. */
async function heldOpen<T>(work: (runInTx: Transactor) => Promise<T>) {
  const release = Promise.withResolvers<void>();
  // A failed test must not leave it open: the pool would never end.
  onTestFinished(() => release.resolve());
  const worked = Promise.withResolvers<T>();
  const committed = tx(async (trx) => {
    const result = await work((cb) => cb(trx));
    worked.resolve(result);
    await release.promise;
    return result;
  });
  committed.catch(worked.reject);
  const result = await worked.promise;
  return {
    result,
    commit: async () => {
      release.resolve();
      await committed;
    },
  };
}

/** Resolves once `count` of this file's transactions wait on a lock. */
const waiting = (count: number) =>
  vi.waitFor(
    async () => {
      const rows = await sql`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      expect(rows).toHaveLength(count);
    },
    { timeout: 10_000, interval: 10 },
  );

describe("setAlias beside a turn's exit write (real Postgres)", () => {
  it("commits right after it writes the row", async () => {
    const turn = await runningTurn();
    const statements: string[] = [];
    const logged = postgres(fileDatabaseUrl(), {
      max: 1,
      debug: (_connection, query) => statements.push(query.trim().toLowerCase()),
    });
    try {
      expectOk(
        await turn.rename("travel", transactor(drizzle(logged, { schema })), turn.conversationId),
      );
    } finally {
      await logged.end();
    }

    const write = statements.findIndex((query) => query.startsWith('update "conversations"'));
    expect(write).toBeGreaterThan(0);
    expect(statements.slice(write + 1)).toEqual(["commit"]);
  });

  it("doesn't hold the row while it waits for another rename", async () => {
    const turn = await runningTurn();
    const other = await turn.another();
    expectOk(await turn.rename("travel", tx, other));

    // The name is given up, not yet committed, so taking it has to wait.
    const clearing = await heldOpen((runInTx) => turn.rename(null, runInTx, other));
    const taking = turn.rename("travel", tx, turn.conversationId);
    await waiting(1);
    const { runInTx } = counted(async (trx) => agentStore.boundExitWrite(trx));
    assertKind(expectOk(await turn.complete(runInTx)), "completed");
    await clearing.commit();

    expect(await taking).toEqual(ok(undefined));
    expect(await turn.nameOf(turn.conversationId)).toBe("travel");
    await turn.expectRepliedOnce();
  });

  it("commits while the exit write waits for it: one reply, one delivery, the new name", async () => {
    const turn = await runningTurn();
    const { runInTx, seen } = counted(nothing);

    const renaming = await heldOpen((run) => turn.rename("travel", run, turn.conversationId));
    const completing = turn.complete(runInTx);
    await waiting(1);
    await renaming.commit();

    assertKind(expectOk(await completing), "completed");
    expect(seen.attempts).toBe(2);
    expect(await turn.nameOf(turn.conversationId)).toBe("travel");
    await turn.expectRepliedOnce();
  });

  it("commits between the exit write's snapshot and its write: the same, by a retry", async () => {
    const turn = await runningTurn();
    const { runInTx, seen } = counted(async (trx, attempt) => {
      await agentStore.getConversation(trx, turn.conversationId);
      if (attempt === 1) expectOk(await turn.rename("travel", tx, turn.conversationId));
    });

    assertKind(expectOk(await turn.complete(runInTx)), "completed");

    expect(seen.attempts).toBe(2);
    expect(await turn.nameOf(turn.conversationId)).toBe("travel");
    await turn.expectRepliedOnce();
  });

  it.each([
    { what: "a free name", taken: false, answer: ok(undefined), after: "travel" },
    { what: "a taken name", taken: true, answer: err({ code: "alias_taken" }), after: undefined },
  ])("answers for $what when the exit write holds the row", async ({ taken, answer, after }) => {
    const turn = await runningTurn();
    if (taken) expectOk(await turn.rename("travel", tx, await turn.another()));
    const { runInTx, seen } = counted(nothing);

    const completing = await heldOpen((run) => turn.complete(run));
    const renaming = turn.rename("travel", runInTx, turn.conversationId);
    await waiting(1);
    await completing.commit();

    expect(await renaming).toEqual(answer);
    expect(seen.attempts).toBe(2);
    expect(await turn.nameOf(turn.conversationId)).toBe(after);
    await turn.expectRepliedOnce();
  });
});
