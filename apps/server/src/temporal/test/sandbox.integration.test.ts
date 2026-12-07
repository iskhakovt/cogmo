/** The workflow sandbox runs the project's stack: Zod, Remeda and ts-pattern. */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FLOW_CAPS } from "../flow/dispatcher.js";
import { type FlowHarness, startFlowHarness } from "./harness.js";

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness([], FLOW_CAPS);
});

afterAll(async () => {
  await flow?.close();
});

describe("workflow sandbox", () => {
  it("runs Zod, Remeda and ts-pattern in workflow code", async () => {
    const result = await flow.temporal.client.workflow.execute("sandboxStackWorkflow", {
      taskQueue: flow.taskQueue,
      workflowId: `stack:${randomUUID()}`,
      args: [
        [
          { kind: "square", side: 3 },
          { kind: "circle", radius: 1 },
        ],
      ],
    });
    expect(result).toEqual([3, 9]);
  });
});
