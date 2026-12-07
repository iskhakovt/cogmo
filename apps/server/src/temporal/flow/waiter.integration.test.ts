/**
 * A one-shot waiter, the dispatcher's `cancelOn` with `idempotency`, on the
 * dev server (design/orchestration-temporal.md → Event fan-out).
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { begun, type FlowHarness, startFlowHarness, until, wait } from "../test/harness.js";
import { defineFunction } from "./define.js";
import { FLOW_CAPS } from "./dispatcher.js";
import type { FlowEvent } from "./types.js";

const functions = [
  defineFunction({
    id: "waiter",
    trigger: "conversation/boundary/pending",
    workflowType: "testHandlerWorkflow",
    idempotency: (event) => event.data.boundaryId,
    cancelOn: { event: "conversation/boundary/resolved", key: (data) => data.boundaryId },
  }),
];

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness(functions, FLOW_CAPS);
});

afterAll(async () => {
  await flow?.close();
});

async function emit(events: FlowEvent[]): Promise<void> {
  const result = await flow.dispatcher.emit(events);
  expect(result.isOk()).toBe(true);
}

describe("one-shot waiter", () => {
  it("is cancelled by its cancel event, and never runs again for its key", async () => {
    const boundaryId = randomUUID();
    const pending = (n: number): FlowEvent => ({
      name: "conversation/boundary/pending",
      id: `pending:${boundaryId}:${n}`,
      data: { boundaryId, channelId: "c", platformAddress: "p", timeoutMs: 30_000 },
    });
    flow.plans.set(pending(1).id, { sleepMs: 30_000, fail: null });
    await emit([pending(1)]);
    await until(() => begun(flow.journal, `waiter:${boundaryId}`).length === 1, 10_000);
    await emit([
      {
        name: "conversation/boundary/resolved",
        id: `resolved:${boundaryId}`,
        data: {
          boundaryId,
          channelId: "c",
          platformAddress: "p",
          promptMessageId: "m",
          resolvedConversationId: "conv",
          reason: "user_resume",
          drainedInboundCount: 0,
        },
      },
    ]);
    const handle = flow.temporal.client.workflow.getHandle(`waiter:${boundaryId}`);
    await until(async () => (await handle.describe()).status.name === "CANCELLED", 10_000);

    await emit([pending(2)]);
    await wait(800);
    expect(begun(flow.journal, `waiter:${boundaryId}`)).toHaveLength(1);
  });
});
