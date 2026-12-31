/// <reference path="../../../test/vitest.d.ts" />

/**
 * The fire admission's races on two real connections (design/scheduling.md →
 * Fires → Failure modes): PGlite has one, so the unit tier cannot. The winner
 * holds its transaction open until the loser, run through the transactor,
 * waits on a lock; each loser's REPEATABLE READ snapshot predates the
 * winner's commit, so it fails with `40001` and decides again.
 */

import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../../db/schemas.js";
import { type Transactor, transactor } from "../../db/transactor.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../../test/integration-file.js";
import { someoneThere } from "../../test/someone-there.js";
import { createSession } from "../../transport/sessions/create-session.js";
import { supersedeSession } from "../../transport/sessions/supersede-session.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { channelSessions, inboundMessages } from "../../transport/store/schema.js";
import { DrizzleAgentStore } from "../store/index.js";
import { messages } from "../store/schema.js";
import { type AdmitScheduledFireDeps, admitScheduledFire } from "./admit-scheduled-fire.js";
import { discardScheduledFire } from "./discard-scheduled-fire.js";

const agentStore = new DrizzleAgentStore();
const transportStore = new DrizzleTransportStore();
const owedStore = new DrizzleOwedEventStore();
const NOW = new Date("2026-05-14T09:30:00.000Z");

let winnerSql: ReturnType<typeof postgres>;
let loserSql: ReturnType<typeof postgres>;
let observerSql: ReturnType<typeof postgres>;
let loserPid: number;
let observer: Transactor;

beforeAll(async () => {
  // One backend per client, so the loser's transaction runs on the pid polled below.
  winnerSql = postgres(fileDatabaseUrl(), { max: 1 });
  loserSql = postgres(fileDatabaseUrl(), { max: 1 });
  observerSql = postgres(fileDatabaseUrl(), { max: 1 });
  const [row] = await loserSql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  loserPid = expectDefined(row, "loser pid").pid;
  observer = transactor(drizzle(observerSql, { schema }));
});

afterAll(async () => {
  await Promise.all([winnerSql.end(), loserSql.end(), observerSql.end()]);
});

function deps(runInTx: Transactor, now: Date): AdmitScheduledFireDeps {
  return {
    runInTx,
    agentStore,
    transportStore,
    owedEvents: owedStore,
    isSomeoneThere: someoneThere(() => false),
    idleTimeoutMs: 5 * 60_000,
    clock: () => now,
  };
}

/** Two tasks, each owed a fire, of a user whose only chat is a closed Web UI tab on an old conversation. */
async function seedClosedTab() {
  return observer(async (tx) => {
    const tag = randomBytes(4).toString("hex");
    const { id: userId } = await agentStore.createUser(tx);
    const { id: profileId } = await agentStore
      .createProfile(tx, {
        userId,
        name: `tab-${tag}`,
        basePrompt: "be helpful",
        model: "claude-test",
        toolSet: [],
      })
      .then(expectOk);
    const channel =
      (await transportStore.getChannelByType(tx, "web")) ??
      (await transportStore.createChannel(tx, {
        type: "web",
        credentials: {},
        identityMode: "fixed",
      }));
    const old = await agentStore.createConversation(tx, { userId, profileId, isPrivate: true });
    await agentStore.insertMessage(tx, {
      conversationId: old.id,
      role: "user",
      content: "hi",
      profileId,
      model: "claude-test",
      firstInboundMessageId: null,
      lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
    });
    await transportStore.swapSession(tx, channel.id, `tab-${tag}`, {
      conversationId: old.id,
      receive: "all",
    });
    const owedTask = async (prompt: string) => {
      const { id: taskId, scheduleId } = await agentStore.createScheduledTask(tx, {
        userId,
        profileId,
        kind: "recurring",
        cron: "0 * * * *",
        timezone: "UTC",
        prompt,
        nextRunAt: LATER,
        enabled: true,
        lateness: { kind: "next_occurrence" },
        origin: { kind: "unclassed" },
        source: "wizard",
      });
      await agentStore.insertOrRecoverFire(tx, {
        scheduleId,
        scheduledFor: SLOT,
        missedSlots: 0,
        expiresAt: null,
        initial: { status: "owed" },
      });
      return taskId;
    };
    return {
      userId,
      profileId,
      channelId: channel.id,
      old: old.id,
      tab: `tab-${tag}`,
      first: await owedTask("stretch"),
      second: await owedTask("drink"),
    };
  });
}

