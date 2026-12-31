/// <reference path="../../../test/vitest.d.ts" />

/**
 * The conversation write on two real connections (design/turn-batching.md →
 * States): PGlite has one, so the unit tier cannot. The winner holds its
 * transaction open until the loser, run through the transactor, waits on the
 * conversation row's lock; the loser's REPEATABLE READ snapshot predates the
 * winner's commit, so its write fails with `40001` and it decides again on
 * what the winner committed. Routing opens with the same write, so it races
 * admission and the exits the same way.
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
import { seedSession } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../../test/integration-file.js";
import { pendingUserRow } from "../../test/turn-preparation.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { interruptTurn } from "../handle-message/interrupt-turn.js";
import { turnFailedWriteKey } from "../handle-message/turn-activities.js";
import { DrizzleStageRunStore } from "../pipeline/store/stage-runs.js";
import { DrizzleAgentStore } from "../store/index.js";
import { turns } from "../store/schema.js";
import { admitWake } from "./admit-wake.js";
import { completeTurn } from "./complete-turn.js";
import { failTurn } from "./fail-turn.js";
import { rewakeSettlement } from "./reconcile/rewake-settlement.js";
import { recordTurnUserMessage } from "./record-turn-user-message.js";
import { routeWake } from "./route-wake.js";

const agentStore = new DrizzleAgentStore();
const MODEL = "claude-test";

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

function db() {
  return drizzle(observerSql, { schema });
}

afterAll(async () => {
  await Promise.all([winnerSql.end(), loserSql.end(), observerSql.end()]);
});

interface Seeded {
  conversationId: string;
  profileId: string;
}

async function seedConversation(): Promise<Seeded> {
  return observer(async (tx) => {
    const profile = await agentStore
      .createProfile(tx, {
        userId: fileDefaultUserId(),
        name: `turns-${randomBytes(4).toString("hex")}`,
        basePrompt: "be helpful",
        model: MODEL,
        toolSet: [],
      })
      .then(expectOk);
    const conversation = await agentStore.createConversation(tx, {
      userId: fileDefaultUserId(),
      profileId: profile.id,
      isPrivate: true,
    });
    return { conversationId: conversation.id, profileId: profile.id };
  });
}

/** A committed pending scheduled row. */
async function pending(conv: Seeded): Promise<string> {
  const [row] = await observer((tx) =>
    tx
      .insert(inboundMessages)
      .values({
        source: "scheduled",
        batchStatus: "pending",
        idempotencyKey: `scheduled:${randomBytes(8).toString("hex")}`,
        conversationId: conv.conversationId,
        content: "fire",
        platformTs: new Date(),
      })
      .returning({ id: inboundMessages.id }),
  );
  return expectDefined(row, "inbound row").id;
}

/** A run id no other test's turn holds: execution keys are unique across the database. */
function freshRun(): string {
  return `run-${randomBytes(6).toString("hex")}`;
}

function admit(runInTx: Transactor, conv: Seeded, runId: string) {
  return admitWake(
    {
      runInTx,
      turnStore: agentStore,
      owedEvents: new DrizzleOwedEventStore(),
      relay: { wake: async () => undefined },
    },
    {
      conversationId: conv.conversationId,
      executionKey: `inngest:${runId}`,
      wake: { origin: "window", triggerInboundId: null },
    },
  ).then(expectOk);
}

/** An open turn over a fresh row, its user row recorded. */
async function openTurn(conv: Seeded): Promise<{ turnId: string; row: string }> {
  const row = await pending(conv);
  const admission = await admit(observer, conv, freshRun());
  assertKind(admission, "admitted");
  await recordTurnUserMessage(
    { runInTx: observer, turnStore: agentStore, transcriptStore: agentStore },
    {
      conversationId: conv.conversationId,
      turnId: admission.turn.id,
      generation: 0,
      origin: { kind: "unclassed" },
      row: { profileId: conv.profileId, model: MODEL, content: "fire", lastInboundMessageId: row },
    },
  ).then(expectOk);
  return { turnId: admission.turn.id, row };
}

/** Route a window wake with no trigger, as `routeWake` does for `wakeEventId`. */
function route(runInTx: Transactor, conv: Seeded, wakeEventId: string) {
  return routeWake(
    {
      runInTx,
      turnStore: agentStore,
      owedEvents: new DrizzleOwedEventStore(),
      relay: { wake: async () => undefined },
      busyPolicy: "queue",
    },
    {
      conversationId: conv.conversationId,
      wakeEventId,
      wake: { origin: "window", triggerInboundId: null },
    },
  ).then(expectOk);
}

