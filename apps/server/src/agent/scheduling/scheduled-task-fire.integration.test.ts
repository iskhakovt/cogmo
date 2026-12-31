/// <reference path="../../../test/vitest.d.ts" />

/**
 * `scheduled-task-fire` on the dev server over the file's database: a fire's
 * event runs the admission on the task's lane, a failing admission exhausts
 * its three attempts and leaves the fire `owed`, and duplicate deliveries,
 * under the event's id or another, admit the fire once.
 */

import { randomBytes } from "node:crypto";
import { WorkflowNotFoundError } from "@temporalio/client";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../../db/schemas.js";
import { type Transactor, transactor } from "../../db/transactor.js";
import { buildScheduledTaskFireEvent } from "../../temporal/events.js";
import { FLOW_CAPS, runId } from "../../temporal/flow/dispatcher.js";
import type { FlowEvent } from "../../temporal/flow/types.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../../temporal/test/harness.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../../test/integration-file.js";
import { someoneThere } from "../../test/someone-there.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { DrizzleAgentStore } from "../store/index.js";
import {
  createScheduledTaskFireActivities,
  scheduledTaskFireFunction,
} from "./scheduled-task-fire.js";

const agentStore = new DrizzleAgentStore();
const transportStore = new DrizzleTransportStore();
const owedStore = new DrizzleOwedEventStore();
const NOW = new Date("2026-05-14T09:01:00.000Z");
const SLOT = "2026-05-14T09:00:00.000Z";

let sql: ReturnType<typeof postgres>;
let runInTx: Transactor;
let flow: FlowHarness;
/** While set, every persist of an inbound throws: the admission's transaction rolls back. */
let persistFails = false;
let persistAttempts = 0;
const relay = { wake: vi.fn(async () => undefined) };

beforeAll(async () => {
  sql = postgres(fileDatabaseUrl(), { max: 4 });
  runInTx = transactor(drizzle(sql, { schema }));
  flow = await startFlowHarness([scheduledTaskFireFunction], FLOW_CAPS, {
    activities: {
      ...createScheduledTaskFireActivities({
        runInTx,
        agentStore,
        transportStore: {
          findReachableChannelsForUserProfile: (tx, userId, profileId) =>
            transportStore.findReachableChannelsForUserProfile(tx, userId, profileId),
          findInboundByIdempotencyKey: (tx, key) =>
            transportStore.findInboundByIdempotencyKey(tx, key),
          lockSession: (tx, sessionId) => transportStore.lockSession(tx, sessionId),
          moveSession: (tx, channelId, address, session) =>
            transportStore.moveSession(tx, channelId, address, session),
          persistInbound: async (tx, params) => {
            persistAttempts += 1;
            if (persistFails) throw new Error("db blip (test fault)");
            return transportStore.persistInbound(tx, params);
          },
        },
        owedEvents: owedStore,
        isSomeoneThere: someoneThere(() => false),
        idleTimeoutMs: 5 * 60_000,
        clock: () => NOW,
        relay,
      }),
    },
  });
});

afterAll(async () => {
  await flow?.close();
  await sql?.end();
});

/** A task with a reachable channel and the owed fire of `SLOT`. */
async function seed(): Promise<{ taskId: string; fireId: string }> {
  return runInTx(async (tx) => {
    const tag = randomBytes(4).toString("hex");
    const userId = fileDefaultUserId();
    const profile = await agentStore
      .createProfile(tx, {
        userId,
        name: `fire-fn-${tag}`,
        basePrompt: "be helpful",
        model: "claude-test",
        toolSet: [],
      })
      .then(expectOk);
    const channel = await transportStore.createChannel(tx, {
      type: `it-fire-fn-${tag}`,
      credentials: {},
      identityMode: "fixed",
    });
    await transportStore.swapSession(tx, channel.id, `addr-${tag}`, {
      conversationId: (
        await agentStore.createConversation(tx, {
          userId,
          profileId: profile.id,
          isPrivate: true,
        })
      ).id,
      receive: "routed",
    });
    const task = await agentStore.createScheduledTask(tx, {
      userId,
      profileId: profile.id,
      kind: "recurring",
      cron: "0 * * * *",
      timezone: "UTC",
      prompt: "hourly",
      nextRunAt: new Date("2026-05-14T10:00:00.000Z"),
      enabled: true,
      lateness: { kind: "next_occurrence" },
      origin: { kind: "unclassed" },
      source: "wizard",
    });
    const { fire } = await agentStore.insertOrRecoverFire(tx, {
      scheduleId: task.scheduleId,
      scheduledFor: new Date(SLOT),
      missedSlots: 0,
      expiresAt: null,
      initial: { status: "owed" },
    });
    return { taskId: task.id, fireId: fire.id };
  });
}