/** A task with a reachable channel and the owed fires of `slots`. */
async function seed(slots: ReadonlyArray<Date>) {
  return observer(async (tx) => {
    const tag = randomBytes(4).toString("hex");
    const userId = fileDefaultUserId();
    const profile = await agentStore
      .createProfile(tx, {
        userId,
        name: `fires-${tag}`,
        basePrompt: "be helpful",
        model: "claude-test",
        toolSet: [],
      })
      .then(expectOk);
    const channel = await transportStore.createChannel(tx, {
      type: `it-fires-${tag}`,
      credentials: {},
      identityMode: "fixed",
    });
    const prior = await agentStore.createConversation(tx, {
      userId,
      profileId: profile.id,
      isPrivate: true,
    });
    await transportStore.swapSession(tx, channel.id, `addr-${tag}`, {
      conversationId: prior.id,
      receive: "routed",
    });
    const task = await agentStore.createScheduledTask(tx, {
      userId,
      profileId: profile.id,
      kind: "recurring",
      cron: "0 * * * *",
      timezone: "UTC",
      prompt: "hourly",
      nextRunAt: new Date("2026-05-14T11:00:00.000Z"),
      enabled: true,
      lateness: { kind: "next_occurrence" },
      origin: { kind: "unclassed" },
      source: "wizard",
    });
    const fireIds: string[] = [];
    for (const scheduledFor of slots) {
      const { fire } = await agentStore.insertOrRecoverFire(tx, {
        scheduleId: task.scheduleId,
        scheduledFor,
        missedSlots: 0,
        expiresAt: null,
        initial: { status: "owed" },
      });
      fireIds.push(fire.id);
    }
    return { taskId: task.id, fireIds };
  });
}

/**
 * The winner runs in a transaction it commits once the loser, run through
 * the transactor, waits on a lock.
 */
