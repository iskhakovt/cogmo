/**
 * A lane's alarms and its carry guard under small caps
 * (design/orchestration-temporal.md → Lane): a backlog, a continue-as-new the
 * queue is too large for, and an alarm that fails.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { logger } from "../../logger.js";
import { type FlowHarness, recordHistory, startFlowHarness, until } from "../test/harness.js";
import { defineFunction } from "./define.js";
import type { FlowEvent, LaneAlarm } from "./types.js";

const CAPS = {
  lane: { jobsPerRun: 1, signalsPerRun: 2_000, backlogAlarm: 5, carryLimitBytes: 15_000 },
  window: { signalsPerRun: 2_000 },
};

const functions = [
  defineFunction({
    id: "alarmed",
    trigger: "conversation/idle",
    workflowType: "testHandlerWorkflow",
    concurrency: { key: (data) => data.conversationId, limit: 1 },
  }),
];

let flow: FlowHarness;
const errors = vi.spyOn(logger, "error");

beforeAll(async () => {
  flow = await startFlowHarness(functions, CAPS);
});

afterAll(async () => {
  errors.mockRestore();
  await flow?.close();
});

function isLaneAlarm(value: unknown): value is LaneAlarm {
  return typeof value === "object" && value !== null && "laneId" in value && "kind" in value;
}

/** The alarms the worker's `laneAlarm` activity logged during this test. */
function alarms(): LaneAlarm[] {
  return errors.mock.calls.flatMap(([meta, message]) =>
    message === "lane alarm" && isLaneAlarm(meta) ? [meta] : [],
  );
}

/** Emit `count` jobs on the lane of `conversationId`, in order, each holding it for `sleepMs`. */
async function enqueue(
  conversationId: string,
  tag: string,
  count: number,
  sleepMs: number,
): Promise<void> {
  for (let n = 0; n < count; n += 1) {
    const job: FlowEvent = {
      name: "conversation/idle",
      id: `idle:${tag}:${n}`,
      data: { conversationId },
    };
    flow.plans.set(job.id, { sleepMs, fail: null });
    const result = await flow.dispatcher.emit([job]);
    expect(result.isOk()).toBe(true);
  }
}

function endedJobs(tag: string): number {
  return flow.journal.filter(
    (entry) => entry.mark === "end" && entry.workflowId.startsWith(`alarmed:idle:${tag}:`),
  ).length;
}

async function runsOf(workflowId: string): Promise<string[]> {
  const statuses: string[] = [];
  for await (const run of flow.temporal.client.workflow.list({
    query: `WorkflowId = "${workflowId}"`,
  })) {
    statuses.push(run.status.name);
  }
  return statuses;
}

describe("lane alarms", () => {
  it("raises a backlog alarm once its queue reaches the cap", async () => {
    const conv = randomUUID();
    await enqueue(conv, conv, 7, 200);
    await until(() => alarms().some((alarm) => alarm.kind === "backlog"), 10_000);
    const backlog = alarms().find((alarm) => alarm.kind === "backlog");
    expect(backlog?.laneId).toBe(`lane:alarmed:${conv}`);
    expect(backlog?.queued).toBeGreaterThanOrEqual(5);
    await until(() => endedJobs(conv) === 7, 15_000);
  });

  it("keeps running when an alarm fails", async () => {
    const conv = `alarm-fails-${randomUUID()}`;
    const laneId = `lane:alarmed:${conv}`;
    await enqueue(conv, conv, 7, 100);
    await until(() => endedJobs(conv) === 7, 20_000);
    await until(async () => (await runsOf(laneId)).includes("COMPLETED"), 10_000);
    expect(await runsOf(laneId)).not.toContain("FAILED");
  });

  it("skips a continue-as-new whose queue passes the carry limit in UTF-8 bytes, and alarms", async () => {
    // Two UTF-8 bytes per character, one UTF-16 unit: the queue's JSON is ~8 K units, ~16 KB.
    const tag = randomUUID();
    await enqueue(`${tag}-${"é".repeat(8_000)}`, tag, 2, 500);
    await until(() => alarms().some((alarm) => alarm.kind === "continue_as_new_skipped"), 10_000);
    await until(() => endedJobs(tag) === 2, 10_000);
    const skipped = alarms().find((alarm) => alarm.kind === "continue_as_new_skipped");
    const laneId = skipped?.laneId ?? "";
    await until(async () => (await runsOf(laneId)).includes("COMPLETED"), 10_000);
    expect(await runsOf(laneId)).toEqual(["COMPLETED"]);
    await recordHistory(flow, "lane-alarms", laneId, null);
  });
});
