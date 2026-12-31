/// <reference path="../../../test/vitest.d.ts" />

/**
 * The interrupt's exit write on the real driver (design/turn-workflow.md →
 * Busy policy and interrupt, → Tests), over `user` turns whose request
 * routing recorded. `interruptTurn` runs as the activity binds it: through a
 * database outage, through a lock held on the conversation row, and twice at
 * once, as a timed-out attempt beside its retry. Each race runs one write in
 * a transaction it commits once the other, run through the transactor, waits
 * on a lock: the loser's snapshot predates the commit, so it fails `40001`
 * and its retry reads what the winner wrote.
 */

import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { findPgErrorByCode } from "../../db/pg-errors.js";
import * as schema from "../../db/schemas.js";
import { type Transactor, transactor } from "../../db/transactor.js";
import type { ContentBlock } from "../../llm/types.js";
import { resultActivity } from "../../temporal/activity.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import {
  admitUserTurn,
  pendingUserRow,
  seedRows,
  type TurnPreparation,
  turnPreparation,
} from "../../test/turn-preparation.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { TURN_ACTIVITY_OPTIONS } from "../handle-message/activity-options.js";
import { type InterruptTurnDeps, interruptTurn } from "../handle-message/interrupt-turn.js";
import { prepareTurn } from "../handle-message/prepare-turn.js";
import { INTERRUPT_NOTICE_BLOCK } from "../handle-message/replay-interrupted-turn.js";
import { type InterruptTurnArgs, turnFailedWriteKey } from "../handle-message/turn-activities.js";
import { DrizzleStageRunStore } from "../pipeline/store/stage-runs.js";
import { DrizzleAgentStore } from "../store/index.js";
import { messages, profiles, type TurnIterationOutcomeValue, turns } from "../store/schema.js";
import type { IterationVerdict, PartialOutcome } from "../store/turn-iterations.js";
import { failTurn } from "./fail-turn.js";
import { recordTurnUserMessage } from "./record-turn-user-message.js";
import { routeWake } from "./route-wake.js";

const agentStore = new DrizzleAgentStore();
const owedEventStore = new DrizzleOwedEventStore();

let winnerSql: ReturnType<typeof postgres>;
let loserSql: ReturnType<typeof postgres>;
let observerSql: ReturnType<typeof postgres>;
let holderSql: ReturnType<typeof postgres>;
let loserPid: number;
let db: ReturnType<typeof drizzle<typeof schema>>;
let observer: Transactor;

/** Transactions the activity's transactor refuses before reaching Postgres: an outage. */
const outage = { remaining: 0 };

beforeAll(async () => {
  // One backend per client, so the loser's transactions run on the pid polled below.
  winnerSql = postgres(fileDatabaseUrl(), { max: 1 });
  loserSql = postgres(fileDatabaseUrl(), { max: 1 });
  observerSql = postgres(fileDatabaseUrl(), { max: 2 });
  holderSql = postgres(fileDatabaseUrl(), { max: 1 });
  const [row] = await loserSql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  loserPid = expectDefined(row, "loser pid").pid;
  db = drizzle(observerSql, { schema });
  observer = transactor(db);
});

afterAll(async () => {
  await Promise.all([winnerSql?.end(), loserSql?.end(), observerSql?.end(), holderSql?.end()]);
});

interface Stopping {
  prep: TurnPreparation;
  conversationId: string;
  turnId: string;
  executionKey: string;
  /** The row whose wake asked the turn to stop, deferred to it. */
  deferred: string;
  args: InterruptTurnArgs;
}

/**
 * A `user` turn after one exchange, prepared or stopped before its user row,
 * then `beforeRequest`'s writes, carrying the request a `user` wake recorded
 * under the `interrupt` policy.
 */