async function race<W, L>(
  winner: (runInTx: Transactor) => Promise<W>,
  loser: (runInTx: Transactor) => Promise<L>,
) {
  let attempts = 0;
  const counted: Transactor = (cb) =>
    transactor(drizzle(loserSql, { schema }))((t) => {
      attempts += 1;
      return cb(t);
    });
  const { won, outcome } = await drizzle(winnerSql, { schema }).transaction(
    async (trx) => {
      const won = await winner((cb) => cb(trx));
      let settled = false;
      const outcome = loser(counted)
        .then(
          (value) => ({ kind: "fulfilled" as const, value }),
          (error: unknown) => ({ kind: "rejected" as const, error }),
        )
        .finally(() => {
          settled = true;
        });
      await vi.waitFor(
        async () => {
          // A loser that waits for nothing has decided on its stale snapshot; its verdict shows it.
          if (settled) return;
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
  return { won, lost: await outcome, attempts };
}

const SLOT = new Date("2026-05-14T09:00:00.000Z");
const LATER = new Date("2026-05-14T10:00:00.000Z");
const admitArgs = (taskId: string, slot: Date) => ({ taskId, scheduledFor: slot.toISOString() });

async function task(taskId: string) {
  return observer((tx) => agentStore.getScheduledTask(tx, taskId));
}

async function fire(fireId: string) {
  return observer((tx) => agentStore.getFire(tx, fireId));
}

describe("admitScheduledFire against concurrent writers (real Postgres)", () => {
  it("two admissions of one fire: the loser's 40001 retry returns the winner's dispatch", async () => {
    const { taskId } = await seed([SLOT]);
    const { won, lost, attempts } = await race(
      (runInTx) => admitScheduledFire(deps(runInTx, NOW), admitArgs(taskId, SLOT)),
      (runInTx) => admitScheduledFire(deps(runInTx, NOW), admitArgs(taskId, SLOT)),
    );

    expect(won.kind).toBe("dispatched");
    expect(lost).toEqual({ kind: "fulfilled", value: won });
    expect(attempts).toBe(2);
    const inbounds = await observer((tx) =>
      tx
        .select({ id: inboundMessages.id })
        .from(inboundMessages)
        .where(eq(inboundMessages.idempotencyKey, `${taskId}:${SLOT.toISOString()}`)),
    );
    expect(inbounds).toHaveLength(1);
  });

  it("two fires of one task: the older slot's loser retries into superseded", async () => {
    const { taskId, fireIds } = await seed([SLOT, LATER]);
    const { won, lost, attempts } = await race(
      (runInTx) => admitScheduledFire(deps(runInTx, NOW), admitArgs(taskId, LATER)),
      (runInTx) => admitScheduledFire(deps(runInTx, NOW), admitArgs(taskId, SLOT)),
    );

    expect(won.kind).toBe("dispatched");
    expect(lost).toEqual({ kind: "fulfilled", value: { kind: "skipped", reason: "superseded" } });
    expect(attempts).toBe(2);
    expect((await task(taskId))?.lastDispatchedFor).toEqual(LATER);
    expect(await fire(expectDefined(fireIds[0], "older")))?.toMatchObject({
      status: "skipped",
      skipReason: "superseded",
    });
  });

  it("two tasks with every tab closed: the loser retries onto the conversation the winner opened", async () => {
    const { old, first, second } = await seedClosedTab();
    const idle = new Date(Date.now() + 60 * 60_000);
    const { won, lost, attempts } = await race(
      (runInTx) => admitScheduledFire(deps(runInTx, idle), admitArgs(first, SLOT)),
      (runInTx) => admitScheduledFire(deps(runInTx, idle), admitArgs(second, SLOT)),
    );

    assertDispatched(won);
    expect(won.conversationId).not.toBe(old);
    expect(lost).toMatchObject({
      kind: "fulfilled",
      value: { kind: "dispatched", conversationId: won.conversationId },
    });
    expect(attempts).toBe(2);
  });

  it("two tasks, the only tab closing between them: the loser retries onto the winner's conversation", async () => {
    const { tab, first, second } = await seedClosedTab();
    const idle = new Date(Date.now() + 60 * 60_000);
    const { won, lost, attempts } = await race(
      (runInTx) =>
        admitScheduledFire(
          { ...deps(runInTx, idle), isSomeoneThere: someoneThere((address) => address === tab) },
          admitArgs(first, SLOT),
        ),
      (runInTx) => admitScheduledFire(deps(runInTx, idle), admitArgs(second, SLOT)),
    );

    assertDispatched(won);
    expect(lost).toMatchObject({
      kind: "fulfilled",
      value: { kind: "dispatched", conversationId: won.conversationId },
    });
    expect(attempts).toBe(2);
  });

  it("the chat resumes another conversation first: the fire retries onto that one", async () => {
    const { channelId, tab: address, old, first, userId, profileId } = await seedClosedTab();
    const resumed = await observer(async (tx) => {
      const { id } = await agentStore.createConversation(tx, {
        userId,
        profileId,
        isPrivate: true,
      });
      await transportStore.swapSession(tx, channelId, address, {
        conversationId: old,
        receive: "routed",
      });
      return id;
    });
    const { lost, attempts } = await race(
      (runInTx) =>
        runInTx((tx) =>
          transportStore.swapSession(tx, channelId, address, {
            conversationId: resumed,
            receive: "routed",
          }),
        ),
      (runInTx) => admitScheduledFire(deps(runInTx, new Date()), admitArgs(first, SLOT)),
    );

    expect(lost).toMatchObject({
      kind: "fulfilled",
      value: { kind: "dispatched", conversationId: resumed },
    });
    expect(attempts).toBe(2);
  });

  it("the only open tab, idle on an older conversation, closes between two fires: the second leaves the newest for the first's", async () => {
    const { old, tab, first, second, userId, profileId } = await seedClosedTab();
    const newest = await observer(async (tx) => {
      const anHourAgo = new Date(Date.now() - 60 * 60_000);
      await tx
        .update(messages)
        .set({ createdAt: anHourAgo })
        .where(eq(messages.conversationId, old));
      await tx
        .update(channelSessions)
        .set({ createdAt: anHourAgo })
        .where(eq(channelSessions.conversationId, old));
      return agentStore.createConversation(tx, { userId, profileId, isPrivate: true });
    });
    const { won, lost, attempts } = await race(
      (runInTx) =>
        admitScheduledFire(
          {
            ...deps(runInTx, new Date()),
            isSomeoneThere: someoneThere((address) => address === tab),
          },
          admitArgs(first, SLOT),
        ),
      (runInTx) => admitScheduledFire(deps(runInTx, new Date()), admitArgs(second, SLOT)),
    );

    assertDispatched(won);
    expect([old, newest.id]).not.toContain(won.conversationId);
    expect(lost).toMatchObject({
      kind: "fulfilled",
      value: { kind: "dispatched", conversationId: won.conversationId },
    });
    expect(attempts).toBe(2);
  });

  it("a private conversation created first, with every tab closed: the fire retries onto that one", async () => {
    const { first, userId, profileId, channelId } = await seedClosedTab();
    const { won, lost, attempts } = await race(
      (runInTx) =>
        runInTx((tx) =>
          supersedeSession({ agentStore, transportStore }, tx, {
            channelId,
            platformAddress: "another-chat",
            userId,
            isPrivate: true,
            profileId,
            defaultProfileId: profileId,
            receive: "all",
          }),
        ),
      (runInTx) => admitScheduledFire(deps(runInTx, new Date()), admitArgs(first, SLOT)),
    );

    expect(lost).toMatchObject({
      kind: "fulfilled",
      value: { kind: "dispatched", conversationId: won.conversationId },
    });
    expect(attempts).toBe(2);
  });

  it("the conversation switches profile first: the fire retries and leaves it", async () => {
    const { old, first } = await seedClosedTab();
    const { lost, attempts } = await race(
      (runInTx) =>
        runInTx(async (tx) => {
          const other = await agentStore
            .createProfile(tx, {
              userId: null,
              name: `other-${randomBytes(4).toString("hex")}`,
              basePrompt: "be brief",
              model: "claude-test",
              toolSet: [],
            })
            .then(expectOk);
          await agentStore.setConversationProfile(tx, old, other.id);
        }),
      (runInTx) =>
        admitScheduledFire(
          { ...deps(runInTx, new Date()), isSomeoneThere: someoneThere(() => true) },
          admitArgs(first, SLOT),
        ),
    );

    expect(lost).toEqual({
      kind: "fulfilled",
      value: { kind: "skipped", reason: "no_reachable_channel" },
    });
    expect(attempts).toBe(2);
  });

  it("a rotation moving an idle chat doesn't hold up a first message at another address", async () => {
    const { first, userId, profileId, channelId } = await seedClosedTab();
    const idle = new Date(Date.now() + 60 * 60_000);
    const { won, lost, attempts } = await race(
      (runInTx) => admitScheduledFire(deps(runInTx, idle), admitArgs(first, SLOT)),
      (runInTx) =>
        runInTx((tx) =>
          createSession({ agentStore, transportStore }, tx, {
            channelId,
            platformAddress: "first-message",
            userId,
            isPrivate: true,
            defaultProfileId: profileId,
            receive: "routed",
          }),
        ),
    );

    assertDispatched(won);
    expect(lost.kind).toBe("fulfilled");
    expect(attempts).toBe(1);
  });

  it("a discard first: the admission's claim fails with 40001 and its retry reads discarded", async () => {
    const { taskId, fireIds } = await seed([SLOT]);
    const fireId = expectDefined(fireIds[0], "fire");
    const { won, lost, attempts } = await race(
      (runInTx) => discardScheduledFire({ runInTx, agentStore, clock: () => NOW }, { fireId }),
      (runInTx) => admitScheduledFire(deps(runInTx, NOW), admitArgs(taskId, SLOT)),
    );

    expect(won).toEqual({ kind: "discarded" });
    expect(lost).toEqual({ kind: "fulfilled", value: { kind: "skipped", reason: "discarded" } });
    expect(attempts).toBe(2);
    // The first attempt's cursor write rolled back with its failed claim.
    expect((await task(taskId))?.lastDispatchedFor).toBeNull();
  });

  it("an admission first: the discard's write fails with 40001 and its retry reads dispatched", async () => {
    const { taskId, fireIds } = await seed([SLOT]);
    const fireId = expectDefined(fireIds[0], "fire");
    const { won, lost, attempts } = await race(
      (runInTx) => admitScheduledFire(deps(runInTx, NOW), admitArgs(taskId, SLOT)),
      (runInTx) => discardScheduledFire({ runInTx, agentStore, clock: () => NOW }, { fireId }),
    );

    expect(won.kind).toBe("dispatched");
    expect(lost).toEqual({ kind: "fulfilled", value: { kind: "dispatched" } });
    expect(attempts).toBe(2);
    expect((await fire(fireId))?.status).toBe("dispatched");
  });

  it("a delete first: the admission's task lock fails with 40001 and its retry is not_found", async () => {
    const { taskId } = await seed([SLOT]);
    const { lost, attempts } = await race(
      (runInTx) => runInTx((tx) => agentStore.deleteScheduledTask(tx, taskId)),
      (runInTx) => admitScheduledFire(deps(runInTx, NOW), admitArgs(taskId, SLOT)),
    );

    expect(lost).toEqual({ kind: "fulfilled", value: { kind: "not_found" } });
    expect(attempts).toBe(2);
  });

  it("an admission first: the delete waits, retries past 40001, and cascades the fire alone", async () => {
    const { taskId, fireIds } = await seed([SLOT]);
    const { won, lost, attempts } = await race(
      (runInTx) => admitScheduledFire(deps(runInTx, NOW), admitArgs(taskId, SLOT)),
      (runInTx) => runInTx((tx) => agentStore.deleteScheduledTask(tx, taskId)),
    );

    assertDispatched(won);
    expect(lost.kind).toBe("fulfilled");
    expect(attempts).toBe(2);
    expect(await fire(expectDefined(fireIds[0], "fire"))).toBeUndefined();
    const inbound = await observer((tx) =>
      tx.select().from(inboundMessages).where(eq(inboundMessages.id, won.inboundId)),
    );
    expect(inbound).toHaveLength(1);
    const arrival = await observer((tx) =>
      tx
        .select({ eventId: owedEvents.eventId })
        .from(owedEvents)
        .where(eq(owedEvents.eventId, `inbound-arrived-${won.inboundId}`)),
    );
    expect(arrival).toHaveLength(1);
  });
});

function assertDispatched<V extends { kind: string }>(
  verdict: V,
): asserts verdict is Extract<V, { kind: "dispatched" }> {
  expect(verdict.kind).toBe("dispatched");
}
