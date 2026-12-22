/**
 * `route-wake` on the dev server: an `inbound/ready` dispatched to
 * `routeWakeWorkflow`, the origin each shape reads as, the verdicts and a
 * deleted conversation returned as the run's result, the activity's budget,
 * one run per event id, a first attempt lost after its commit, and the pause
 * notice a wake deferred to a paused turn owes, and under the `interrupt`
 * busy policy the request a `user` wake records and the `turnInterrupt`
 * signal it sends. The activity is a fake scripted per wake, except for the
 * wakes it routes through the real binding against the file's database; the
 * pause notice is the real binding, failing for the conversations a test
 * names. A turn's workflow is a stand-in on a task queue nothing polls, left
 * running or terminated: a signal lands in its history either way.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { historyToJSON } from "@temporalio/common/proto-utils";
import { Runtime } from "@temporalio/worker";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import * as schema from "../db/schemas.js";
import { type Transactor, transactor } from "../db/transactor.js";
import type { TurnBusyPolicy } from "../env.js";
import type { InboundReadyData } from "../inngest/events.js";
import type { ActivityOutcome } from "../temporal/activity.js";
import { FLOW_CAPS, flowWorkflowId } from "../temporal/flow/dispatcher.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { owedEvents } from "../temporal/store/schema.js";
import { type FlowHarness, recordHistory, startFlowHarness } from "../temporal/test/harness.js";
import { assertKind, expectDefined, expectOk } from "../test/assertions.js";
import { mockDeliveryRouter } from "../test/factories.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../test/integration-file.js";
import type { DeliveryRouter } from "../transport/delivery-router.js";
import { DrizzleTransportStore } from "../transport/store/index.js";
import { channelSessions, channels, inboundMessages } from "../transport/store/schema.js";
import type { AttachmentReader } from "./attachments/attachment-reader.js";
import { interruptTurn } from "./handle-message/interrupt-turn.js";
import type {
  ConversationNotFound,
  NotifyPausedArgs,
  RouteWakeActivities,
  RouteWakeArgs,
  RouteWakeVerdict,
} from "./handle-message/turn-activities.js";
import { DrizzleAgentStore } from "./store/index.js";
import { DrizzleTurnStore } from "./store/turns.js";
import { admitWake } from "./turn/admit-wake.js";
import { createRouteWakeActivities } from "./turn/route-wake.js";
import { turnFunctions } from "./turn-functions.js";

let flow: FlowHarness;
let sql: ReturnType<typeof postgres>;
let runInTx: Transactor;
const agentStore = new DrizzleAgentStore();
const turnStore = new DrizzleTurnStore();
const owedEventStore = new DrizzleOwedEventStore();
const notifyConversation = vi
  .fn<DeliveryRouter["notifyConversation"]>()
  .mockResolvedValue(undefined);

/** What each wake's attempts return, by `inbound/ready` id, in order; the last repeats. */
const scripts = new Map<
  string,
  Array<ActivityOutcome<RouteWakeVerdict, ConversationNotFound> | "throw">
>();
/** Wakes routed by the real binding, whose first attempt fails after its commit. */
const committedThenLost = new Set<string>();
/** Wakes routed by the real binding. */
const routedForReal = new Set<string>();
/** Wakes the real binding routes under the `interrupt` busy policy; the rest under `queue`. */
const interruptPolicy = new Set<string>();
/** Conversations whose pause notice fails every attempt. */
const failingNotice = new Set<string>();
const calls: RouteWakeArgs[] = [];
/** Turns' stand-in workflows left running, terminated after the file. */
const standIns: string[] = [];
/** The stand-ins' task queue, which no worker polls. */
const STAND_IN_QUEUE = `route-wake-turns-${randomUUID()}`;
const noticeCalls: NotifyPausedArgs[] = [];

function real(busyPolicy: TurnBusyPolicy): RouteWakeActivities {
  return createRouteWakeActivities({
    runInTx,
    turnStore,
    owedEvents: owedEventStore,
    relay: { wake: async () => undefined },
    busyPolicy,
    agentStore,
    deliveryRouter: mockDeliveryRouter({ notifyConversation }),
  });
}

