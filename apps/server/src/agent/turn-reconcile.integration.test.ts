/// <reference path="../../test/vitest.d.ts" />

/**
 * `turn-reconcile` on the dev server (design/turn-workflow.md → Stranded work
 * and the reconciler, → Tests): its workflow over the real scans, the real
 * re-drive and the real owner port against the file's database and
 * namespace. Owners are workflows on a task queue nothing polls: one left
 * running, others terminated, and ids the server never saw. The clock runs
 * past the grace. Fail (`failTurn`), `deliverToSession`, `failDelivery` and
 * `notifyStageRun` are fakes recording their calls; the fakes settle the delivery rows as the
 * real activities do. That admission's Consume absorbs the re-driven copy is
 * `admit-wake`'s, once its `redriven` arm lands.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { ApplicationFailure } from "@temporalio/common";
import { eq, inArray, like, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { ok } from "neverthrow";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schemas.js";
import { type Transactor, transactor } from "../db/transactor.js";
import { FLOW_CAPS } from "../temporal/flow/dispatcher.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { owedEvents } from "../temporal/store/schema.js";
import { type FlowHarness, recordHistory, startFlowHarness } from "../temporal/test/harness.js";
import { seedSession } from "../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../test/integration-file.js";
import { DrizzleTransportStore } from "../transport/store/index.js";
import { inboundMessages, replyDeliveries } from "../transport/store/schema.js";
import type {
  DeliverToSessionActivityArgs,
  FailDeliveryActivityArgs,
  FailTurnAndArmArgs,
} from "./handle-message/turn-activities.js";
import type { NotifyStageRunArgs } from "./pipeline/stage-activities.js";
import { DrizzleAgentStore } from "./store/index.js";
import { turns } from "./store/schema.js";
import { createTurnReconcileActivities } from "./turn/reconcile/create-turn-reconcile-activities.js";
import { RECONCILE_GRACE_MS, temporalOwnerWorkflows } from "./turn/reconcile/owner-workflows.js";
import { turnFunctions } from "./turn-functions.js";
import { turnReconcileStateQuery } from "./turn-reconcile.workflow.js";

const agentStore = new DrizzleAgentStore();
const transportStore = new DrizzleTransportStore();

let flow: FlowHarness;
let client: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle<typeof schema>>;
let runInTx: Transactor;

/** Owners no worker polls: started here, and left running or terminated. */
const OWNER_QUEUE = `turn-reconcile-owners-${randomUUID()}`;

const failCalls: FailTurnAndArmArgs[] = [];
const deliverCalls: DeliverToSessionActivityArgs[] = [];
const failDeliveryCalls: FailDeliveryActivityArgs[] = [];
/** Execution keys Fail has failed, and the turn each key holds. */
const failedKeys = new Set<string>();
const turnOfKey = new Map<string, string>();
/** The pipeline runs of stage turns, by the turn's execution key. */
const runOfKey = new Map<string, string>();
const notices: NotifyStageRunArgs[] = [];
/** Deliveries whose sends always fail. */
const unsendable = new Set<string>();

