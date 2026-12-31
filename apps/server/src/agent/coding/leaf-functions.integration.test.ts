/**
 * The coding leaf functions on the dev server: which terminal event starts
 * which run, one run per task however often the event is emitted, and each
 * workflow's attempts. The activities are fakes; their use cases have unit
 * tests of their own.
 */

import { randomUUID } from "node:crypto";
import { WorkflowFailedError } from "@temporalio/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import type { FlowEvent } from "../../temporal/flow/types.js";
import {
  deleteSchedules,
  type FlowHarness,
  recordHistory,
  runCronOnce,
  startFlowHarness,
} from "../../temporal/test/harness.js";
import { expectDefined } from "../../test/assertions.js";
import type { CodingLeafActivities } from "./leaf-activities.js";
import { codingLeafFunctions } from "./leaf-functions.js";
import type { CodingLeftoverActivities } from "./leftover-activities.js";

const autoRegisterSkill = vi.fn<CodingLeafActivities["autoRegisterSkill"]>();
const announceTaskFailure = vi.fn<CodingLeafActivities["announceTaskFailure"]>();
const listDueCodingLeftovers = vi.fn<CodingLeftoverActivities["listDueCodingLeftovers"]>();
const cleanCodingLeftover = vi.fn<CodingLeftoverActivities["cleanCodingLeftover"]>();
const tellCodingLeftovers = vi.fn<CodingLeftoverActivities["tellCodingLeftovers"]>();
const activities: CodingLeafActivities & CodingLeftoverActivities = {
  autoRegisterSkill,
  announceTaskFailure,
  listDueCodingLeftovers,
  cleanCodingLeftover,
  tellCodingLeftovers,
};

function prOpened(taskId: string, id: string): FlowEvent {
  return {
    name: "coding/task/pr-opened",
    id,
    data: { taskId, prUrl: "https://github.com/owner/example/pull/7", prNumber: 7 },
  };
}

function failed(taskId: string, id: string): FlowEvent {
  return {
    name: "coding/task/failed",
    id,
    data: { taskId, reason: "presubmit_refused" },
  };
}

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness(codingLeafFunctions(), FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  if (flow) await deleteSchedules(flow);
  await flow?.close();
});

async function emit(events: FlowEvent[]): Promise<void> {
  const result = await flow.dispatcher.emit(events);
  expect(result.isOk()).toBe(true);
}

function result(workflowId: string): Promise<unknown> {
  return flow.temporal.client.workflow.getHandle(workflowId).result();
}

function callsFor(fn: { mock: { calls: Array<[{ taskId: string }]> } }, taskId: string): number {
  return fn.mock.calls.filter(([args]) => args.taskId === taskId).length;
}

describe("coding/task/pr-opened", () => {
  it("registers the skill once per task, however often it is emitted", async () => {
    const taskId = randomUUID();
    autoRegisterSkill.mockResolvedValue({ kind: "skipped", reason: "not_skills_repo" });

    await emit([prOpened(taskId, `pr-opened-${taskId}`)]);
    await emit([prOpened(taskId, `pr-opened-${taskId}-redelivered`)]);

    expect(await result(`coding-auto-register-skill:${taskId}`)).toEqual({
      kind: "skipped",
      reason: "not_skills_repo",
    });
    expect(autoRegisterSkill.mock.calls.filter(([args]) => args.taskId === taskId)).toEqual([
      [{ taskId }],
    ]);
    await recordHistory(
      flow,
      "coding-auto-register-skill",
      `coding-auto-register-skill:${taskId}`,
      null,
    );
  });

  it("makes one register attempt: a failed register is final", async () => {
    const taskId = randomUUID();
    autoRegisterSkill.mockRejectedValue(new Error("register exploded"));

    await emit([prOpened(taskId, `pr-opened-${taskId}`)]);

    await expect(result(`coding-auto-register-skill:${taskId}`)).rejects.toBeInstanceOf(
      WorkflowFailedError,
    );
    expect(callsFor(autoRegisterSkill, taskId)).toBe(1);
  });
});

describe("coding/task/failed", () => {
  it("announces once per task across the run's emit and reconcile's", async () => {
    const taskId = randomUUID();
    announceTaskFailure.mockResolvedValue({ kind: "announced" });

    await emit([failed(taskId, `task-failed-${taskId}`)]);
    await emit([failed(taskId, "reconcile-run-1")]);

    expect(await result(`coding-announce-task-failure:${taskId}`)).toEqual({ kind: "announced" });
    expect(announceTaskFailure.mock.calls.filter(([args]) => args.taskId === taskId)).toEqual([
      [{ taskId, reason: "presubmit_refused" }],
    ]);
    await recordHistory(
      flow,
      "coding-announce-task-failure",
      `coding-announce-task-failure:${taskId}`,
      null,
    );
  });
});

describe("the coding-leftovers Schedule", () => {
  it("settles the due clones one after another, past one whose check is lost, then tells the owner", async () => {
    listDueCodingLeftovers.mockResolvedValue(["task-1", "task-2", "task-3"]);
    cleanCodingLeftover.mockImplementation(async ({ taskId }) => {
      if (taskId === "task-2") throw new Error("the worker died");
      return taskId === "task-1" ? "removed" : "kept";
    });
    tellCodingLeftovers.mockResolvedValue(2);
    const fn = expectDefined(
      codingLeafFunctions().find(({ id }) => id === "coding-leftovers"),
      "coding-leftovers",
    );

    const run = await runCronOnce(flow, fn);

    expect(await run.result).toEqual({ outcomes: ["removed", "lost", "kept"], told: 2 });
    // One attempt each: the lost one waits for the next day's run.
    expect(cleanCodingLeftover.mock.calls.map(([args]) => args.taskId)).toEqual([
      "task-1",
      "task-2",
      "task-3",
    ]);
    await recordHistory(flow, "coding-leftovers", run.workflowId, null);
  });
});
