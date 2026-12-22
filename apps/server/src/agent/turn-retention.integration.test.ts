/// <reference path="../../test/vitest.d.ts" />

/**
 * `turn-retention` on the dev server (design/turn-workflow.md → Retention,
 * → Tests): its workflow over the real sweep, store and owner port against
 * the file's database and namespace. Owners are workflows on a task queue
 * nothing polls: one left running, one terminated, and an id the server
 * never saw. Rows past retention are written with a claim or insert time
 * older than the namespace's retention.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { isGrpcCancelledError, isGrpcDeadlineError } from "@temporalio/client";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schemas.js";
import { type Transactor, transactor } from "../db/transactor.js";
import { FLOW_CAPS } from "../temporal/flow/dispatcher.js";
import { type FlowHarness, recordHistory, startFlowHarness } from "../temporal/test/harness.js";
import { seedSession } from "../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../test/integration-file.js";
import { inboundMessages, replyDeliveries } from "../transport/store/schema.js";
import { DrizzleAgentStore } from "./store/index.js";
import { turnIterations, turns, turnToolResults } from "./store/schema.js";
import { temporalOwnerWorkflows } from "./turn/reconcile/owner-workflows.js";
import { createTurnRetentionActivities } from "./turn/retention/create-turn-retention-activities.js";
import { turnFunctions } from "./turn-functions.js";

const agentStore = new DrizzleAgentStore();

let flow: FlowHarness;
let client: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle<typeof schema>>;
let runInTx: Transactor;
/** A time older than the namespace's retention by an hour. */
let pastRetention: Date;

/** Owners no worker polls: started here, and left running or terminated. */
const OWNER_QUEUE = `turn-retention-owners-${randomUUID()}`;
const running: string[] = [];