function complete(runInTx: Transactor, conv: Seeded, turnId: string, cursor: string) {
  return completeTurn(
    {
      runInTx,
      turnStore: agentStore,
      transcriptStore: agentStore,
      deliveryStore: new DrizzleTransportStore(),
      owedEvents: new DrizzleOwedEventStore(),
      stageRuns: new DrizzleStageRunStore(),
      relay: { wake: async () => undefined },
    },
    {
      conversationId: conv.conversationId,
      turnId,
      reply: () => ({
        profileId: conv.profileId,
        model: MODEL,
        lastInboundMessageId: cursor,
        lastMessageOutputTokens: 1,
        messages: [{ role: "assistant" as const, content: "reply" }],
      }),
      deliveries: { ownerWorkflowId: "run-1", rows: [] },
    },
  ).then(expectOk);
}

/** Fail `internal` of the run's turn, under the workflow's write key. */
function fail(runInTx: Transactor, conv: Seeded, runId: string) {
  const executionKey = `inngest:${runId}`;
  return failTurn(
    {
      runInTx,
      turnStore: agentStore,
      conversationStore: agentStore,
      owedEvents: new DrizzleOwedEventStore(),
      stageRuns: new DrizzleStageRunStore(),
      relay: { wake: async () => undefined },
    },
    {
      conversationId: conv.conversationId,
      executionKey,
      kind: "internal",
      writeKey: turnFailedWriteKey(executionKey),
    },
  ).then(expectOk);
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
      const outcome = loser(counted).then(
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
  return { won, lost: await outcome, attempts };
}

function fulfilled<T>(
  outcome: { kind: "fulfilled"; value: T } | { kind: "rejected"; error: unknown },
): T {
  if (outcome.kind === "rejected") throw outcome.error;
  return outcome.value;
}

async function turnsOf(conv: Seeded) {
  return observer((tx) =>
    tx.select().from(turns).where(eq(turns.conversationId, conv.conversationId)),
  );
}

describe("the conversation write (real Postgres)", () => {
  it("two admissions: the loser's retry finds the winner's turn open and defers to it", async () => {
    const conv = await seedConversation();
    const first = await pending(conv);
    let arrived = "";

    const { won, lost, attempts } = await race(
      async (runInTx) => {
        const admission = await admit(runInTx, conv, freshRun());
        // An inbound's insert takes no conversation write: it commits while
        // the winner holds the row.
        arrived = await pending(conv);
        return admission;
      },
      (runInTx) => admit(runInTx, conv, freshRun()),
    );

    assertKind(won, "admitted");
    expect(won.turn.rows.map((row) => row.id)).toEqual([first]);
    expect(lost).toEqual({ kind: "fulfilled", value: { kind: "deferred", turnId: won.turn.id } });
    expect(attempts).toBe(2);
    const [turn] = await turnsOf(conv);
    expect(turn).toMatchObject({ status: "open", inboundIds: [first], deferredIds: [arrived] });
  });

  it("a Fail first: the admission's retry reads the cooldown and claims nothing", async () => {
    const conv = await seedConversation();
    const failing = freshRun();
    const held = await pending(conv);
    assertKind(await admit(observer, conv, failing), "admitted");
    const row = await pending(conv);

    const { won, lost, attempts } = await race(
      (runInTx) => fail(runInTx, conv, failing),
      (runInTx) => admit(runInTx, conv, freshRun()),
    );

    assertKind(won, "armed");
    assertKind(fulfilled(lost), "cooldown");
    expect(attempts).toBe(2);
    const [turn] = await turnsOf(conv);
    expect(turn?.status).toBe("failed");
    const inbound = await observer((tx) =>
      tx
        .select()
        .from(inboundMessages)
        .where(eq(inboundMessages.conversationId, conv.conversationId)),
    );
    expect(inbound.map((r) => [r.id, r.batchStatus]).sort()).toEqual(
      [
        [held, "pending"],
        [row, "pending"],
      ].sort(),
    );
  });

  it("an admission first: the Fail's retry finds the turn open, fails it and arms the cooldown", async () => {
    const conv = await seedConversation();
    const row = await pending(conv);

    const run = freshRun();
    const { won, lost, attempts } = await race(
      (runInTx) => admit(runInTx, conv, run),
      (runInTx) => fail(runInTx, conv, run),
    );

    assertKind(won, "admitted");
    expect(lost).toMatchObject({
      kind: "fulfilled",
      value: { kind: "armed", turnId: won.turn.id },
    });
    expect(attempts).toBe(2);
    const [turn] = await turnsOf(conv);
    expect(turn?.status).toBe("failed");
    const [inbound] = await observer((tx) =>
      tx.select().from(inboundMessages).where(eq(inboundMessages.id, row)),
    );
    expect(inbound?.batchStatus).toBe("pending");
  });

  it("a Complete first: the admission's retry finds no open turn and admits the new row", async () => {
    const conv = await seedConversation();
    const { turnId, row } = await openTurn(conv);
    const arrived = await pending(conv);

    const { won, lost, attempts } = await race(
      (runInTx) => complete(runInTx, conv, turnId, row),
      (runInTx) => admit(runInTx, conv, freshRun()),
    );

    assertKind(won, "completed");
    const admitted = fulfilled(lost);
    assertKind(admitted, "admitted");
    expect(admitted.turn.rows.map((r) => r.id)).toEqual([arrived]);
    expect(attempts).toBe(2);
  });

  it("a Defer first: the Complete's retry owes and records the settlement wake", async () => {
    const conv = await seedConversation();
    const { turnId, row } = await openTurn(conv);
    await pending(conv);

    const { won, lost, attempts } = await race(
      (runInTx) => admit(runInTx, conv, freshRun()),
      (runInTx) => complete(runInTx, conv, turnId, row),
    );

    expect(won).toEqual({ kind: "deferred", turnId });
    expect(lost).toMatchObject({ kind: "fulfilled", value: { kind: "completed" } });
    expect(attempts).toBe(2);
    const owed = await observer((tx) =>
      tx
        .select()
        .from(owedEvents)
        .where(eq(owedEvents.eventId, `turn-settled-${turnId}`)),
    );
    expect(owed).toHaveLength(1);
  });

  it("an admission first: routing's retry finds the turn held and Defers to it, owing no turn/wake", async () => {
    const conv = await seedConversation();
    const first = await pending(conv);
    let arrived = "";
    const wakeEventId = `ready-${randomBytes(6).toString("hex")}`;

    const { won, lost, attempts } = await race(
      async (runInTx) => {
        const admission = await admit(runInTx, conv, freshRun());
        arrived = await pending(conv);
        return admission;
      },
      (runInTx) => route(runInTx, conv, wakeEventId),
    );

    assertKind(won, "admitted");
    expect(won.turn.rows.map((row) => row.id)).toEqual([first]);
    expect(lost).toEqual({ kind: "fulfilled", value: { kind: "deferred", turnId: won.turn.id } });
    expect(attempts).toBe(2);
    const [turn] = await turnsOf(conv);
    expect(turn).toMatchObject({ status: "open", deferredIds: [arrived] });
    const owed = await observer((tx) =>
      tx
        .select()
        .from(owedEvents)
        .where(eq(owedEvents.eventId, `turn-wake-${wakeEventId}`)),
    );
    expect(owed).toEqual([]);
  });

  it("a routed Defer first: the Complete's retry owes the settlement wake for the routed rows", async () => {
    const conv = await seedConversation();
    const { turnId, row } = await openTurn(conv);
    const arrived = await pending(conv);

    const { won, lost, attempts } = await race(
      (runInTx) => route(runInTx, conv, `ready-${randomBytes(6).toString("hex")}`),
      (runInTx) => complete(runInTx, conv, turnId, row),
    );

    expect(won).toEqual({ kind: "deferred", turnId });
    expect(lost).toMatchObject({ kind: "fulfilled", value: { kind: "completed" } });
    expect(attempts).toBe(2);
    const [turn] = await turnsOf(conv);
    expect(turn).toMatchObject({
      status: "completed",
      deferredIds: [arrived],
      settlementWake: "owed",
    });
    const owed = await observer((tx) =>
      tx
        .select()
        .from(owedEvents)
        .where(eq(owedEvents.eventId, `turn-settled-${turnId}`)),
    );
    expect(owed).toHaveLength(1);
  });
});

describe("a re-driven settlement wake", () => {
  it("is consumed by whichever copy admission reads first, and the other copy admits nothing", async () => {
    const conv = await seedConversation();
    const own = await pending(conv);
    const run = freshRun();
    const admitted = await admit(observer, conv, run);
    assertKind(admitted, "admitted");
    const turnId = admitted.turn.id;
    const deferred = await pending(conv);
    expect(await admit(observer, conv, freshRun())).toEqual({ kind: "deferred", turnId });
    const executionKey = `inngest:${run}`;
    await failTurn(
      {
        runInTx: observer,
        turnStore: agentStore,
        conversationStore: agentStore,
        owedEvents: new DrizzleOwedEventStore(),
        stageRuns: new DrizzleStageRunStore(),
        relay: { wake: async () => undefined },
      },
      {
        conversationId: conv.conversationId,
        executionKey,
        kind: "abandoned",
        writeKey: `abandoned:${executionKey}`,
      },
    ).then(expectOk);
    expect(
      await rewakeSettlement(
        {
          runInTx: observer,
          turnReconcileStore: agentStore,
          owedEvents: new DrizzleOwedEventStore(),
          relay: { wake: async () => undefined },
        },
        { turnId, conversationId: conv.conversationId },
      ),
    ).toEqual({ kind: "rewoken" });
    const settlementWake = async () =>
      (await turnsOf(conv)).find((turn) => turn.id === turnId)?.settlementWake;
    expect(await settlementWake()).toBe("redriven");

    const settlement = { origin: "settlement", turnId } as const;
    const first = await admitWake(
      {
        runInTx: observer,
        turnStore: agentStore,
        owedEvents: new DrizzleOwedEventStore(),
        relay: { wake: async () => undefined },
      },
      {
        conversationId: conv.conversationId,
        executionKey: `inngest:${freshRun()}`,
        wake: settlement,
      },
    ).then(expectOk);

    assertKind(first, "admitted");
    expect(first.turn.rows.map((row) => row.id).sort()).toEqual([own, deferred].sort());
    expect(await settlementWake()).toBe("consumed");

    const second = await admitWake(
      {
        runInTx: observer,
        turnStore: agentStore,
        owedEvents: new DrizzleOwedEventStore(),
        relay: { wake: async () => undefined },
      },
      {
        conversationId: conv.conversationId,
        executionKey: `inngest:${freshRun()}`,
        wake: settlement,
      },
    ).then(expectOk);

    expect(second).toEqual({ kind: "none" });
    const open = (await turnsOf(conv)).filter((turn) => turn.status === "open");
    expect(open.map((turn) => turn.id)).toEqual([first.turn.id]);
  });
});

describe("a stopped turn's settlement wake", () => {
  it.each([
    { arm: "released", userRow: false, admits: "its own rows and the deferred ones" },
    { arm: "interrupted", userRow: true, admits: "the deferred rows alone" },
  ] as const)("admits, for a turn $arm, $admits", async ({ arm, userRow }) => {
    const conv = await seedConversation();
    const session = await seedSession(observer, conv.conversationId);
    const own = await pendingUserRow(db(), conv.conversationId, session, "question");
    const admitted = await admit(observer, conv, freshRun());
    assertKind(admitted, "admitted");
    const turnId = admitted.turn.id;
    if (userRow) {
      await recordTurnUserMessage(
        { runInTx: observer, turnStore: agentStore, transcriptStore: agentStore },
        {
          conversationId: conv.conversationId,
          turnId,
          generation: 0,
          origin: { kind: "unclassed" },
          row: {
            profileId: conv.profileId,
            model: MODEL,
            content: "question",
            lastInboundMessageId: own,
          },
        },
      ).then(expectOk);
    }
    const deferred = await pendingUserRow(db(), conv.conversationId, session, "stop");
    const routed = await routeWake(
      {
        runInTx: observer,
        turnStore: agentStore,
        owedEvents: new DrizzleOwedEventStore(),
        relay: { wake: async () => undefined },
        busyPolicy: "interrupt",
      },
      {
        conversationId: conv.conversationId,
        wakeEventId: `ready-${randomBytes(6).toString("hex")}`,
        wake: { origin: "window", triggerInboundId: deferred },
      },
    ).then(expectOk);
    assertKind(routed, "interrupt");
    const stopped = await interruptTurn(
      {
        runInTx: observer,
        agentStore,
        transportStore: new DrizzleTransportStore(),
        owedEvents: new DrizzleOwedEventStore(),
        relay: { wake: async () => undefined },
      },
      { conversationId: conv.conversationId, turnId, generation: 0 },
    ).then(expectOk);
    expect(stopped).toEqual({ kind: arm });
    expect((await turnsOf(conv))[0]?.settlementWake).toBe("owed");

    const next = await admitWake(
      {
        runInTx: observer,
        turnStore: agentStore,
        owedEvents: new DrizzleOwedEventStore(),
        relay: { wake: async () => undefined },
      },
      {
        conversationId: conv.conversationId,
        executionKey: `inngest:${freshRun()}`,
        wake: { origin: "settlement", turnId },
      },
    ).then(expectOk);

    assertKind(next, "admitted");
    expect(next.turn.rows.map((row) => row.id)).toEqual(userRow ? [deferred] : [own, deferred]);
    expect(next.turn.batchSource).toBe("user");
    const stoppedTurn = (await turnsOf(conv)).find((turn) => turn.id === turnId);
    expect(stoppedTurn?.settlementWake).toBe("consumed");
  });
});