async function stopping(
  shape: "prepared" | "bare",
  beforeRequest?: (turnId: string) => Promise<void>,
): Promise<Stopping> {
  const prep = await turnPreparation(observer);
  // The fixture names every org profile alike; the file's one database holds many.
  await db
    .update(profiles)
    .set({ name: `stop-${randomUUID()}` })
    .where(eq(profiles.id, prep.stamp.profileId));
  const { conversationId } = prep;
  await seedRows(observer, prep, [
    { role: "user", content: "question 1" },
    { role: "assistant", content: [{ type: "text", text: "answer 1" }] },
  ]);
  const { turnId, executionKey, sessionId } = await admitUserTurn(
    db,
    observer,
    conversationId,
    "question 2",
  );
  if (shape === "prepared") expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
  await beforeRequest?.(turnId);
  const deferred = await pendingUserRow(db, conversationId, sessionId, "stop");
  const routed = await routeWake(
    {
      runInTx: observer,
      turnStore: agentStore,
      owedEvents: owedEventStore,
      relay: { wake: async () => undefined },
      busyPolicy: "interrupt",
    },
    {
      conversationId,
      wakeEventId: `ready-${randomUUID()}`,
      wake: { origin: "window", triggerInboundId: deferred },
    },
  ).then(expectOk);
  assertKind(routed, "interrupt");
  return {
    prep,
    conversationId,
    turnId,
    executionKey,
    deferred,
    args: { conversationId, turnId, generation: 0 },
  };
}

function interruptDeps(runInTx: Transactor): InterruptTurnDeps {
  return {
    runInTx,
    agentStore,
    transportStore: new DrizzleTransportStore(),
    owedEvents: owedEventStore,
    relay: { wake: async () => undefined },
  };
}

/** `interruptTurn` as `createTurnActivities` binds it, over a transactor an outage can refuse. */
function activity() {
  const refusing: Transactor = (cb) => {
    if (outage.remaining > 0) {
      outage.remaining--;
      return Promise.reject(
        Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      );
    }
    return observer(cb);
  };
  return resultActivity((args: InterruptTurnArgs) => interruptTurn(interruptDeps(refusing), args), {
    conversation_not_found: "outcome",
  });
}

/**
 * The loser's transactor on its own backend, counting its attempts and the
 * serialization failures they met.
 */
function loserTransactor() {
  const seen = { attempts: 0, serializationFailures: 0 };
  const runInTx: Transactor = (cb) =>
    transactor(drizzle(loserSql, { schema }))(async (t) => {
      seen.attempts += 1;
      try {
        return await cb(t);
      } catch (error) {
        if (findPgErrorByCode(error, ["40001"]) !== null) seen.serializationFailures += 1;
        throw error;
      }
    });
  return { runInTx, seen };
}

/**
 * The winner runs in a transaction it commits once the loser, run through
 * the transactor, waits on a lock.
 */
async function race<W, L>(
  winner: (runInTx: Transactor) => Promise<W>,
  loser: (runInTx: Transactor) => Promise<L>,
) {
  const { runInTx, seen } = loserTransactor();
  const { won, outcome } = await drizzle(winnerSql, { schema }).transaction(
    async (trx) => {
      const won = await winner((cb) => cb(trx));
      const outcome = loser(runInTx);
      await vi.waitFor(
        async () => {
          const [activity] = await observerSql<{ wait: string | null }[]>`
            SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid = ${loserPid}`;
          expect(activity?.wait).toBe("Lock");
        },
        { timeout: 10_000, interval: 10 },
      );
      return { won, outcome };
    },
    { isolationLevel: "repeatable read" },
  );
  return { won, lost: await outcome, seen };
}

async function turnRow(turnId: string) {
  const [row] = await db.select().from(turns).where(eq(turns.id, turnId));
  return expectDefined(row, "the turn");
}

/** The conversation's rows after its history, in order: the turn's user row and what it kept. */
async function turnMessages(turn: Stopping) {
  const rows = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, turn.conversationId))
    .orderBy(asc(messages.id));
  return rows.slice(2);
}

async function settlementWakes(turnId: string): Promise<number> {
  const rows = await db
    .select({ eventId: owedEvents.eventId })
    .from(owedEvents)
    .where(eq(owedEvents.eventId, `turn-settled-${turnId}`));
  return rows.length;
}

async function batchStatuses(turn: Stopping) {
  const rows = await db
    .select({ id: inboundMessages.id, batchStatus: inboundMessages.batchStatus })
    .from(inboundMessages)
    .where(eq(inboundMessages.conversationId, turn.conversationId))
    .orderBy(asc(inboundMessages.id));
  return rows.map((row) => row.batchStatus);
}

