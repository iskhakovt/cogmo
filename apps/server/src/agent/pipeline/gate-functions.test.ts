import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { FlowEvent } from "../../temporal/flow/types.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeRunInTx } from "../../test/factories.js";
import {
  createPipelineGateActivities,
  gatePendingEvent,
  pipelineGateFunctions,
} from "./gate-functions.js";
import type { PipelineRunStore } from "./store/index.js";

const PENDING = gatePendingEvent({
  runId: "run-1",
  conversationId: "conv-1",
  pipelineName: "issue-to-pr",
  stageId: "approve",
  iteration: 0,
  gate: { timeout: "2h", onTimeout: { kind: "remind", maxReminders: 2, finalAction: "abort" } },
});

const SETTLED: FlowEvent = {
  name: "pipeline/gate.settled",
  id: "settled-1",
  data: { runId: "run-1", gateKey: "run-1:approve:0" },
};

const RESOLVED: FlowEvent = {
  name: "pipeline/gate.resolved",
  id: "resolved-1",
  data: {
    runId: "run-1",
    gateKey: "run-1:approve:0",
    conversationId: "conv-1",
    decision: "approved",
  },
};

function fn(id: string) {
  return expectDefined(
    pipelineGateFunctions().find((f) => f.id === id),
    id,
  );
}

describe("pipelineGateFunctions", () => {
  it("runs one waiter per gate, cancelled by that gate's settlement", () => {
    // Keyed on the gate, not the run: settling one gate must not cancel the
    // waiter of a later gate. And on settlement, not on the tap: a resolution
    // that fails to apply leaves the timeout armed.
    const waiter = fn("pipeline-gate-waiter");
    expect(waiter).toMatchObject({
      trigger: "pipeline/gate.pending",
      workflowType: "pipelineGateWaiterWorkflow",
      lane: null,
      debounce: null,
    });
    expect(waiter.idempotency?.({ ...PENDING, id: PENDING.id })).toBe("run-1:approve:0");
    expect(waiter.cancelOn?.event).toBe("pipeline/gate.settled");
    expect(waiter.cancelOn?.key(SETTLED)).toBe("run-1:approve:0");
  });

  it("runs resolutions one at a time per run", () => {
    const resolver = fn("pipeline-gate-resolver");
    expect(resolver).toMatchObject({
      trigger: "pipeline/gate.resolved",
      workflowType: "pipelineGateResolverWorkflow",
      cancelOn: null,
      idempotency: null,
    });
    expect(resolver.lane).toMatchObject({ scope: "pipeline-gate-resolver", limit: 1 });
    expect(resolver.lane?.key?.(RESOLVED)).toBe("run-1");
  });
});

describe("gatePendingEvent", () => {
  it("keys the event on the gate and carries the gate's full timeout and action", () => {
    expect(PENDING).toMatchObject({
      name: "pipeline/gate.pending",
      id: "pipeline-gate-pending-run-1:approve:0",
      data: {
        runId: "run-1",
        gateKey: "run-1:approve:0",
        conversationId: "conv-1",
        pipelineName: "issue-to-pr",
        stageId: "approve",
        timeoutMs: 7_200_000,
        onTimeout: { kind: "remind", maxReminders: 2, finalAction: "abort" },
      },
    });
  });
});

describe("createPipelineGateActivities", () => {
  it("notifies the run's conversation through the delivery router", async () => {
    const notifyConversation = vi.fn().mockResolvedValue(undefined);
    const activities = createPipelineGateActivities({
      runInTx: fakeRunInTx,
      runStore: mock<PipelineRunStore>(),
      deliveryRouter: { notifyConversation },
    });

    await activities.notifyPipelineGate({ conversationId: "conv-1", text: "hello" });

    expect(notifyConversation).toHaveBeenCalledExactlyOnceWith("conv-1", "hello");
  });

  it("applies a resolution through resolveGate", async () => {
    const runStore = mock<PipelineRunStore>();
    runStore.getRunWithDefinition.mockResolvedValue(undefined);
    const activities = createPipelineGateActivities({
      runInTx: fakeRunInTx,
      runStore,
      deliveryRouter: { notifyConversation: vi.fn() },
    });

    expect(
      await activities.resolvePipelineGate({
        runId: "run-1",
        gateKey: "run-1:approve:0",
        decision: "approved",
        resolverRunId: "pipeline-gate-resolver:resolved-1",
      }),
    ).toEqual({ kind: "not_found" });
    expect(runStore.getRunWithDefinition).toHaveBeenCalledWith(expect.anything(), "run-1");
  });

  it("checks the gate through isGateParked", async () => {
    const runStore = mock<PipelineRunStore>();
    runStore.getRun.mockResolvedValue(undefined);
    const activities = createPipelineGateActivities({
      runInTx: fakeRunInTx,
      runStore,
      deliveryRouter: { notifyConversation: vi.fn() },
    });

    expect(
      await activities.isPipelineGateParked({ runId: "run-1", gateKey: "run-1:approve:0" }),
    ).toBe(false);
    expect(runStore.getRun).toHaveBeenCalledWith(expect.anything(), "run-1");
  });
});
