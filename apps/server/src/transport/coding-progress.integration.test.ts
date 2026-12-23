/**
 * `coding-progress` on the dev server: one follow per task start, its
 * verdicts the run's result. The activity is a fake; its use case is the
 * unit tier's.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCodingTaskStartEvent } from "../temporal/events.js";
import { FLOW_CAPS } from "../temporal/flow/dispatcher.js";
import { type FlowHarness, recordHistory, startFlowHarness } from "../temporal/test/harness.js";
import type { CodingProgressActivities } from "./coding-progress.js";
import { codingProgressFunction } from "./coding-progress.js";

const followed: string[] = [];

const activities: CodingProgressActivities = {
  followCodingTask: async ({ taskId }) => {
    followed.push(taskId);
    return [
      {
        channelId: "ch-1",
        verdict: { kind: "performed", action: "follow_coding_task", outcome: "following" },
      },
    ];
  },
};

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness([codingProgressFunction], FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  await flow?.close();
});

describe("codingProgressWorkflow", () => {
  it("follows the started task once, through its sessions' channels", async () => {
    const taskId = randomUUID();
    const event = buildCodingTaskStartEvent({ taskId });

    (await flow.dispatcher.emit([event]))._unsafeUnwrap();
    // A redelivered start lands on the same run.
    (await flow.dispatcher.emit([event]))._unsafeUnwrap();
    const workflowId = `coding-progress:task-start-${taskId}`;

    expect(await flow.temporal.client.workflow.getHandle(workflowId).result()).toEqual([
      {
        channelId: "ch-1",
        verdict: { kind: "performed", action: "follow_coding_task", outcome: "following" },
      },
    ]);
    expect(followed).toEqual([taskId]);
    await recordHistory(flow, "coding-progress", workflowId, null);
  });
});