beforeAll(async () => {
  client = postgres(fileDatabaseUrl(), { max: 2 });
  db = drizzle(client, { schema });
  runInTx = transactor(db);
  const reconcileFunction = turnFunctions().filter((fn) => fn.id === "turn-reconcile");
  flow = await startFlowHarness(reconcileFunction, FLOW_CAPS, {
    activities: {
      ...createTurnReconcileActivities({
        runInTx,
        turnReconcileStore: agentStore,
        cutoverStore: agentStore,
        // The harness's connection, which exists by the time an activity runs.
        owners: {
          status: (id) => temporalOwnerWorkflows(flow.temporal).status(id),
          retentionMs: () => temporalOwnerWorkflows(flow.temporal).retentionMs(),
        },
        // Every owner closed in this file closed past the grace.
        now: () => new Date(Date.now() + RECONCILE_GRACE_MS + 60_000),
        owedEvents: new DrizzleOwedEventStore(),
        relay: { wake: async () => {} },
        failTurn: async (args) => {
          failCalls.push(args);
          const turnId = expectDefined(turnOfKey.get(args.executionKey), "the key's turn");
          if (failedKeys.has(args.executionKey)) {
            return ok({ kind: "settled", turnId, status: "failed" });
          }
          failedKeys.add(args.executionKey);
          const runId = runOfKey.get(args.executionKey);
          return ok({
            kind: "failed",
            turnId,
            stageRun: runId === undefined ? null : { kind: "failed", runId },
          });
        },
      }),
      deliverToSession: async (args: DeliverToSessionActivityArgs) => {
        deliverCalls.push(args);
        if (unsendable.has(args.deliveryId)) {
          throw ApplicationFailure.nonRetryable("nothing reached the session", "nothing_to_send");
        }
        await runInTx((tx) =>
          transportStore.settleReplyDelivery(tx, args.deliveryId, { status: "delivered" }),
        );
        return { ok: true, value: { kind: "delivered" } };
      },
      failDelivery: async (args: FailDeliveryActivityArgs) => {
        failDeliveryCalls.push(args);
        await runInTx((tx) =>
          transportStore.settleReplyDelivery(tx, args.deliveryId, {
            status: "failed",
            reason: "out_of_attempts",
          }),
        );
        return { kind: "failed" };
      },
      notifyStageRun: async (args: NotifyStageRunArgs) => {
        notices.push(args);
      },
    },
  });
});

afterAll(async () => {
  for (const id of running) {
    await flow?.temporal.client.workflow
      .getHandle(id)
      .terminate("test done")
      .catch(() => undefined);
  }
  await flow?.close();
  await client?.end();
});

const running: string[] = [];

/** An owner workflow id: started and left running, started and terminated, or never started. */
async function owner(state: "running" | "closed" | "unknown"): Promise<string> {
  const id = `handle-message:owner-${randomUUID()}`;
  if (state === "unknown") return id;
  const handle = await flow.temporal.client.workflow.start("turnOwnerStandIn", {
    workflowId: id,
    taskQueue: OWNER_QUEUE,
    args: [],
  });
  if (state === "closed") await handle.terminate("the owner ends with no report");
  else running.push(id);
  return id;
}

async function conversation(): Promise<string> {
  return runInTx(async (tx) => {
    const profile = await agentStore
      .createProfile(tx, {
        userId: fileDefaultUserId(),
        name: `reconcile-${randomBytes(4).toString("hex")}`,
        basePrompt: "be helpful",
        model: "claude-test",
        toolSet: [],
      })
      .then(expectOk);
    const created = await agentStore.createConversation(tx, {
      userId: fileDefaultUserId(),
      profileId: profile.id,
      isPrivate: true,
    });
    return created.id;
  });
}

