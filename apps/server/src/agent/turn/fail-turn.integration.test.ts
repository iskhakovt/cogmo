/// <reference path="../../../test/vitest.d.ts" />

/**
 * Fail on the real driver (design/turn-workflow.md → Tests). Each race runs
 * Fail in a transaction it commits once the other write, run through the
 * transactor, waits on a lock: that write's snapshot predates Fail's commit,
 * so it fails `40001` and its retry reads the turn `failed`. The exit's write
 * then runs as the real `failTurnAndArm` activity in a one-activity workflow
 * on the dev server: through a database outage, through a lock held on the
 * conversation row, on a paused turn as on an open one, and terminated after
 * its commit, when the lapse wake it recorded still arrives through the relay.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { WorkflowNotFoundError } from "@temporalio/client";
import { eq, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { findPgErrorByCode } from "../../db/pg-errors.js";
import * as schema from "../../db/schemas.js";
import { type Transactor, transactor } from "../../db/transactor.js";
import { resultActivity } from "../../temporal/activity.js";
import { FLOW_CAPS, flowWorkflowId } from "../../temporal/flow/dispatcher.js";
import { OWED_RELAY_BOUNDS, startOwedEventRelay } from "../../temporal/owed/relay.js";
import { createDualPublisher } from "../../temporal/publisher.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { type FlowHarness, startFlowHarness, until } from "../../temporal/test/harness.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../../test/integration-file.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { cooldownLapseArmedEventId } from "../cooldown.js";
import {
  type CooldownLapseWakeActivities,
  cooldownLapseWakeFunction,
} from "../cooldown-lapse-wake.js";
import { cooldownLapseStateQuery } from "../cooldown-lapse-wake.workflow.js";
import {
  type FailTurnAndArmArgs,
  type TurnFailKind,
  turnFailedWriteKey,
} from "../handle-message/turn-activities.js";
import { DrizzleStageRunStore } from "../pipeline/store/stage-runs.js";
import { DrizzleAgentStore } from "../store/index.js";
import { conversations, type TurnIterationOutcomeValue, turns } from "../store/schema.js";
import { admitWake } from "./admit-wake.js";
import { type FailTurnDeps, failTurn } from "./fail-turn.js";
import type { FailExitArgs } from "./test/fail-exit.workflow.js";

const agentStore = new DrizzleAgentStore();
const owedEventStore = new DrizzleOwedEventStore();
const MODEL = "claude-test";

let winnerSql: ReturnType<typeof postgres>;
let loserSql: ReturnType<typeof postgres>;
let observerSql: ReturnType<typeof postgres>;
let holderSql: ReturnType<typeof postgres>;
let loserPid: number;
let observer: Transactor;
let flow: FlowHarness;

/** Transactions the exit write's transactor refuses before reaching Postgres: an outage. */
const outage = { remaining: 0 };
/** Each `failTurnAndArm` attempt: how it ended. */
const attempts: Array<"committed" | "lock_timeout" | "outage" | "other"> = [];

function failDeps(runInTx: Transactor): FailTurnDeps {
  return {
    runInTx,
    turnStore: agentStore,
    conversationStore: agentStore,
    owedEvents: owedEventStore,
    stageRuns: new DrizzleStageRunStore(),
    relay: { wake: async () => undefined },
  };
}

