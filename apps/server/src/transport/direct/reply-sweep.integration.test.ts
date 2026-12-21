/**
 * `direct-reply-sweep` on the dev server: its workflow runs the sweep activity
 * and returns its counts. The activity is a fake; the sweep itself is
 * `sweep-direct-replies.test.ts`'s.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import { type FlowHarness, recordHistory, startFlowHarness } from "../../temporal/test/harness.js";
import { type DirectReplySweepActivities, directReplySweepFunction } from "./reply-sweep.js";

let flow: FlowHarness;
let sweeps = 0;

const activities: DirectReplySweepActivities = {
  sweepDirectReplies: async () => {
    sweeps += 1;
    return { deleted: 3, voiceObjects: 1, failed: 0 };
  },
};

beforeAll(async () => {
  flow = await startFlowHarness([directReplySweepFunction], FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  await flow?.close();
});

describe("direct-reply-sweep", () => {
  it("runs one sweep and returns its counts", async () => {
    const workflowId = `direct-reply-sweep-test:${randomUUID()}`;

    const handle = await flow.temporal.client.workflow.start("directReplySweepWorkflow", {
      workflowId,
      taskQueue: flow.taskQueue,
      args: [{ functionId: "direct-reply-sweep", schedule: "41 4 * * *" }],
    });

    expect(await handle.result()).toEqual({ deleted: 3, voiceObjects: 1, failed: 0 });
    expect(sweeps).toBe(1);
    await recordHistory(flow, "direct-reply-sweep", workflowId, null);
  });
});