/** What each arm leaves: the turn settled once, its rows, and one settlement wake. */
async function expectStoppedOnce(turn: Stopping, arm: "interrupted" | "released") {
  const row = await turnRow(turn.turnId);
  expect(await settlementWakes(turn.turnId)).toBe(1);
  const kept = await turnMessages(turn);
  if (arm === "released") {
    expect(row).toMatchObject({ status: "failed", failureKind: "released", userMessageId: null });
    expect(kept).toEqual([]);
    expect(await batchStatuses(turn)).toEqual(["pending", "pending"]);
    return;
  }
  const [user, closing, ...more] = kept;
  expect(more).toEqual([]);
  expect(row).toMatchObject({
    status: "interrupted",
    userMessageId: expectDefined(user, "the user row").id,
    replyMessageId: expectDefined(closing, "the closing row").id,
    settlementWake: "owed",
  });
  expect(closing?.content).toEqual([INTERRUPT_NOTICE_BLOCK]);
  expect(await batchStatuses(turn)).toEqual(["answered", "pending"]);
}

const ARMS = [
  { arm: "released", shape: "bare" },
  { arm: "interrupted", shape: "prepared" },
] as const;

describe("interruptTurn's attempts", () => {
  it("retries without limit", () => {
    expect(TURN_ACTIVITY_OPTIONS.interruptTurn.retry.maximumAttempts).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  it.each(ARMS)(
    "fails each attempt through a database outage past five attempts, and the next commits $arm once",
    async ({ arm, shape }) => {
      const turn = await stopping(shape);
      const attempt = activity();
      outage.remaining = 6;

      const ends: unknown[] = [];
      for (let n = 0; n < 7; n++) {
        ends.push(
          await attempt(turn.args).catch((error: unknown) =>
            error instanceof Error ? error.message : error,
          ),
        );
      }

      expect(ends).toEqual([
        ...Array(6).fill("connect ECONNREFUSED"),
        { ok: true, value: { kind: arm } },
      ]);
      await expectStoppedOnce(turn, arm);
      // A late copy of an attempt finds the commit and replays its verdict.
      expect(await attempt(turn.args)).toEqual({ ok: true, value: { kind: arm } });
      await expectStoppedOnce(turn, arm);
    },
  );

  it.each(ARMS)(
    "ends each attempt at lock_timeout while another session holds the conversation row, then commits $arm",
    async ({ arm, shape }) => {
      const turn = await stopping(shape);
      const attempt = activity();
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked = () => {};
      const holding = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holder = holderSql.begin(async (s) => {
        await s`SELECT id FROM conversations WHERE id = ${turn.conversationId} FOR UPDATE`;
        locked();
        await released;
      });
      await holding;

      try {
        for (let n = 0; n < 2; n++) {
          const error = await attempt(turn.args).then(
            () => null,
            (thrown: unknown) => thrown,
          );
          expect(findPgErrorByCode(error, ["55P03"])).not.toBeNull();
        }
        expect((await turnRow(turn.turnId)).status).toBe("open");
      } finally {
        // A failing assertion still ends the holder's transaction, which the file's teardown waits on.
        release();
        await holder;
      }

      expect(await attempt(turn.args)).toEqual({ ok: true, value: { kind: arm } });
      await expectStoppedOnce(turn, arm);
    },
  );

  it.each(ARMS)(
    "a timed-out attempt still running beside its retry: the retry reads its commit through 40001 and returns $arm",
    async ({ arm, shape }) => {
      const turn = await stopping(shape);

      const { won, lost, seen } = await race(
        (runInTx) => interruptTurn(interruptDeps(runInTx), turn.args),
        (runInTx) => interruptTurn(interruptDeps(runInTx), turn.args),
      );

      expect(expectOk(won)).toEqual({ kind: arm });
      expect(expectOk(lost)).toEqual({ kind: arm });
      expect(seen.serializationFailures).toBe(1);
      await expectStoppedOnce(turn, arm);
    },
  );
});

/** A drained reply as `llmIteration` stores it: text, `end_turn`. */
const DRAINED_REPLY: Extract<TurnIterationOutcomeValue, { kind: "drained" }> = {
  kind: "drained",
  content: [{ type: "text", text: "The whole answer." }],
  stopReason: "end_turn",
  model: "model-1",
  usage: { inputTokens: 10, outputTokens: 5 },
  repaired: null,
  emitted: { text: "The whole answer.", toolUseIds: [] },
  head: { length: 3, digest: "a".repeat(64) },
  verdict: { kind: "ok" },
  syntheticMessages: [],
};

/** Claim the prepared turn's first iteration, as `llmIteration`'s first attempt does before the request. */
async function claimFirst(turnId: string): Promise<void> {
  const claimed = await observer((tx) =>
    agentStore.claimIteration(tx, { turnId, iteration: 1, lease: 1 }),
  );
  assertKind(claimed, "claimed");
}

function storeFragment(runInTx: Transactor, turn: Stopping) {
  return runInTx((tx) =>
    agentStore.recordInterruptedFragment(tx, {
      turnId: turn.turnId,
      iteration: 1,
      lease: 1,
      fragment: { kind: "partial", emitted: { text: "Half an ans", toolUseIds: [] } },
    }),
  );
}

function fail(runInTx: Transactor, turn: Stopping) {
  return failTurn(
    {
      runInTx,
      turnStore: agentStore,
      conversationStore: agentStore,
      owedEvents: owedEventStore,
      stageRuns: new DrizzleStageRunStore(),
      relay: { wake: async () => undefined },
    },
    {
      conversationId: turn.conversationId,
      executionKey: turn.executionKey,
      kind: "internal",
      writeKey: turnFailedWriteKey(turn.executionKey),
    },
  ).then(expectOk);
}

function writeUserRow(runInTx: Transactor, turn: Stopping, inboundId: string) {
  return recordTurnUserMessage(
    { runInTx, turnStore: agentStore, transcriptStore: agentStore },
    {
      conversationId: turn.conversationId,
      turnId: turn.turnId,
      generation: 0,
      origin: { kind: "unclassed" },
      row: {
        ...turn.prep.stamp,
        model: "user-row-model",
        content: "question 2",
        lastInboundMessageId: inboundId,
      },
    },
  );
}

async function firstIteration(turn: Stopping) {
  return expectDefined(
    await observer((tx) => agentStore.getTurnIteration(tx, turn.turnId, 1)),
    "iteration 1",
  );
}

/**
 * The agent store with the exit held once it has locked the conversation:
 * its snapshot taken and the turn not yet locked.
 */
function heldAfterSnapshot() {
  let reached = () => {};
  const atSnapshot = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let resume = () => {};
  const resumed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const store = new Proxy(agentStore, {
    get(target, property) {
      if (property === "lockConversationForTurn") {
        return async (...args: Parameters<DrizzleAgentStore["lockConversationForTurn"]>) => {
          const locked = await target.lockConversationForTurn(...args);
          reached();
          await resumed;
          return locked;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { store, atSnapshot, resume };
}

describe("the exit racing the turn's late writes", () => {
  it("the exit first: a fragment write waiting on its lock reads the turn interrupted through 40001", async () => {
    const turn = await stopping("prepared", claimFirst);

    const { won, lost, seen } = await race(
      (runInTx) => interruptTurn(interruptDeps(runInTx), turn.args),
      (runInTx) => storeFragment(runInTx, turn),
    );

    expect(expectOk(won)).toEqual({ kind: "interrupted" });
    expect(lost).toEqual({ kind: "turn_stale", status: "interrupted" });
    expect(seen).toEqual({ attempts: 2, serializationFailures: 1 });
    expect(await firstIteration(turn)).toMatchObject({
      status: "interrupted",
      outcome: { kind: "partial", emitted: { text: "", toolUseIds: [] } },
    });
    await expectStoppedOnce(turn, "interrupted");
  });

  it("a stored fragment first: the exit waiting on its lock keeps the fragment, through 40001", async () => {
    const turn = await stopping("prepared", claimFirst);

    const { won, lost, seen } = await race(
      (runInTx) => storeFragment(runInTx, turn),
      (runInTx) => interruptTurn(interruptDeps(runInTx), turn.args),
    );

    assertKind(won, "transitioned");
    expect(expectOk(lost)).toEqual({ kind: "interrupted" });
    expect(seen.serializationFailures).toBe(1);
    expect(await firstIteration(turn)).toMatchObject({
      status: "interrupted",
      outcome: { kind: "partial", emitted: { text: "Half an ans", toolUseIds: [] } },
    });
    const [, closing, ...more] = await turnMessages(turn);
    expect(more).toEqual([]);
    expect(closing?.content).toEqual([
      { type: "text", text: "Half an ans" },
      INTERRUPT_NOTICE_BLOCK,
    ]);
    expect((await turnRow(turn.turnId)).replyMessageId).toBe(closing?.id);
  });

  it("Fail first: a fragment write waiting on its lock reads the turn failed through 40001", async () => {
    const turn = await stopping("prepared", claimFirst);

    const { won, lost, seen } = await race(
      (runInTx) => fail(runInTx, turn),
      (runInTx) => storeFragment(runInTx, turn),
    );

    assertKind(won, "armed");
    expect(lost).toEqual({ kind: "turn_stale", status: "failed" });
    expect(seen).toEqual({ attempts: 2, serializationFailures: 1 });
    expect((await firstIteration(turn)).status).toBe("failed");
  });

  it("a stored fragment first: Fail waiting on its lock closes the fragment's iteration failed, through 40001", async () => {
    const turn = await stopping("prepared", claimFirst);

    const { won, lost, seen } = await race(
      (runInTx) => storeFragment(runInTx, turn),
      (runInTx) => fail(runInTx, turn),
    );

    assertKind(won, "transitioned");
    assertKind(lost, "armed");
    expect(seen.serializationFailures).toBe(1);
    expect((await firstIteration(turn)).status).toBe("failed");
    expect(await turnRow(turn.turnId)).toMatchObject({ status: "failed", failureKind: "internal" });
  });

  it("a late claim between the exit's snapshot and its turn lock is refused, so no open iteration outlives the exit", async () => {
    const turn = await stopping("prepared");
    const held = heldAfterSnapshot();
    const exit = interruptTurn({ ...interruptDeps(observer), agentStore: held.store }, turn.args);
    await held.atSnapshot;

    const claimed = await observer((tx) =>
      agentStore.claimIteration(tx, { turnId: turn.turnId, iteration: 1, lease: 1 }),
    );
    held.resume();

    expect(expectOk(await exit)).toEqual({ kind: "interrupted" });
    expect(await observer((tx) => agentStore.getTurnIteration(tx, turn.turnId, 1))).toBeUndefined();
    expect(claimed).toEqual({ kind: "interrupt_requested" });
    await expectStoppedOnce(turn, "interrupted");
  });

  it("the exit first: a claim waiting on its lock reads the turn interrupted through 40001", async () => {
    const turn = await stopping("prepared");

    const { won, lost, seen } = await race(
      (runInTx) => interruptTurn(interruptDeps(runInTx), turn.args),
      (runInTx) =>
        runInTx((tx) =>
          agentStore.claimIteration(tx, { turnId: turn.turnId, iteration: 1, lease: 1 }),
        ),
    );

    expect(expectOk(won)).toEqual({ kind: "interrupted" });
    expect(lost).toEqual({ kind: "turn_stale", status: "interrupted" });
    expect(seen).toEqual({ attempts: 2, serializationFailures: 1 });
    expect(await observer((tx) => agentStore.getTurnIteration(tx, turn.turnId, 1))).toBeUndefined();
    await expectStoppedOnce(turn, "interrupted");
  });

  it.each([
    { name: "a final reply", verdict: { status: "completed" } },
    { name: "a degrade", verdict: { status: "degraded", reason: "stuck_loop" } },
  ] as const)(
    "$name an earlier attempt stores after the request is refused; its text is kept as the fragment, and the exit keeps it",
    async ({ verdict }) => {
      const turn = await stopping("prepared", claimFirst);
      // The workflow's re-run reads the row open and takes the interrupt.
      expect((await firstIteration(turn)).status).toBe("open");

      const stored = await observer((tx) =>
        agentStore.recordIterationOutcome(tx, {
          turnId: turn.turnId,
          iteration: 1,
          lease: 1,
          verdict: { ...verdict, outcome: DRAINED_REPLY },
        }),
      );

      expect(stored).toEqual({ kind: "interrupt_requested" });
      // `llmIteration` keeps what the attempt streamed, as at a fence that reads the request.
      const fragment: PartialOutcome = {
        kind: "partial",
        emitted: { text: DRAINED_REPLY.emitted.text, toolUseIds: [] },
      };
      assertKind(
        await observer((tx) =>
          agentStore.recordInterruptedFragment(tx, {
            turnId: turn.turnId,
            iteration: 1,
            lease: 1,
            fragment,
          }),
        ),
        "transitioned",
      );
      expect(expectOk(await interruptTurn(interruptDeps(observer), turn.args))).toEqual({
        kind: "interrupted",
      });
      expect(await firstIteration(turn)).toMatchObject({
        status: "interrupted",
        outcome: fragment,
      });
      const [, closing, ...more] = await turnMessages(turn);
      expect(more).toEqual([]);
      expect(closing?.content).toEqual([
        { type: "text", text: DRAINED_REPLY.emitted.text },
        INTERRUPT_NOTICE_BLOCK,
      ]);
      expect(await turnRow(turn.turnId)).toMatchObject({
        status: "interrupted",
        replyMessageId: closing?.id,
      });
    },
  );

  it.each<{ name: string; verdict: IterationVerdict; closing: ContentBlock[] }>([
    {
      name: "a reply, kept with the closing copy as its last block",
      verdict: { status: "completed", outcome: DRAINED_REPLY },
      closing: [{ type: "text", text: "The whole answer." }, INTERRUPT_NOTICE_BLOCK],
    },
    {
      name: "a degrade, none of its output kept and the closing row alone",
      verdict: {
        status: "degraded",
        reason: "refusal",
        outcome: { kind: "partial", emitted: { text: "I won't", toolUseIds: [] } },
      },
      closing: [INTERRUPT_NOTICE_BLOCK],
    },
  ])(
    "an outcome committed before a pause, then a request: the exit stops the paused turn over $name",
    async ({ verdict, closing }) => {
      const turn = await stopping("prepared", async (turnId) => {
        await claimFirst(turnId);
        const stored = await observer((tx) =>
          agentStore.recordIterationOutcome(tx, { turnId, iteration: 1, lease: 1, verdict }),
        );
        assertKind(stored, "transitioned");
        // The attempt's worker died before reporting: the activity timed out and the turn paused.
        await observer(async (tx) => {
          const locked = expectDefined(
            await agentStore.lockConversationForTurn(tx, (await turnRow(turnId)).conversationId),
            "the conversation",
          );
          assertKind(
            await agentStore.pauseTurn(tx, locked, turnId, { reason: "timed_out", generation: 1 }),
            "paused",
          );
        });
      });
      expect((await turnRow(turn.turnId)).status).toBe("paused");

      expect(await activity()({ ...turn.args, generation: 1 })).toEqual({
        ok: true,
        value: { kind: "interrupted" },
      });

      expect((await firstIteration(turn)).status).toBe(verdict.status);
      const [user, reply, ...more] = await turnMessages(turn);
      expect(more).toEqual([]);
      expect(reply?.content).toEqual(closing);
      expect(await turnRow(turn.turnId)).toMatchObject({
        status: "interrupted",
        userMessageId: user?.id,
        replyMessageId: reply?.id,
        pauseReason: null,
      });
      expect(await settlementWakes(turn.turnId)).toBe(1);
      expect(await batchStatuses(turn)).toEqual(["answered", "pending"]);
    },
  );

  it("the release first: a late user row reads the turn released through 40001 and writes nothing", async () => {
    const turn = await stopping("bare");
    const inboundId = expectDefined((await turnRow(turn.turnId)).inboundIds[0], "the turn's row");

    const { won, lost, seen } = await race(
      (runInTx) => interruptTurn(interruptDeps(runInTx), turn.args),
      (runInTx) => writeUserRow(runInTx, turn, inboundId),
    );

    expect(expectOk(won)).toEqual({ kind: "released" });
    expect(lost._unsafeUnwrapErr()).toEqual({ kind: "turn_settled" });
    expect(seen).toEqual({ attempts: 2, serializationFailures: 1 });
    await expectStoppedOnce(turn, "released");
  });

  it("a late user row first: the exit reads it through 40001, builds again and keeps it", async () => {
    const turn = await stopping("bare");
    const inboundId = expectDefined((await turnRow(turn.turnId)).inboundIds[0], "the turn's row");

    const { won, lost, seen } = await race(
      (runInTx) => writeUserRow(runInTx, turn, inboundId),
      (runInTx) => interruptTurn(interruptDeps(runInTx), turn.args),
    );

    const { userMessageId } = expectOk(won);
    expect(expectOk(lost)).toEqual({ kind: "interrupted" });
    expect(seen.serializationFailures).toBe(1);
    await expectStoppedOnce(turn, "interrupted");
    const [user, closing] = await turnMessages(turn);
    expect(user?.id).toBe(userMessageId);
    expect(closing).toMatchObject({ model: "user-row-model", transcriptHead: null });
  });
});