/** An assistant row answering a fresh inbound. */
async function message(conversationId: string): Promise<string> {
  const [inbound] = await db
    .insert(inboundMessages)
    .values({
      source: "scheduled",
      batchStatus: "pending",
      idempotencyKey: `scheduled:${randomUUID()}`,
      conversationId,
      content: "prompt",
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  const conv = expectDefined(
    await runInTx((tx) => agentStore.getConversation(tx, conversationId)),
    "the conversation",
  );
  const row = await runInTx((tx) =>
    agentStore.insertMessage(tx, {
      conversationId,
      role: "assistant",
      content: "reply",
      profileId: conv.profileId,
      model: "claude-test",
      lastInboundMessageId: expectDefined(inbound, "the inbound").id,
      firstInboundMessageId: null,
    }),
  );
  return row.id;
}

type TurnShape =
  | { status: "open" }
  | { status: "completed"; settlementWake: "none" | "owed" }
  | { status: "interrupted"; settlementWake: "owed" }
  | { status: "failed"; settlementWake: "owed" };

/** A turn row as the transitions leave it, owned by `executionKey`. */
async function turn(
  conversationId: string,
  executionKey: string,
  shape: TurnShape,
): Promise<{ id: string; conversationId: string; replyId: string | null }> {
  const completed = shape.status === "completed" || shape.status === "interrupted";
  const owes = shape.status !== "open" && shape.settlementWake === "owed";
  const userMessageId = completed ? await message(conversationId) : null;
  const replyId = completed ? await message(conversationId) : null;
  const [row] = await db
    .insert(turns)
    .values({
      executionKey,
      conversationId,
      status: shape.status,
      batchSource: "user",
      failureKind: shape.status === "failed" ? "abandoned" : null,
      interruptWakeId: shape.status === "interrupted" ? `ready-${randomUUID()}` : null,
      inboundIds: [randomUUID()],
      deferredIds: completed && owes ? [randomUUID()] : [],
      settlementWake: owes ? "owed" : "none",
      probedCooldownEpoch: null,
      userMessageId,
      replyMessageId: replyId,
      pauses: 0,
    })
    .returning({ id: turns.id });
  const id = expectDefined(row, "the turn").id;
  turnOfKey.set(executionKey, id);
  return { id, conversationId, replyId };
}

async function owedDelivery(
  conversationId: string,
  replyMessageId: string,
  ownerWorkflowId: string,
): Promise<string> {
  const sessionId = await seedSession(runInTx, conversationId);
  const [row] = await db
    .insert(replyDeliveries)
    .values({ replyMessageId, ownerWorkflowId, sessionId, part: "text", status: "owed" })
    .returning({ id: replyDeliveries.id });
  return expectDefined(row, "the delivery").id;
}

async function wakeOf(turnId: string): Promise<string> {
  const [row] = await db
    .select({ wake: sql<string>`${turns.settlementWake}::text` })
    .from(turns)
    .where(eq(turns.id, turnId));
  return expectDefined(row, "the turn").wake;
}

async function deliveryStatus(id: string): Promise<string> {
  const [row] = await db
    .select({ status: replyDeliveries.status })
    .from(replyDeliveries)
    .where(eq(replyDeliveries.id, id));
  return expectDefined(row, "the delivery").status;
}

async function redriveEvents(): Promise<string[]> {
  const rows = await db
    .select({ eventId: owedEvents.eventId })
    .from(owedEvents)
    .where(like(owedEvents.eventId, "turn-settled-%:redrive"));
  return rows.map((row) => row.eventId).sort();
}

async function runReconcile(): Promise<{ workflowId: string; summary: unknown }> {
  const workflowId = `turn-reconcile-test:${randomUUID()}`;
  const handle = await flow.temporal.client.workflow.start("turnReconcileWorkflow", {
    workflowId,
    taskQueue: flow.taskQueue,
    args: [{ functionId: "turn-reconcile", schedule: "*/5 * * * *" }],
  });
  const summary = await handle.result();
  expect(await handle.query(turnReconcileStateQuery)).toEqual({ kind: "done" });
  return { workflowId, summary };
}

describe("turn-reconcile", () => {
  it("abandons stranded turns, re-drives owed wakes once and delivers a closed owner's rows once", {
    timeout: 60_000,
  }, async () => {
    // Held turns: a closed owner's and an unknown owner's are stranded; a running owner's is not.
    const closedHeld = await owner("closed");
    const heldClosed = await turn(await conversation(), closedHeld, { status: "open" });
    const unknownHeld = await owner("unknown");
    const heldUnknown = await turn(await conversation(), unknownHeld, { status: "open" });
    // The first is a pipeline stage's, whose Fail fails its run.
    const runId = randomUUID();
    runOfKey.set(closedHeld, runId);
    const busy = await conversation();
    await turn(busy, await owner("running"), { status: "open" });

    // Owed settlement wakes: a closed owner's and an unknown owner's past the grace are
    // re-driven; one behind a held turn is not.
    const settledConv = await conversation();
    const closedSettled = await owner("closed");
    const settled = await turn(settledConv, closedSettled, {
      status: "completed",
      settlementWake: "owed",
    });
    const abandonedOwed = await turn(await conversation(), await owner("unknown"), {
      status: "failed",
      settlementWake: "owed",
    });
    const behindHeld = await turn(busy, await owner("closed"), {
      status: "failed",
      settlementWake: "owed",
    });

    // Owed deliveries: the closed owner's rows are delivered, or failed when no send lands;
    // an unknown owner's and a running owner's are left.
    const replyId = expectDefined(settled.replyId, "the reply");
    const delivered = await owedDelivery(settledConv, replyId, closedSettled);
    const failing = await owedDelivery(settledConv, replyId, closedSettled);
    unsendable.add(failing);
    const unknownConv = await conversation();
    const unknownOwner = await owner("unknown");
    const unknownTurn = await turn(unknownConv, unknownOwner, {
      status: "completed",
      settlementWake: "none",
    });
    const leftUnknown = await owedDelivery(
      unknownConv,
      expectDefined(unknownTurn.replyId, "the reply"),
      unknownOwner,
    );
    const runningConv = await conversation();
    const runningOwner = await owner("running");
    const runningTurn = await turn(runningConv, runningOwner, {
      status: "completed",
      settlementWake: "none",
    });
    const leftRunning = await owedDelivery(
      runningConv,
      expectDefined(runningTurn.replyId, "the reply"),
      runningOwner,
    );

    const first = await runReconcile();

    expect(first.summary).toEqual({ abandoned: 2, rewoken: 2, delivered: 1, failedDeliveries: 1 });
    // In claim order, which is the turns' id order.
    expect(failCalls).toEqual([
      {
        conversationId: heldClosed.conversationId,
        executionKey: closedHeld,
        kind: "abandoned",
        writeKey: `abandoned:${closedHeld}`,
      },
      {
        conversationId: heldUnknown.conversationId,
        executionKey: unknownHeld,
        kind: "abandoned",
        writeKey: `abandoned:${unknownHeld}`,
      },
    ]);
    // The failed run's conversation is told; the chat turn's is not.
    expect(notices).toEqual([{ runId, notice: "failed" }]);
    expect(await redriveEvents()).toEqual(
      [`turn-settled-${settled.id}:redrive`, `turn-settled-${abandonedOwed.id}:redrive`].sort(),
    );
    expect(await wakeOf(settled.id)).toBe("redriven");
    expect(await wakeOf(abandonedOwed.id)).toBe("redriven");
    expect(await wakeOf(behindHeld.id)).toBe("owed");
    expect(deliverCalls).toEqual([
      { deliveryId: delivered, conversationId: settledConv, turnId: settled.id, streams: [] },
      { deliveryId: failing, conversationId: settledConv, turnId: settled.id, streams: [] },
    ]);
    expect(failDeliveryCalls).toEqual([
      { deliveryId: failing, conversationId: settledConv, turnId: settled.id },
    ]);
    expect(await deliveryStatus(delivered)).toBe("delivered");
    expect(await deliveryStatus(failing)).toBe("failed");
    expect(await deliveryStatus(leftUnknown)).toBe("owed");
    expect(await deliveryStatus(leftRunning)).toBe("owed");
    await recordHistory(flow, "turn-reconcile", first.workflowId, null);

    // The relay publishes and deletes the re-drives; a second scan adds none and sends nothing.
    await db.delete(owedEvents).where(inArray(owedEvents.eventId, await redriveEvents()));
    const sends = deliverCalls.length;

    const second = await runReconcile();

    expect(second.summary).toEqual({ abandoned: 0, rewoken: 0, delivered: 0, failedDeliveries: 0 });
    expect(await redriveEvents()).toEqual([]);
    expect(deliverCalls).toHaveLength(sends);
    expect(await deliveryStatus(leftUnknown)).toBe("owed");
  });

  it("re-drives the settlement wake an interrupted turn owes once its owner has closed", async () => {
    const interrupted = await turn(await conversation(), await owner("closed"), {
      status: "interrupted",
      settlementWake: "owed",
    });

    const { summary } = await runReconcile();

    expect(summary).toMatchObject({ abandoned: 0, rewoken: 1 });
    expect(await redriveEvents()).toEqual([`turn-settled-${interrupted.id}:redrive`]);
    expect(await wakeOf(interrupted.id)).toBe("redriven");
  });
});