async function emit(event: FlowEvent): Promise<string> {
  expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
  return runId(scheduledTaskFireFunction, event);
}

/** The job's outcome, once its lane has started it. */
async function outcome(workflowId: string): Promise<unknown> {
  const handle = flow.temporal.client.workflow.getHandle(workflowId);
  await until(
    () =>
      handle.describe().then(
        () => true,
        (error: unknown) => {
          if (error instanceof WorkflowNotFoundError) return false;
          throw error;
        },
      ),
    15_000,
  );
  return handle.result().then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  );
}

function fireStatus(fireId: string) {
  return runInTx(async (tx) => (await agentStore.getFire(tx, fireId))?.status);
}

function inboundsOf(taskId: string) {
  return runInTx((tx) =>
    tx
      .select({ id: inboundMessages.id })
      .from(inboundMessages)
      .where(eq(inboundMessages.idempotencyKey, `${taskId}:${SLOT}`)),
  );
}

function owedArrivals(inboundId: string) {
  return runInTx((tx) =>
    tx
      .select({ id: owedEvents.id })
      .from(owedEvents)
      .where(eq(owedEvents.eventId, `inbound-arrived-${inboundId}`)),
  );
}

describe("scheduled-task-fire", () => {
  it("admits the fire on its task's lane and owes the arrival", async () => {
    const { taskId, fireId } = await seed();
    const event = buildScheduledTaskFireEvent({ taskId, scheduledFor: SLOT });

    const workflowId = await emit(event);

    const result = await outcome(workflowId);
    expect(result).toMatchObject({ ok: true, value: { kind: "dispatched" } });
    expect(await fireStatus(fireId)).toBe("dispatched");
    const [inbound, ...more] = await inboundsOf(taskId);
    expect(more).toEqual([]);
    expect(await owedArrivals(expectDefined(inbound, "inbound").id)).toHaveLength(1);
    expect(flow.published).toEqual([]);
    await recordHistory(flow, "scheduled-task-fire", workflowId, null);
  });

  it("leaves the fire owed after a failing admission's three attempts", {
    timeout: 60_000,
  }, async () => {
    const { taskId, fireId } = await seed();
    persistFails = true;
    persistAttempts = 0;
    try {
      const workflowId = await emit(buildScheduledTaskFireEvent({ taskId, scheduledFor: SLOT }));

      expect(await outcome(workflowId)).toMatchObject({ ok: false });
      expect(persistAttempts).toBe(3);
    } finally {
      persistFails = false;
    }
    expect(await fireStatus(fireId)).toBe("owed");
    expect(await inboundsOf(taskId)).toEqual([]);
  });

  it("admits the fire once across duplicate deliveries, under its id or another", async () => {
    const { taskId, fireId } = await seed();
    const event = buildScheduledTaskFireEvent({ taskId, scheduledFor: SLOT });
    persistAttempts = 0;

    const first = await emit(event);
    await emit(event);
    const firstOutcome = await outcome(first);
    await emit(event);
    const redelivered = await emit({ ...event, id: `${event.id}:redelivered` });

    expect(await outcome(redelivered)).toEqual(firstOutcome);
    expect(firstOutcome).toMatchObject({ ok: true, value: { kind: "dispatched" } });
    expect(persistAttempts).toBe(1);
    expect(await fireStatus(fireId)).toBe("dispatched");
    expect(await inboundsOf(taskId)).toHaveLength(1);
  });
});
