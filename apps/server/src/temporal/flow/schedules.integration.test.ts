/**
 * Boot's Schedule reconcile, and cron runs' trigger ids, on the dev server
 * (design/orchestration-temporal.md → Surface).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  begun,
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../test/harness.js";
import { createRegistry, defineFunction, type RegisteredFunction } from "./define.js";
import { FLOW_CAPS } from "./dispatcher.js";
import { type FlowScheduleClient, reconcileSchedules } from "./schedules.js";

const NEVER = "0 0 1 1 *";

function cronAlone(schedule: string, paused: boolean): RegisteredFunction {
  return defineFunction({
    id: "tick-a",
    workflowType: "testCronWorkflow",
    cron: { schedule, paused },
  });
}

function cronWithTrigger(paused: boolean): RegisteredFunction {
  return defineFunction({
    id: "tick-b",
    trigger: "model-catalog/refresh.requested",
    workflowType: "testHandlerWorkflow",
    concurrency: { limit: 1 },
    idempotency: () => "requested",
    cron: { schedule: NEVER, paused },
  });
}

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness([cronAlone(NEVER, false), cronWithTrigger(true)], FLOW_CAPS);
});

afterAll(async () => {
  if (flow === undefined) return;
  await reconcile([]);
  await flow.close();
});

function reconcile(functions: RegisteredFunction[]) {
  return reconcileSchedules({
    schedules: flow.temporal.client.schedule,
    taskQueue: flow.taskQueue,
    registry: createRegistry(functions),
  });
}

async function listed(): Promise<string[]> {
  const ids: string[] = [];
  for await (const schedule of flow.temporal.client.schedule.list()) ids.push(schedule.scheduleId);
  return ids.sort();
}

const TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe("reconcileSchedules", () => {
  it("creates each declared Schedule with its paused state, and its runs derive ids from the scheduled time", async () => {
    const summary = await reconcile([cronAlone(NEVER, false), cronWithTrigger(true)]);
    expect(summary).toEqual({ created: ["cron:tick-a", "cron:tick-b"], updated: [], deleted: [] });

    const schedules = flow.temporal.client.schedule;
    const a = await schedules.getHandle("cron:tick-a").describe();
    const b = await schedules.getHandle("cron:tick-b").describe();
    expect([a.action.workflowType, a.state.paused, a.policies.overlap]).toEqual([
      "testCronWorkflow",
      false,
      "SKIP",
    ]);
    expect([b.action.workflowType, b.state.paused]).toEqual(["cronTickWorkflow", true]);

    await schedules.getHandle("cron:tick-a").trigger();
    await schedules.getHandle("cron:tick-b").trigger();
    await until(
      () =>
        begun(flow.journal, "cron:tick-a-").length === 1 &&
        begun(flow.journal, "tick-b:#cron:").length === 1,
      15_000,
    );
    const [aRun] = begun(flow.journal, "cron:tick-a-");
    const [bRun] = begun(flow.journal, "tick-b:#cron:");
    expect(aRun?.eventId).toMatch(/^cron:tick-a:/);
    expect(aRun?.eventId).toMatch(TIME);
    expect(bRun?.eventId).toMatch(/^cron:tick-b:/);
    expect(bRun?.eventId).toMatch(TIME);
    expect(bRun?.data).toEqual({
      functionId: "tick-b",
      scheduledTime: bRun?.eventId.slice("cron:tick-b:".length),
    });
    for await (const tick of flow.temporal.client.workflow.list({
      query: `WorkflowId STARTS_WITH "cron:tick-b-"`,
    })) {
      await recordHistory(flow, "cron-tick", tick.workflowId, null);
    }
  });

  it("leaves matching Schedules alone and updates changed ones, paused state included", async () => {
    expect(await reconcile([cronAlone(NEVER, false), cronWithTrigger(true)])).toEqual({
      created: [],
      updated: [],
      deleted: [],
    });
    const summary = await reconcile([cronAlone("0 0 2 1 *", false), cronWithTrigger(false)]);
    expect(summary).toEqual({ created: [], updated: ["cron:tick-a", "cron:tick-b"], deleted: [] });

    const schedules = flow.temporal.client.schedule;
    const a = await schedules.getHandle("cron:tick-a").describe();
    const b = await schedules.getHandle("cron:tick-b").describe();
    expect(a.action.args).toEqual([{ functionId: "tick-a", schedule: "0 0 2 1 *" }]);
    expect(b.state.paused).toBe(false);
  });

  it("deletes a Schedule no function declares", async () => {
    await until(async () => (await listed()).includes("cron:tick-b"), 10_000);
    const summary = await reconcile([cronAlone("0 0 2 1 *", false)]);
    expect(summary).toEqual({ created: [], updated: [], deleted: ["cron:tick-b"] });
    await until(async () => !(await listed()).includes("cron:tick-b"), 10_000);
    expect(await listed()).toContain("cron:tick-a");
  });

  it("passes over a Schedule still listed after its deletion", async () => {
    const schedules = flow.temporal.client.schedule;
    const list = () => [{ scheduleId: "cron:gone" }];
    const summary = await reconcileSchedules({
      schedules: {
        create: schedules.create.bind(schedules),
        getHandle: schedules.getHandle.bind(schedules),
        list,
      } as unknown as FlowScheduleClient,
      taskQueue: flow.taskQueue,
      registry: createRegistry([cronAlone("0 0 2 1 *", false)]),
    });
    expect(summary).toEqual({ created: [], updated: [], deleted: [] });
  });
});