const activities: RouteWakeActivities = {
  routeWake: async (args) => {
    calls.push(args);
    const policy = interruptPolicy.has(args.wakeEventId) ? "interrupt" : "queue";
    if (routedForReal.has(args.wakeEventId)) return real(policy).routeWake(args);
    if (committedThenLost.has(args.wakeEventId)) {
      const routed = await real(policy).routeWake(args);
      if (callsOf(args.wakeEventId).length === 1) throw new Error("worker lost after the commit");
      return routed;
    }
    const script = expectDefined(scripts.get(args.wakeEventId), `${args.wakeEventId}'s script`);
    const next = expectDefined(script.length > 1 ? script.shift() : script[0], "an attempt");
    if (next === "throw") throw new Error("connection terminated");
    return next;
  },
  notifyPaused: async (args) => {
    noticeCalls.push(args);
    if (failingNotice.has(args.conversationId)) throw new Error("delivery unreachable");
    return real("queue").notifyPaused(args);
  },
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
  for (const id of standIns) {
    await flow?.temporal.client.workflow
      .getHandle(id)
      .terminate("test done")
      .catch(() => undefined);
  }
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
  const conversationId = await seedConversation();
  await runInTx((tx) =>
    tx.insert(inboundMessages).values({
      source: "scheduled",
      batchStatus: "pending",
      idempotencyKey: `scheduled:${randomUUID()}`,
      conversationId,
      content: "a fire",
      platformTs: new Date(),
    }),
  );
  return conversationId;
}

/** A conversation in the file's database. */
async function seedConversation(): Promise<string> {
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
    return conversation.id;
  });
}

/** A pending inbound on the conversation; a `user` one arrives on a session. */
async function pendingRow(conversationId: string, source: "user" | "scheduled"): Promise<string> {
  return runInTx(async (tx) => {
    const session =
      source === "user"
        ? await tx
            .insert(channels)
            .values({ type: "web", credentials: {}, identityMode: "fixed" })
            .onConflictDoNothing()
            .returning({ id: channels.id })
            .then(async (inserted) => {
              const channelId =
                inserted[0]?.id ??
                expectDefined(
                  (await tx.select({ id: channels.id }).from(channels).limit(1))[0],
                  "a channel",
                ).id;
              const [row] = await tx
                .insert(channelSessions)
                .values({
                  channelId,
                  platformAddress: randomUUID(),
                  conversationId,
                  status: "active",
                  receive: "routed",
                })
                .returning({ id: channelSessions.id });
              return expectDefined(row, "the session").id;
            })
        : undefined;
    const [row] = await tx
      .insert(inboundMessages)
      .values({
        source,
        batchStatus: "pending",
        ...(session === undefined
          ? { idempotencyKey: `${source}:${randomUUID()}` }
          : { channelSessionId: session }),
        conversationId,
        content: `from ${source}`,
        platformTs: new Date(),
      })
      .returning({ id: inboundMessages.id });
    return expectDefined(row, "the inbound").id;
  });
}

/** A conversation whose turn, admitted on its pending row, is paused at generation 1. */
async function seedPausedTurn(): Promise<{ conversationId: string; turnId: string }> {
  const conversationId = await seedPending();
  const admitted = await admitWake(
    { runInTx, turnStore, owedEvents: owedEventStore, relay: { wake: async () => undefined } },
    {
      conversationId,
      executionKey: `handle-message:${randomUUID()}`,
      wake: { origin: "window", triggerInboundId: null },
    },
  );
  const admission = admitted._unsafeUnwrap();
  assertKind(admission, "admitted");
  const turnId = admission.turn.id;
  await moveTurn(conversationId, turnId, "paused");
  return { conversationId, turnId };
}

/** Pause the turn at generation 1, or resume it from there. */
async function moveTurn(conversationId: string, turnId: string, to: "paused" | "open") {
  await runInTx(async (tx) => {
    const locked = expectDefined(
      await turnStore.lockConversationForTurn(tx, conversationId),
      "the conversation",
    );
    const moved =
      to === "paused"
        ? await turnStore.pauseTurn(tx, locked, turnId, {
            reason: "provider_unavailable",
            generation: 1,
          })
        : await turnStore.resumeTurn(tx, locked, turnId, 1);
    expect(moved.kind).toBe(to === "paused" ? "paused" : "resumed");
  });
}

async function deferredIdsOf(turnId: string): Promise<ReadonlyArray<string>> {
  const turn = await runInTx((tx) => agentStore.getTurn(tx, turnId));
  return expectDefined(turn, "the turn").deferredIds;
}

async function owedWakeIds(wakeEventId: string): Promise<ReadonlyArray<string>> {
  const rows = await runInTx((tx) =>
    tx
      .select({ eventId: owedEvents.eventId })
      .from(owedEvents)
      .where(eq(owedEvents.eventId, `turn-wake-${wakeEventId}`)),
  );
  return rows.map((row) => row.eventId);
}

