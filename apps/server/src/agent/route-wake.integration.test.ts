/**
 * `route-wake` on the dev server: an `inbound/ready` dispatched to
 * `routeWakeWorkflow`, the origin each shape reads as, the verdicts and a
 * deleted conversation returned as the run's result, the activity's budget,
 * one run per event id, and a first attempt lost after its commit. The
 * activity is a fake scripted per wake, except for the wakes it routes
 * through the real binding against the file's database.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schemas.js";
import { type Transactor, transactor } from "../db/transactor.js";
import type { InboundReadyData } from "../inngest/events.js";
import type { ActivityOutcome } from "../temporal/activity.js";
import { FLOW_CAPS, flowWorkflowId } from "../temporal/flow/dispatcher.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { owedEvents } from "../temporal/store/schema.js";
import { type FlowHarness, recordHistory, startFlowHarness } from "../temporal/test/harness.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { mockDeliveryRouter } from "../test/factories.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../test/integration-file.js";
import { inboundMessages } from "../transport/store/schema.js";
import type {
  ConversationNotFound,
  RouteWakeActivities,
  RouteWakeArgs,
  RouteWakeVerdict,
} from "./handle-message/turn-activities.js";
import { DrizzleAgentStore } from "./store/index.js";
import { DrizzleTurnStore } from "./store/turns.js";
import { createRouteWakeActivities } from "./turn/route-wake.js";
import { turnFunctions } from "./turn-functions.js";

let flow: FlowHarness;
let sql: ReturnType<typeof postgres>;
let runInTx: Transactor;
const agentStore = new DrizzleAgentStore();

/** What each wake's attempts return, by `inbound/ready` id, in order; the last repeats. */
const scripts = new Map<
  string,
  Array<ActivityOutcome<RouteWakeVerdict, ConversationNotFound> | "throw">
>();
/** Wakes routed by the real binding, whose first attempt fails after its commit. */
const committedThenLost = new Set<string>();
const calls: RouteWakeArgs[] = [];

const activities: RouteWakeActivities = {
  routeWake: async (args) => {
    calls.push(args);
    if (committedThenLost.has(args.wakeEventId)) {
      const real = createRouteWakeActivities({
        runInTx,
        turnStore: new DrizzleTurnStore(),
        owedEvents: new DrizzleOwedEventStore(),
        relay: { wake: async () => undefined },
        agentStore,
        deliveryRouter: mockDeliveryRouter(),
      });
      const routed = await real.routeWake(args);
      if (callsOf(args.wakeEventId).length === 1) throw new Error("worker lost after the commit");
      return routed;
    }
    const script = expectDefined(scripts.get(args.wakeEventId), `${args.wakeEventId}'s script`);
    const next = expectDefined(script.length > 1 ? script.shift() : script[0], "an attempt");
    if (next === "throw") throw new Error("connection terminated");
    return next;
  },
  notifyPaused: async () => undefined,
};

const routeWakeFunction = expectDefined(
  turnFunctions().find((fn) => fn.id === "route-wake"),
  "route-wake",
);

