/**
 * The read behind the `crons:heartbeat` entries against the dev server
 * (design/liveness.md → Cron heartbeats): real Schedules, and real runs that
 * complete, fail or never finish.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectDefined } from "../test/assertions.js";
import { readCronRuns, scheduledFunctions } from "./cron-runs.js";
import { createRegistry, defineFunction } from "./flow/define.js";
import { FLOW_CAPS } from "./flow/dispatcher.js";
import { reconcileSchedules } from "./flow/schedules.js";
import {
  deleteSchedules,
  type FlowHarness,
  runCronOnce,
  startFlowHarness,
  until,
} from "./test/harness.js";

const NEVER = { schedule: "0 0 1 1 *", paused: false };
const ALONE = defineFunction({ id: "beat-a", workflowType: "testCronWorkflow", cron: NEVER });
// Its id starts with the first's, which its runs must not count for.
const UNFINISHED = defineFunction({
  id: "beat-a-b",
  // The worker registers no such workflow, so its task fails until terminated.
  workflowType: "unregisteredWorkflow",
  cron: NEVER,
});
const TRIGGERED = defineFunction({
  id: "beat-t",
  trigger: "model-catalog/refresh.requested",
  workflowType: "testHandlerWorkflow",
  concurrency: { limit: 1 },
  cron: NEVER,
});
const FUNCTIONS = [ALONE, UNFINISHED, TRIGGERED];

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness(FUNCTIONS, FLOW_CAPS);
});

afterAll(async () => {
  if (flow === undefined) return;
  await deleteSchedules(flow);
  await flow.close();
});

async function observe(functionId: string) {
  const functions = scheduledFunctions(createRegistry(FUNCTIONS));
  const observations = await readCronRuns(flow.temporal, functions, 10_000);
  return expectDefined(observations.get(functionId), functionId);
}

/** When the function's last completed run did, once that is later than `after`. */
async function completedSince(functionId: string, after: Date): Promise<Date> {
  let last: Date | null = null;
  await until(async () => {
    last = (await observe(functionId)).lastCompletedAt;
    return last !== null && last > after;
  }, 15_000);
  return expectDefined<Date>(last, `${functionId}'s last completed run`);
}

const EPOCH = new Date(0);

function reconcile(functions: typeof FUNCTIONS) {
  return reconcileSchedules({
    schedules: flow.temporal.client.schedule,
    taskQueue: flow.taskQueue,
    registry: createRegistry(functions),
  });
}

describe("readCronRuns", () => {
  it("reads a cron's newest completed run, and a Schedule paused, resumed and deleted", async () => {
    expect(await observe("beat-a")).toEqual({
      schedule: { kind: "missing" },
      lastCompletedAt: null,
    });

    await (await runCronOnce(flow, ALONE)).result;
    const first = await completedSince("beat-a", EPOCH);
    await (await runCronOnce(flow, ALONE)).result;
    const second = await completedSince("beat-a", first);
    expect(second.getTime()).toBeGreaterThan(first.getTime());

    const handle = flow.temporal.client.schedule.getHandle("cron:beat-a");
    await handle.pause();
    expect((await observe("beat-a")).schedule).toMatchObject({ kind: "paused" });
    await handle.unpause();
    expect((await observe("beat-a")).schedule).toMatchObject({ kind: "active" });
    await handle.delete();
    await until(async () => (await observe("beat-a")).schedule.kind === "missing", 10_000);
    expect((await observe("beat-a")).lastCompletedAt).toEqual(second);
  }, 60_000);

  it("doesn't count a run that never finishes, or one that was terminated", async () => {
    const run = await runCronOnce(flow, UNFINISHED);
    run.result.catch(() => {});
    expect((await observe("beat-a-b")).lastCompletedAt).toBeNull();
    await flow.temporal.client.workflow.getHandle(run.workflowId).terminate();
    await until(async () => {
      const { status } = await flow.temporal.client.workflow.getHandle(run.workflowId).describe();
      return status.name === "TERMINATED";
    }, 10_000);
    expect((await observe("beat-a-b")).lastCompletedAt).toBeNull();
  }, 60_000);

  it("doesn't count a run of another workflow that the Schedule was edited to start", async () => {
    const run = await runCronOnce(flow, { ...UNFINISHED, workflowType: "testCronWorkflow" });
    await run.result;
    // Once the visibility store lists the run as completed, only its type keeps it out.
    await until(async () => {
      const query = `WorkflowId = "${run.workflowId}" AND ExecutionStatus = "Completed"`;
      for await (const _ of flow.temporal.client.workflow.list({ query })) return true;
      return false;
    }, 15_000);
    expect((await observe("beat-a-b")).lastCompletedAt).toBeNull();
  }, 60_000);

  it("counts a triggered cron by its tick's job, not by a requested run or the tick alone", async () => {
    await reconcile([TRIGGERED]);
    await flow.dispatcher.emit([
      { name: "model-catalog/refresh.requested", id: "beat-requested", data: {} },
    ]);
    await until(
      () => flow.journal.some((e) => e.workflowId === "beat-t:beat-requested" && e.mark === "end"),
      15_000,
    );
    expect((await observe("beat-t")).lastCompletedAt).toBeNull();

    await flow.temporal.client.schedule.getHandle("cron:beat-t").trigger();
    await completedSince("beat-t", EPOCH);
    expect(flow.journal.some((e) => e.workflowId.startsWith("beat-t:#cron:"))).toBe(true);
  }, 60_000);
});