/** The activities the run scheduled and the signals it sent, from its history. */
async function commandsOf(workflowId: string) {
  const history = await flow.temporal.client.workflow.getHandle(workflowId).fetchHistory();
  const events = history.events ?? [];
  return {
    activities: events.flatMap((e) =>
      e.activityTaskScheduledEventAttributes ? [e.activityTaskScheduledEventAttributes] : [],
    ),
    signals: events.filter((e) => e.signalExternalWorkflowExecutionInitiatedEventAttributes),
  };
}

/** A turn's workflow id, its stand-in started on a queue nothing polls, left running or closed. */
async function standIn(state: "running" | "closed"): Promise<string> {
  const id = `handle-message:stand-in-${randomUUID()}`;
  const handle = await flow.temporal.client.workflow.start("turnStandIn", {
    workflowId: id,
    taskQueue: STAND_IN_QUEUE,
    args: [],
  });
  if (state === "closed") await handle.terminate("the turn's run has ended");
  else standIns.push(id);
  return id;
}

/** The signals `workflowId` received, from its history. */
async function signalsTo(workflowId: string) {
  const history = await flow.temporal.client.workflow.getHandle(workflowId).fetchHistory();
  return (history.events ?? []).flatMap((e) =>
    e.workflowExecutionSignaledEventAttributes ? [e.workflowExecutionSignaledEventAttributes] : [],
  );
}

/** An open `user` turn that `executionKey` runs, admitted over one pending `user` row. */
async function seedUserTurn(
  executionKey: string,
): Promise<{ conversationId: string; turnId: string }> {
  const conversationId = await seedConversation();
  await pendingRow(conversationId, "user");
  const admitted = await admitWake(
    { runInTx, turnStore, owedEvents: owedEventStore, relay: { wake: async () => undefined } },
    { conversationId, executionKey, wake: { origin: "window", triggerInboundId: null } },
  );
  const admission = admitted._unsafeUnwrap();
  assertKind(admission, "admitted");
  expect(admission.turn.batchSource).toBe("user");
  return { conversationId, turnId: admission.turn.id };
}

async function turnOf(turnId: string) {
  return expectDefined(await runInTx((tx) => agentStore.getTurn(tx, turnId)), "the turn");
}