beforeAll(async () => {
  sql = postgres(fileDatabaseUrl(), { max: 2 });
  runInTx = transactor(drizzle(sql, { schema }));
  flow = await startFlowHarness([routeWakeFunction], FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  await flow?.close();
  await sql?.end();
});

function callsOf(wakeEventId: string): RouteWakeArgs[] {
  return calls.filter((call) => call.wakeEventId === wakeEventId);
}

/** Dispatch one `inbound/ready`; resolves to its run's workflow id. */
async function ready(data: InboundReadyData, id: string): Promise<string> {
  expect((await flow.dispatcher.emit([{ name: "inbound/ready", id, data }])).isOk()).toBe(true);
  return flowWorkflowId(routeWakeFunction.id, id);
}

async function resultOf(workflowId: string): Promise<unknown> {
  return flow.temporal.client.workflow.getHandle(workflowId).result();
}

/** A conversation in the file's database, with one pending scheduled row. */
async function seedPending(): Promise<string> {
  return runInTx(async (tx) => {
    const profile = await agentStore
      .createProfile(tx, {
        userId: fileDefaultUserId(),
        name: `route-${randomBytes(4).toString("hex")}`,
        basePrompt: "be helpful",
        model: "claude-test",
        toolSet: [],
      })
      .then(expectOk);
    const conversation = await agentStore.createConversation(tx, {
      userId: fileDefaultUserId(),
      profileId: profile.id,
      isPrivate: true,
    });
    await tx.insert(inboundMessages).values({
      source: "scheduled",
      batchStatus: "pending",
      idempotencyKey: `scheduled:${randomUUID()}`,
      conversationId: conversation.id,
      content: "a fire",
      platformTs: new Date(),
    });
    return conversation.id;
  });
}

describe("route-wake", () => {
  it("routes a window wake and returns the verdict, on the activity's budget", async () => {
    const conversationId = randomUUID();
    const triggerInboundId = randomUUID();
    const id = `ready-${randomUUID()}`;
    scripts.set(id, [{ ok: true, value: { kind: "forwarded" } }]);

    const workflowId = await ready({ conversationId, triggerInboundId, origin: "window" }, id);

    expect(await resultOf(workflowId)).toEqual({ kind: "forwarded" });
    expect(callsOf(id)).toEqual([
      { conversationId, wakeEventId: id, wake: { origin: "window", triggerInboundId } },
    ]);
    const history = await flow.temporal.client.workflow.getHandle(workflowId).fetchHistory();
    const scheduled = expectDefined(
      history.events?.find((e) => e.activityTaskScheduledEventAttributes)
        ?.activityTaskScheduledEventAttributes,
      "the routing activity",
    );
    expect(scheduled.activityType?.name).toBe("routeWake");
    expect(scheduled.startToCloseTimeout?.seconds?.toString()).toBe("30");
    expect(scheduled.retryPolicy).toMatchObject({ maximumAttempts: 10 });
    expect(scheduled.retryPolicy?.maximumInterval?.seconds?.toString()).toBe("60");
    await recordHistory(flow, "route-wake", workflowId, null);
  });

  it("reads each origin: a window event without one, a settlement and a lapse", async () => {
    const conversationId = randomUUID();
    const turnId = randomUUID();
    const bare = `ready-${randomUUID()}`;
    const settlement = `ready-${randomUUID()}`;
    const lapse = `ready-${randomUUID()}`;
    scripts.set(bare, [{ ok: true, value: { kind: "none" } }]);
    scripts.set(settlement, [{ ok: true, value: { kind: "forwarded" } }]);
    scripts.set(lapse, [{ ok: true, value: { kind: "deferred", turnId } }]);

    const results = await Promise.all([
      ready({ conversationId, triggerInboundId: null }, bare).then(resultOf),
      ready(
        { conversationId, triggerInboundId: null, origin: "settlement", turnId },
        settlement,
      ).then(resultOf),
      ready({ conversationId, triggerInboundId: null, origin: "cooldown_lapse" }, lapse).then(
        resultOf,
      ),
    ]);

    expect(results).toEqual([
      { kind: "none" },
      { kind: "forwarded" },
      { kind: "deferred", turnId },
    ]);
    expect(callsOf(bare)[0]?.wake).toEqual({
      origin: "window",
      triggerInboundId: null,
    });
    expect(callsOf(settlement)[0]?.wake).toEqual({
      origin: "settlement",
      turnId,
    });
    expect(callsOf(lapse)[0]?.wake).toEqual({ origin: "cooldown_lapse" });
  });

  it("returns a deleted conversation as its result, without failing", async () => {
    const id = `ready-${randomUUID()}`;
    scripts.set(id, [{ ok: false, error: { kind: "conversation_not_found" } }]);

    const workflowId = await ready({ conversationId: randomUUID(), triggerInboundId: null }, id);

    expect(await resultOf(workflowId)).toEqual({ kind: "conversation_not_found" });
    const { status } = await flow.temporal.client.workflow.getHandle(workflowId).describe();
    expect(status.name).toBe("COMPLETED");
  });

  it("retries a failed attempt", async () => {
    const id = `ready-${randomUUID()}`;
    scripts.set(id, ["throw", { ok: true, value: { kind: "none" } }]);

    const workflowId = await ready({ conversationId: randomUUID(), triggerInboundId: null }, id);

    expect(await resultOf(workflowId)).toEqual({ kind: "none" });
    expect(callsOf(id)).toHaveLength(2);
  });

  it("starts one run for an event delivered twice", async () => {
    const id = `ready-${randomUUID()}`;
    scripts.set(id, [{ ok: true, value: { kind: "none" } }]);
    const data = { conversationId: randomUUID(), triggerInboundId: null };

    const first = await ready(data, id);
    await resultOf(first);
    const second = await ready(data, id);

    expect(second).toBe(first);
    expect(callsOf(id)).toHaveLength(1);
  });

  it("records the turn/wake once when the first attempt's result is lost after its commit", async () => {
    const conversationId = await seedPending();
    const id = `ready-${randomUUID()}`;
    committedThenLost.add(id);

    const workflowId = await ready({ conversationId, triggerInboundId: null }, id);

    expect(await resultOf(workflowId)).toEqual({ kind: "forwarded" });
    expect(callsOf(id)).toHaveLength(2);
    const rows = await runInTx((tx) =>
      tx
        .select({ event: owedEvents.event })
        .from(owedEvents)
        .where(eq(owedEvents.eventId, `turn-wake-${id}`)),
    );
    expect(rows).toEqual([
      {
        event: {
          name: "turn/wake",
          data: { conversationId, wakeEventId: id, origin: "window", triggerInboundId: null },
        },
      },
    ]);
  });
});