beforeAll(async () => {
  // One backend per client, so the loser's transaction runs on the pid polled below.
  winnerSql = postgres(fileDatabaseUrl(), { max: 1 });
  loserSql = postgres(fileDatabaseUrl(), { max: 1 });
  observerSql = postgres(fileDatabaseUrl(), { max: 2 });
  holderSql = postgres(fileDatabaseUrl(), { max: 1 });
  const [row] = await loserSql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  loserPid = expectDefined(row, "loser pid").pid;
  observer = transactor(drizzle(observerSql, { schema }));

  const outageTransactor: Transactor = (cb) => {
    if (outage.remaining > 0) {
      outage.remaining--;
      return Promise.reject(
        Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      );
    }
    return observer(cb);
  };
  const failTurnAndArm = resultActivity(
    (args: FailTurnAndArmArgs) => failTurn(failDeps(outageTransactor), args),
    { conversation_not_found: "outcome" },
  );
  const activities: CooldownLapseWakeActivities & {
    failTurnAndArm: (args: FailTurnAndArmArgs) => ReturnType<typeof failTurnAndArm>;
  } = {
    failTurnAndArm: async (args) => {
      const pending = outage.remaining > 0;
      try {
        const verdict = await failTurnAndArm(args);
        attempts.push("committed");
        return verdict;
      } catch (error) {
        attempts.push(
          pending
            ? "outage"
            : findPgErrorByCode(error, ["55P03"]) !== null
              ? "lock_timeout"
              : "other",
        );
        throw error;
      }
    },
    // The lapse wake sleeps its cooldown before any check; the tests stop it sleeping.
    checkCooldownLapse: async () => ({ kind: "lapsed" }),
  };
  flow = await startFlowHarness([cooldownLapseWakeFunction], FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  await flow?.close();
  await Promise.all([winnerSql?.end(), loserSql?.end(), observerSql?.end(), holderSql?.end()]);
});

interface Seeded {
  conversationId: string;
}

async function seedConversation(): Promise<Seeded> {
  return observer(async (tx) => {
    const profile = await agentStore
      .createProfile(tx, {
        userId: fileDefaultUserId(),
        name: `fail-${randomBytes(4).toString("hex")}`,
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
    return { conversationId: conversation.id };
  });
}

/** An open turn over a fresh pending row. */
async function openTurn(conv: Seeded): Promise<{ turnId: string; executionKey: string }> {
  await observer((tx) =>
    tx.insert(inboundMessages).values({
      source: "scheduled",
      batchStatus: "pending",
      idempotencyKey: `scheduled:${randomBytes(8).toString("hex")}`,
      conversationId: conv.conversationId,
      content: "fire",
      platformTs: new Date(),
    }),
  );
  const executionKey = `handle-message:${randomUUID()}`;
  const admission = await admitWake(
    {
      runInTx: observer,
      turnStore: agentStore,
      owedEvents: owedEventStore,
      relay: { wake: async () => undefined },
    },
    {
      conversationId: conv.conversationId,
      executionKey,
      wake: { origin: "window", triggerInboundId: null },
    },
  ).then(expectOk);
  assertKind(admission, "admitted");
  return { turnId: admission.turn.id, executionKey };
}

function fail(runInTx: Transactor, conv: Seeded, executionKey: string, kind: TurnFailKind) {
  return failTurn(failDeps(runInTx), {
    conversationId: conv.conversationId,
    executionKey,
    kind,
    writeKey: turnFailedWriteKey(executionKey),
  }).then(expectOk);
}

/** A drained response calling `tools` in order. */
function drained(
  tools: ReadonlyArray<string>,
): Extract<TurnIterationOutcomeValue, { kind: "drained" }> {
  return {
    kind: "drained",
    content: tools.map((name, i) => ({
      type: "tool_use" as const,
      id: `toolu_${i}`,
      name,
      input: {},
    })),
    stopReason: "tool_use",
    model: MODEL,
    usage: { inputTokens: 10, outputTokens: 5 },
    repaired: null,
    emitted: { text: "", toolUseIds: tools.map((_, i) => `toolu_${i}`) },
    head: { length: 2, digest: "a".repeat(64) },
    verdict: { kind: "ok" },
    syntheticMessages: [],
  };
}

/**
 * The winner runs in a transaction it commits once the loser, run through
 * the transactor, waits on a lock.
 */
async function race<W, L>(
  winner: (runInTx: Transactor) => Promise<W>,
  loser: (runInTx: Transactor) => Promise<L>,
) {
  let loserAttempts = 0;
  const counted: Transactor = (cb) =>
    transactor(drizzle(loserSql, { schema }))((t) => {
      loserAttempts += 1;
      return cb(t);
    });
  const { won, outcome } = await drizzle(winnerSql, { schema }).transaction(
    async (trx) => {
      const won = await winner((cb) => cb(trx));
      const outcome = loser(counted);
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
  return { won, lost: await outcome, attempts: loserAttempts };
}

async function cooldownOf(conv: Seeded) {
  const [row] = await observer((tx) =>
    tx
      .select({ cooldownState: conversations.cooldownState })
      .from(conversations)
      .where(eq(conversations.id, conv.conversationId)),
  );
  return row?.cooldownState ?? null;
}

async function turnStatus(turnId: string) {
  const [row] = await observer((tx) =>
    tx.select({ status: turns.status }).from(turns).where(eq(turns.id, turnId)),
  );
  return row?.status;
}

const STALE = { kind: "turn_stale", status: "failed" } as const;

describe("Fail racing the turn's late writes", () => {
  it("a tool start reads the turn failed through 40001", async () => {
    const conv = await seedConversation();
    const { turnId, executionKey } = await openTurn(conv);
    await observer(async (tx) => {
      assertKind(
        await agentStore.claimIteration(tx, { turnId, iteration: 1, lease: 11 }),
        "claimed",
      );
      assertKind(
        await agentStore.recordIterationOutcome(tx, {
          turnId,
          iteration: 1,
          lease: 11,
          verdict: { status: "awaiting_tools", outcome: drained(["read_file"]), intercepted: [] },
        }),
        "transitioned",
      );
    });

    const {
      won,
      lost,
      attempts: tries,
    } = await race(
      (runInTx) => fail(runInTx, conv, executionKey, "internal"),
      (runInTx) =>
        runInTx((tx) =>
          agentStore.startToolCall(tx, { turnId, iteration: 1, position: 0, lease: 11 }),
        ),
    );

    assertKind(won, "armed");
    expect(lost).toEqual(STALE);
    expect(tries).toBe(2);
    const [iteration] = await observer((tx) => agentStore.listTurnIterations(tx, turnId));
    expect(iteration?.iteration.status).toBe("failed");
    expect(iteration?.toolResults).toEqual([]);
  });

  it("an iteration claim reads the turn failed through 40001", async () => {
    const conv = await seedConversation();
    const { turnId, executionKey } = await openTurn(conv);

    const {
      won,
      lost,
      attempts: tries,
    } = await race(
      (runInTx) => fail(runInTx, conv, executionKey, "timed_out"),
      (runInTx) =>
        runInTx((tx) => agentStore.claimIteration(tx, { turnId, iteration: 1, lease: 11 })),
    );

    assertKind(won, "armed");
    expect(lost).toEqual(STALE);
    expect(tries).toBe(2);
    expect(await observer((tx) => agentStore.listTurnIterations(tx, turnId))).toEqual([]);
  });

  it("the cap row reads the turn failed through 40001", async () => {
    const conv = await seedConversation();
    const { turnId, executionKey } = await openTurn(conv);

    const { lost, attempts: tries } = await race(
      (runInTx) => fail(runInTx, conv, executionKey, "cancelled"),
      (runInTx) =>
        runInTx((tx) => agentStore.insertCapIteration(tx, { turnId, iteration: 21, lease: 11 })),
    );

    expect(lost).toEqual(STALE);
    expect(tries).toBe(2);
    expect(await observer((tx) => agentStore.listTurnIterations(tx, turnId))).toEqual([]);
  });

  it("the apology reads the turn failed through 40001", async () => {
    const conv = await seedConversation();
    const { turnId, executionKey } = await openTurn(conv);
    await observer((tx) => agentStore.insertCapIteration(tx, { turnId, iteration: 21, lease: 11 }));

    const { lost, attempts: tries } = await race(
      (runInTx) => fail(runInTx, conv, executionKey, "internal"),
      (runInTx) =>
        runInTx((tx) =>
          agentStore.setIterationApology(tx, { turnId, iteration: 21, apology: "sorry" }),
        ),
    );

    expect(lost).toEqual(STALE);
    expect(tries).toBe(2);
    const [cap] = await observer((tx) => agentStore.listTurnIterations(tx, turnId));
    expect(cap?.iteration).toMatchObject({ status: "degraded", apology: null });
  });

  it("a second Fail under the same key reads the first's commit and writes nothing", async () => {
    const conv = await seedConversation();
    const { executionKey } = await openTurn(conv);

    const {
      won,
      lost,
      attempts: tries,
    } = await race(
      (runInTx) => fail(runInTx, conv, executionKey, "internal"),
      (runInTx) => fail(runInTx, conv, executionKey, "internal"),
    );

    assertKind(won, "armed");
    expect(lost).toEqual(won);
    expect(tries).toBe(2);
    expect((await cooldownOf(conv))?.consecutiveFailures).toBe(1);
    const writeKey = turnFailedWriteKey(executionKey);
    const lapse = await observer((tx) =>
      tx
        .select()
        .from(owedEvents)
        .where(eq(owedEvents.eventId, cooldownLapseArmedEventId(writeKey))),
    );
    expect(lapse).toHaveLength(1);
  });
});

function startExit(args: FailExitArgs) {
  return flow.temporal.client.workflow.start("failExitTestWorkflow", {
    taskQueue: flow.taskQueue,
    workflowId: `fail-exit-${randomUUID()}`,
    args: [args],
  });
}

async function statusOf(workflowId: string): Promise<string | null> {
  try {
    return (await flow.temporal.client.workflow.getHandle(workflowId).describe()).status.name;
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return null;
    throw error;
  }
}

describe("the exit's write on the dev server", () => {
  it("retries through a database outage past five attempts and commits once Postgres returns", async () => {
    const conv = await seedConversation();
    const { turnId, executionKey } = await openTurn(conv);
    attempts.length = 0;
    outage.remaining = 6;

    const handle = await startExit({
      conversationId: conv.conversationId,
      executionKey,
      kind: "provider_unavailable",
      hold: false,
    });
    const verdict = await handle.result();

    expect(attempts).toEqual([...Array(6).fill("outage"), "committed"]);
    expect(verdict).toMatchObject({
      ok: true,
      value: { kind: "armed", turnId, consecutiveFailures: 1, causeClass: "A" },
    });
    expect(await turnStatus(turnId)).toBe("failed");
  });

  it("ends each attempt at lock_timeout while the conversation row is locked, and commits once it is released", async () => {
    const conv = await seedConversation();
    const { turnId, executionKey } = await openTurn(conv);
    attempts.length = 0;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = holderSql.begin(async (s) => {
      await s`SELECT id FROM conversations WHERE id = ${conv.conversationId} FOR UPDATE`;
      locked();
      await released;
    });
    await holding;

    const handle = await startExit({
      conversationId: conv.conversationId,
      executionKey,
      kind: "internal",
      hold: false,
    });
    try {
      await until(() => attempts.length >= 2, 20_000);
      expect(await turnStatus(turnId)).toBe("open");
    } finally {
      // A failing wait still ends the holder's transaction, which the file's teardown waits on.
      release();
      await holder;
    }
    const verdict = await handle.result();

    expect(attempts.at(-1)).toBe("committed");
    expect(attempts.slice(0, -1).every((attempt) => attempt === "lock_timeout")).toBe(true);
    expect(attempts.length).toBeGreaterThanOrEqual(3);
    expect(verdict).toMatchObject({ ok: true, value: { kind: "armed", turnId } });
    expect((await cooldownOf(conv))?.consecutiveFailures).toBe(1);
  });

  it.each([
    { writer: "the lane report", kind: "internal", verdict: "armed", settlementWake: "none" },
    { writer: "the reconciler", kind: "abandoned", verdict: "failed", settlementWake: "owed" },
  ] as const)(
    "fails a paused turn for $writer as it fails an open one, its pause cleared",
    async ({ kind, verdict, settlementWake }) => {
      const conv = await seedConversation();
      const { turnId, executionKey } = await openTurn(conv);
      await observer(async (tx) => {
        const locked = expectDefined(
          await agentStore.lockConversationForTurn(tx, conv.conversationId),
          "the conversation",
        );
        assertKind(
          await agentStore.pauseTurn(tx, locked, turnId, {
            reason: "provider_unavailable",
            generation: 1,
          }),
          "paused",
        );
      });

      const handle = await startExit({
        conversationId: conv.conversationId,
        executionKey,
        kind,
        hold: false,
      });
      try {
        await until(async () => (await turnStatus(turnId)) === "failed", 15_000);
        expect(await handle.result()).toMatchObject({ ok: true, value: { kind: verdict, turnId } });
      } finally {
        // An exit write that never commits retries without limit.
        await handle.terminate("the test ends the exit write").catch(() => undefined);
      }

      const [row] = await observer((tx) => tx.select().from(turns).where(eq(turns.id, turnId)));
      expect(row).toMatchObject({
        status: "failed",
        failureKind: kind,
        pauseReason: null,
        pauses: 1,
        settlementWake,
      });
      const [inbound] = await observer((tx) =>
        tx.select().from(inboundMessages).where(eq(inboundMessages.turnId, turnId)),
      );
      expect(inbound).toBeUndefined();
      const lapse = await observer((tx) =>
        tx
          .select()
          .from(owedEvents)
          .where(
            eq(owedEvents.eventId, cooldownLapseArmedEventId(turnFailedWriteKey(executionKey))),
          ),
      );
      expect(lapse).toHaveLength(verdict === "armed" ? 1 : 0);
      expect((await cooldownOf(conv))?.consecutiveFailures ?? 0).toBe(verdict === "armed" ? 1 : 0);
    },
  );

  it("terminated after its commit, the lapse wake it recorded still arrives", async () => {
    const conv = await seedConversation();
    const { turnId, executionKey } = await openTurn(conv);
    const writeKey = turnFailedWriteKey(executionKey);

    const handle = await startExit({
      conversationId: conv.conversationId,
      executionKey,
      kind: "internal",
      hold: true,
    });
    await until(async () => (await turnStatus(turnId)) === "failed", 15_000);
    await handle.terminate("the test terminates the workflow after its exit write");

    // Only this test's row goes out: the relay publishes every pending row.
    const lapseArmedId = cooldownLapseArmedEventId(writeKey);
    await observer(async (tx) => {
      const ours = await tx.select().from(owedEvents).where(eq(owedEvents.eventId, lapseArmedId));
      expect(ours).toHaveLength(1);
      await tx.delete(owedEvents).where(ne(owedEvents.eventId, lapseArmedId));
    });
    const relay = startOwedEventRelay({
      runInTx: observer,
      store: owedEventStore,
      publisher: createDualPublisher({
        inngest: { send: async () => ({ ids: [] }) },
        dispatcher: flow.dispatcher,
      }),
      dispatcher: flow.dispatcher,
      bounds: { ...OWED_RELAY_BOUNDS, periodMs: 60 * 60_000 },
    });
    await relay.wake();
    await relay.stop();

    const wakeId = flowWorkflowId(
      cooldownLapseWakeFunction.id,
      cooldownLapseArmedEventId(writeKey),
    );
    await until(async () => (await statusOf(wakeId)) === "RUNNING", 15_000);
    const wake = flow.temporal.client.workflow.getHandle(wakeId);
    expect(await wake.query(cooldownLapseStateQuery)).toMatchObject({
      phase: "sleeping",
      checks: 0,
    });
    await wake.terminate("the test ends the lapse wake's sleep");
  });
});
