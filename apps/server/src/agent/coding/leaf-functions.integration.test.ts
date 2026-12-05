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
import { type FlowHarness, recordHistory, startFlowHarness } from "../../temporal/test/harness.js";
import type { CodingLeafActivities } from "./leaf-activities.js";
import { codingLeafFunctions } from "./leaf-functions.js";

const autoRegisterSkill = vi.fn<CodingLeafActivities["autoRegisterSkill"]>();
const deleteRunBranch = vi.fn<CodingLeafActivities["deleteRunBranch"]>();
const announceTaskFailure = vi.fn<CodingLeafActivities["announceTaskFailure"]>();
const activities: CodingLeafActivities = {
  autoRegisterSkill,
  deleteRunBranch,
  announceTaskFailure,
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
    data: { taskId, reason: "presubmit_refused", detail: "ruff: E501" },
  };
}

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness(codingLeafFunctions(), FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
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
  it("registers the skill and deletes the run branch once per task, however often it is emitted", async () => {
    const taskId = randomUUID();
    autoRegisterSkill.mockResolvedValue({ kind: "skipped", reason: "not the skills repo" });
    deleteRunBranch.mockResolvedValue({ kind: "deleted" });

    await emit([prOpened(taskId, `pr-opened-${taskId}`)]);
    await emit([prOpened(taskId, `pr-opened-${taskId}-redelivered`)]);

    expect(await result(`coding-auto-register-skill:${taskId}`)).toEqual({
      kind: "skipped",
      reason: "not the skills repo",
    });
    expect(await result(`coding-cleanup-run-branch:${taskId}`)).toEqual({ kind: "deleted" });
    expect(autoRegisterSkill.mock.calls.filter(([args]) => args.taskId === taskId)).toEqual([
      [{ taskId }],
    ]);
    expect(callsFor(deleteRunBranch, taskId)).toBe(1);
    await recordHistory(
      flow,
      "coding-auto-register-skill",
      `coding-auto-register-skill:${taskId}`,
      null,
    );
    await recordHistory(
      flow,
      "coding-cleanup-run-branch",
      `coding-cleanup-run-branch:${taskId}`,
      null,
    );
  });

  it("makes one register attempt: a failed register is final", async () => {
    const taskId = randomUUID();
    autoRegisterSkill.mockRejectedValue(new Error("register exploded"));
    deleteRunBranch.mockResolvedValue({ kind: "deleted" });

    await emit([prOpened(taskId, `pr-opened-${taskId}`)]);

    await expect(result(`coding-auto-register-skill:${taskId}`)).rejects.toBeInstanceOf(
      WorkflowFailedError,
    );
    expect(callsFor(autoRegisterSkill, taskId)).toBe(1);
  });

  it("retries a run-branch delete that failed", async () => {
    const taskId = randomUUID();
    autoRegisterSkill.mockResolvedValue({ kind: "skipped", reason: "not the skills repo" });
    deleteRunBranch.mockReset();
    deleteRunBranch
      .mockRejectedValueOnce(new Error("GitHub answered 502"))
      .mockResolvedValue({ kind: "deleted" });

    await emit([prOpened(taskId, `pr-opened-${taskId}`)]);

    expect(await result(`coding-cleanup-run-branch:${taskId}`)).toEqual({ kind: "deleted" });
    expect(callsFor(deleteRunBranch, taskId)).toBe(2);
  });
});

describe("coding/task/failed", () => {
  it("announces once per task across the run's emit and reconcile's, and keeps the run branch", async () => {
    const taskId = randomUUID();
    announceTaskFailure.mockResolvedValue({ kind: "announced" });

    await emit([failed(taskId, `task-failed-${taskId}`)]);
    await emit([failed(taskId, "reconcile-run-1")]);

    expect(await result(`coding-announce-task-failure:${taskId}`)).toEqual({ kind: "announced" });
    expect(await result(`coding-keep-run-branch:${taskId}`)).toEqual({ kind: "kept" });
    expect(announceTaskFailure.mock.calls.filter(([args]) => args.taskId === taskId)).toEqual([
      [{ taskId, reason: "presubmit_refused", detail: "ruff: E501" }],
    ]);
    expect(callsFor(deleteRunBranch, taskId)).toBe(0);
    await recordHistory(
      flow,
      "coding-announce-task-failure",
      `coding-announce-task-failure:${taskId}`,
      null,
    );
    await recordHistory(flow, "coding-keep-run-branch", `coding-keep-run-branch:${taskId}`, null);
  });

  it("leaves a later pr-opened for the same task its own cleanup run", async () => {
    const taskId = randomUUID();
    announceTaskFailure.mockResolvedValue({ kind: "skipped", reason: "not_skills_repo" });
    autoRegisterSkill.mockResolvedValue({ kind: "skipped", reason: "not the skills repo" });
    deleteRunBranch.mockResolvedValue({ kind: "deleted" });

    await emit([failed(taskId, `task-failed-${taskId}`)]);
    expect(await result(`coding-keep-run-branch:${taskId}`)).toEqual({ kind: "kept" });
    await emit([prOpened(taskId, `pr-opened-${taskId}`)]);

    expect(await result(`coding-cleanup-run-branch:${taskId}`)).toEqual({ kind: "deleted" });
    expect(callsFor(deleteRunBranch, taskId)).toBe(1);
  });
});