beforeAll(async () => {
  client = postgres(fileDatabaseUrl(), { max: 2 });
  db = drizzle(client, { schema });
  runInTx = transactor(db);
  const retentionFunction = turnFunctions().filter((fn) => fn.id === "turn-retention");
  flow = await startFlowHarness(retentionFunction, FLOW_CAPS, {
    activities: {
      ...createTurnRetentionActivities({
        runInTx,
        turnRetentionStore: agentStore,
        // The harness's connection, which exists by the time an activity runs.
        owners: {
          status: (id, deadline) => temporalOwnerWorkflows(flow.temporal).status(id, deadline),
          retentionMs: () => temporalOwnerWorkflows(flow.temporal).retentionMs(),
        },
        now: () => new Date(),
      }),
    },
  });
  const retentionMs = await temporalOwnerWorkflows(flow.temporal).retentionMs();
  pastRetention = new Date(Date.now() - retentionMs - 60 * 60_000);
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

/** An owner workflow id: started and left running, started and terminated, or never started. */
async function owner(state: "running" | "closed" | "unknown"): Promise<string> {
  const id = `handle-message:owner-${randomUUID()}`;
  if (state === "unknown") return id;
  const handle = await flow.temporal.client.workflow.start("turnOwnerStandIn", {
    workflowId: id,
    taskQueue: OWNER_QUEUE,
    args: [],
  });
  if (state === "closed") await handle.terminate("the owner ends");
  else running.push(id);
  return id;
}

async function conversation(): Promise<string> {
  return runInTx(async (tx) => {
    const profile = await agentStore
      .createProfile(tx, {
        userId: fileDefaultUserId(),
        name: `retention-${randomBytes(4).toString("hex")}`,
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

type TurnShape = { status: "open" } | { status: "completed" } | { status: "abandoned" };

/** A turn claimed at `createdAt`, with one iteration holding one tool result. */
async function turn(
  shape: TurnShape,
  createdAt: Date,
): Promise<{ id: string; conversationId: string; replyId: string | null }> {
  const conversationId = await conversation();
  const completed = shape.status === "completed";
  const abandoned = shape.status === "abandoned";
  const userMessageId = completed ? await message(conversationId) : null;
  const replyId = completed ? await message(conversationId) : null;
  const [row] = await db
    .insert(turns)
    .values({
      executionKey: `handle-message:${randomUUID()}`,
      conversationId,
      status: abandoned ? "failed" : shape.status,
      batchSource: "user",
      failureKind: abandoned ? "abandoned" : null,
      inboundIds: [randomUUID()],
      deferredIds: [],
      settlementWake: abandoned ? "owed" : "none",
      probedCooldownEpoch: null,
      userMessageId,
      replyMessageId: replyId,
      pauses: 0,
      createdAt,
    })
    .returning({ id: turns.id });
  const id = expectDefined(row, "the turn").id;
  await db
    .insert(turnIterations)
    .values({ turnId: id, iteration: 1, lease: 1, status: completed ? "failed" : "open" });
  await db.insert(turnToolResults).values({
    turnId: id,
    iteration: 1,
    position: 0,
    lease: 1,
    toolUseId: "toolu_0",
    toolName: "web_search",
    status: "started",
  });
  return { id, conversationId, replyId };
}

async function delivery(
  reply: { conversationId: string; replyId: string | null },
  ownerWorkflowId: string,
  status: "owed" | "delivered",
  createdAt: Date,
): Promise<string> {
  const sessionId = await seedSession(runInTx, reply.conversationId);
  const [row] = await db
    .insert(replyDeliveries)
    .values({
      replyMessageId: expectDefined(reply.replyId, "the reply"),
      ownerWorkflowId,
      sessionId,
      part: "text",
      status,
      createdAt,
    })
    .returning({ id: replyDeliveries.id });
  return expectDefined(row, "the delivery").id;
}

async function iterationsOf(turnId: string): Promise<number> {
  const rows = await db
    .select({ id: turnIterations.id })
    .from(turnIterations)
    .where(eq(turnIterations.turnId, turnId));
  return rows.length;
}

async function remaining(ids: ReadonlyArray<string>): Promise<string[]> {
  const rows = await db
    .select({ id: replyDeliveries.id })
    .from(replyDeliveries)
    .where(inArray(replyDeliveries.id, [...ids]));
  return rows.map((row) => row.id).sort();
}

async function runRetention(): Promise<{ workflowId: string; summary: unknown }> {
  const workflowId = `turn-retention-test:${randomUUID()}`;
  const handle = await flow.temporal.client.workflow.start("turnRetentionWorkflow", {
    workflowId,
    taskQueue: flow.taskQueue,
    args: [{ functionId: "turn-retention", schedule: "23 * * * *" }],
  });
  return { workflowId, summary: await handle.result() };
}

describe("turn-retention", () => {
  it("sweeps terminal turns past retention and abandoned ones, keeps a turn whose reply is still owed, and keeps an open owner's owed delivery past retention", {
    timeout: 60_000,
  }, async () => {
    const now = new Date();
    // Past retention, a reply still owed to a running owner: the turn stays whole, its
    // delivered row goes on the age path.
    const held = await turn({ status: "completed" }, pastRetention);
    const deliveredHeld = await delivery(held, await owner("closed"), "delivered", pastRetention);
    const owedRunning = await delivery(held, await owner("running"), "owed", pastRetention);
    // Past retention, owed only to a closed and an unknown owner: the age path deletes both,
    // and the next run sweeps the turn's child rows.
    const lost = await turn({ status: "completed" }, pastRetention);
    const owedClosed = await delivery(lost, await owner("closed"), "owed", pastRetention);
    const owedUnknown = await delivery(lost, await owner("unknown"), "owed", pastRetention);
    // An abandoned turn goes at any age; an open turn past retention and a young turn stay.
    const abandoned = await turn({ status: "abandoned" }, now);
    const open = await turn({ status: "open" }, pastRetention);
    const young = await turn({ status: "completed" }, now);
    const owedYoung = await delivery(young, await owner("closed"), "owed", now);

    const first = await runRetention();

    expect(first.summary).toEqual({ turns: 1, deliveries: 3, lostDeliveries: 2 });
    expect(await iterationsOf(held.id)).toBe(1);
    expect(await iterationsOf(lost.id)).toBe(1);
    expect(await iterationsOf(abandoned.id)).toBe(0);
    expect(await iterationsOf(open.id)).toBe(1);
    expect(await iterationsOf(young.id)).toBe(1);
    expect(
      await remaining([deliveredHeld, owedRunning, owedClosed, owedUnknown, owedYoung]),
    ).toEqual([owedRunning, owedYoung].sort());
    await recordHistory(flow, "turn-retention", first.workflowId, null);

    const second = await runRetention();

    expect(second.summary).toEqual({ turns: 1, deliveries: 0, lostDeliveries: 0 });
    expect(await iterationsOf(lost.id)).toBe(0);
    expect(await iterationsOf(held.id)).toBe(1);
    expect(await remaining([owedRunning, owedYoung])).toEqual([owedRunning, owedYoung].sort());
    expect(await db.select({ id: turns.id }).from(turns).where(eq(turns.id, lost.id))).toEqual([
      { id: lost.id },
    ]);
  });

  it("bounds an owner read by its deadline on the worker's connection", async () => {
    const owners = temporalOwnerWorkflows(flow.temporal);
    const id = await owner("running");

    const late = await owners.status(id, new Date(Date.now() - 1_000)).then(
      () => null,
      (error: unknown) => error,
    );

    // The server's refusal and the client's own timer race: either ends the call.
    expect(isGrpcDeadlineError(late) || isGrpcCancelledError(late)).toBe(true);
    expect(await owners.status(id, new Date(Date.now() + 60_000))).toEqual({ kind: "running" });
  });
});