function noticesTo(conversationId: string): number {
  return notifyConversation.mock.calls.filter(([id]) => id === conversationId).length;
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

  describe("a paused turn", () => {
    it("Defers a user window wake to it, sends one pause notice and no lane signal", async () => {
      const { conversationId, turnId } = await seedPausedTurn();
      const trigger = await pendingRow(conversationId, "user");
      const id = `ready-${randomUUID()}`;
      routedForReal.add(id);

      const workflowId = await ready(
        { conversationId, triggerInboundId: trigger, origin: "window" },
        id,
      );

      expect(await resultOf(workflowId)).toEqual({ kind: "notify_paused", turnId, generation: 1 });
      expect(await deferredIdsOf(turnId)).toEqual([trigger]);
      expect(noticesTo(conversationId)).toBe(1);
      expect(await owedWakeIds(id)).toEqual([]);
      const { activities: scheduled, signals } = await commandsOf(workflowId);
      expect(scheduled.map((a) => a.activityType?.name)).toEqual(["routeWake", "notifyPaused"]);
      const notice = expectDefined(scheduled[1], "the pause notice");
      expect(notice.startToCloseTimeout?.seconds?.toString()).toBe("30");
      expect(notice.retryPolicy).toMatchObject({ maximumAttempts: 3 });
      expect(signals).toEqual([]);
      await recordHistory(flow, "route-wake-notify-paused", workflowId, null);
    });

    it("Defers a wake triggered by no user row with no notice", async () => {
      const { conversationId, turnId } = await seedPausedTurn();
      const trigger = await pendingRow(conversationId, "scheduled");
      const id = `ready-${randomUUID()}`;
      routedForReal.add(id);

      const workflowId = await ready(
        { conversationId, triggerInboundId: trigger, origin: "window" },
        id,
      );

      expect(await resultOf(workflowId)).toEqual({ kind: "deferred", turnId });
      expect(await deferredIdsOf(turnId)).toEqual([trigger]);
      expect(noticesTo(conversationId)).toBe(0);
      expect((await commandsOf(workflowId)).activities.map((a) => a.activityType?.name)).toEqual([
        "routeWake",
      ]);
    });

    it("sends nothing for a wake after the turn resumed", async () => {
      const { conversationId, turnId } = await seedPausedTurn();
      await moveTurn(conversationId, turnId, "open");
      const trigger = await pendingRow(conversationId, "user");
      const id = `ready-${randomUUID()}`;
      routedForReal.add(id);

      const workflowId = await ready(
        { conversationId, triggerInboundId: trigger, origin: "window" },
        id,
      );

      expect(await resultOf(workflowId)).toEqual({ kind: "deferred", turnId });
      expect(noticesTo(conversationId)).toBe(0);
    });

    it("sends nothing when the turn resumed between routing and the notice", async () => {
      const { conversationId, turnId } = await seedPausedTurn();
      await moveTurn(conversationId, turnId, "open");
      const id = `ready-${randomUUID()}`;
      scripts.set(id, [{ ok: true, value: { kind: "notify_paused", turnId, generation: 1 } }]);

      const workflowId = await ready({ conversationId, triggerInboundId: null }, id);

      expect(await resultOf(workflowId)).toEqual({ kind: "notify_paused", turnId, generation: 1 });
      expect(noticeCalls.filter((call) => call.conversationId === conversationId)).toHaveLength(1);
      expect(noticesTo(conversationId)).toBe(0);
    });

    it("completes the run when the notice runs out of attempts", async () => {
      const conversationId = randomUUID();
      const turnId = randomUUID();
      failingNotice.add(conversationId);
      const id = `ready-${randomUUID()}`;
      scripts.set(id, [{ ok: true, value: { kind: "notify_paused", turnId, generation: 1 } }]);

      const workflowId = await ready({ conversationId, triggerInboundId: null }, id);

      expect(await resultOf(workflowId)).toEqual({ kind: "notify_paused", turnId, generation: 1 });
      expect(noticeCalls.filter((call) => call.conversationId === conversationId)).toHaveLength(3);
      const { status } = await flow.temporal.client.workflow.getHandle(workflowId).describe();
      expect(status.name).toBe("COMPLETED");
    });
  });

  describe("under the interrupt policy", () => {
    it("records the request with the Defer and signals turnInterrupt, with no payload, to the running turn", async () => {
      const executionKey = await standIn("running");
      const { conversationId, turnId } = await seedUserTurn(executionKey);
      const trigger = await pendingRow(conversationId, "user");
      const id = `ready-${randomUUID()}`;
      routedForReal.add(id);
      interruptPolicy.add(id);

      const workflowId = await ready(
        { conversationId, triggerInboundId: trigger, origin: "window" },
        id,
      );

      expect(await resultOf(workflowId)).toEqual({ kind: "interrupt", turnId, executionKey });
      expect(await turnOf(turnId)).toMatchObject({
        status: "open",
        interruptWakeId: id,
        deferredIds: [trigger],
      });
      expect(await owedWakeIds(id)).toEqual([]);
      const received = await signalsTo(executionKey);
      expect(received.map((s) => s.signalName)).toEqual(["turnInterrupt"]);
      expect(received[0]?.input?.payloads ?? []).toEqual([]);
      const { activities: scheduled, signals } = await commandsOf(workflowId);
      expect(scheduled.map((a) => a.activityType?.name)).toEqual(["routeWake"]);
      expect(signals).toHaveLength(1);
      const history = await flow.temporal.client.workflow.getHandle(workflowId).fetchHistory();
      const payloads = [...historyToJSON(history).matchAll(/"data":\s*"([^"]*)"/g)].map(
        ([, data]) => Buffer.from(data ?? "", "base64").toString(),
      );
      expect(payloads.some((payload) => payload.includes(turnId))).toBe(true);
      // Ids and kinds only: no row's content enters the run's history.
      expect(payloads.filter((payload) => payload.includes("from user"))).toEqual([]);
      await recordHistory(flow, "route-wake-interrupt", workflowId, null);
    });

    it("completes when the turn's workflow has closed, logging the signal not found", async () => {
      const executionKey = await standIn("closed");
      const { conversationId, turnId } = await seedUserTurn(executionKey);
      const trigger = await pendingRow(conversationId, "user");
      const id = `ready-${randomUUID()}`;
      routedForReal.add(id);
      interruptPolicy.add(id);
      // The process's runtime logger, which every file's worker logs through.
      const info = vi.spyOn(Runtime.instance().logger, "info");
      const warn = vi.spyOn(Runtime.instance().logger, "warn");

      try {
        const workflowId = await ready(
          { conversationId, triggerInboundId: trigger, origin: "window" },
          id,
        );

        expect(await resultOf(workflowId)).toEqual({ kind: "interrupt", turnId, executionKey });
        const { status } = await flow.temporal.client.workflow.getHandle(workflowId).describe();
        expect(status.name).toBe("COMPLETED");
        const history = await flow.temporal.client.workflow.getHandle(workflowId).fetchHistory();
        expect(
          (history.events ?? []).filter(
            (e) => e.signalExternalWorkflowExecutionFailedEventAttributes,
          ),
        ).toHaveLength(1);
        const ids = { conversationId, wakeEventId: id, turnId, executionKey };
        // Logged at info only when the failure's type is `ExternalWorkflowExecutionNotFound`.
        expect(info).toHaveBeenCalledWith(
          "route-wake: interrupt signal found the turn closed",
          expect.objectContaining(ids),
        );
        expect(
          warn.mock.calls.filter(([message]) => message === "route-wake: interrupt signal failed"),
        ).toEqual([]);
      } finally {
        info.mockRestore();
        warn.mockRestore();
      }
    });

    it("records the request once and signals once when the first attempt's result is lost after its commit", async () => {
      const executionKey = await standIn("running");
      const { conversationId, turnId } = await seedUserTurn(executionKey);
      const trigger = await pendingRow(conversationId, "user");
      const id = `ready-${randomUUID()}`;
      committedThenLost.add(id);
      interruptPolicy.add(id);

      const workflowId = await ready(
        { conversationId, triggerInboundId: trigger, origin: "window" },
        id,
      );

      expect(await resultOf(workflowId)).toEqual({ kind: "interrupt", turnId, executionKey });
      expect(callsOf(id)).toHaveLength(2);
      expect(await turnOf(turnId)).toMatchObject({ interruptWakeId: id, deferredIds: [trigger] });
      expect((await signalsTo(executionKey)).map((s) => s.signalName)).toEqual(["turnInterrupt"]);
    });

    it("answers a retry of the same wake with its recorded request, not a newer held turn", async () => {
      const first = await standIn("running");
      const { conversationId, turnId } = await seedUserTurn(first);
      const trigger = await pendingRow(conversationId, "user");
      const args: RouteWakeArgs = {
        conversationId,
        wakeEventId: `ready-${randomUUID()}`,
        wake: { origin: "window", triggerInboundId: trigger },
      };
      const asked = { ok: true, value: { kind: "interrupt", turnId, executionKey: first } };
      expect(await real("interrupt").routeWake(args)).toEqual(asked);
      // The turn stops before its user row; a newer turn admits the rows it released.
      const stopped = await interruptTurn(
        {
          runInTx,
          agentStore,
          transportStore: new DrizzleTransportStore(),
          attachmentReader: mock<AttachmentReader>(),
          owedEvents: owedEventStore,
          relay: { wake: async () => undefined },
        },
        { conversationId, turnId, generation: 0 },
      );
      expect(stopped._unsafeUnwrap()).toEqual({ kind: "released" });
      const newer = (
        await admitWake(
          {
            runInTx,
            turnStore,
            owedEvents: owedEventStore,
            relay: { wake: async () => undefined },
          },
          {
            conversationId,
            executionKey: await standIn("running"),
            wake: { origin: "settlement", turnId },
          },
        )
      )._unsafeUnwrap();
      assertKind(newer, "admitted");
      await pendingRow(conversationId, "user");

      expect(await real("interrupt").routeWake(args)).toEqual(asked);
      expect(await turnOf(newer.turn.id)).toMatchObject({
        status: "open",
        interruptWakeId: null,
        deferredIds: [],
      });
    });

    it("under the queue policy, Defers a user wake to a held user turn and records and signals nothing", async () => {
      const executionKey = await standIn("running");
      const { conversationId, turnId } = await seedUserTurn(executionKey);
      const trigger = await pendingRow(conversationId, "user");
      const id = `ready-${randomUUID()}`;
      routedForReal.add(id);

      const workflowId = await ready(
        { conversationId, triggerInboundId: trigger, origin: "window" },
        id,
      );

      expect(await resultOf(workflowId)).toEqual({ kind: "deferred", turnId });
      expect(await turnOf(turnId)).toMatchObject({ interruptWakeId: null, deferredIds: [trigger] });
      expect((await commandsOf(workflowId)).signals).toEqual([]);
      expect(await signalsTo(executionKey)).toEqual([]);
    });
  });
});
