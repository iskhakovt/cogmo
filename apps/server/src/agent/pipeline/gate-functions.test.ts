import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { FlowEvent } from "../../temporal/flow/types.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { inActivity } from "../../test/activity-context.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeRunInTx } from "../../test/factories.js";
import {
  createPipelineGateActivities,
  gatePendingEvent,
  pipelineGateFunctions,
} from "./gate-functions.js";
import type { PipelineRunStore } from "./store/index.js";
import { PLAN_GATE, parkedAt, pipelineRunRow, validPipelineDefinition } from "./test-fixtures.js";

const PENDING = gatePendingEvent({
  runId: "run-1",
  conversationId: "conv-1",
  stageIndex: 1,
  iteration: 0,
  waiter: 2,
  gate: { timeout: "2h", onTimeout: { kind: "remind", maxReminders: 2, finalAction: "abort" } },
});

const SETTLED: FlowEvent = {
  name: "pipeline/gate.settled",
  id: "settled-1",
  data: { gateKey: "run-1:1:0", waiter: 2 },
};

const RESOLVED: FlowEvent = {
  name: "pipeline/gate.resolved",
  id: "resolved-1",
  data: {
    runId: "run-1",
    gateKey: "run-1:1:0",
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
  it("runs one waiter per generation, cancelled by the settlement that found it", () => {
    // Keyed on the gate and its waiter: settling one gate must not cancel a
    // later gate's waiter, and a resumed gate's waiter is a run of its own. And
    // on settlement, not on the tap: a resolution
    // that fails to apply leaves the timeout armed.
    const waiter = fn("pipeline-gate-waiter");
    expect(waiter).toMatchObject({
      trigger: "pipeline/gate.pending",
      workflowType: "pipelineGateWaiterWorkflow",
      lane: null,
      debounce: null,
    });
    expect(waiter.idempotency?.({ ...PENDING, id: PENDING.id })).toBe("run-1:1:0:w2");
    expect(waiter.cancelOn?.event).toBe("pipeline/gate.settled");
    expect(waiter.cancelOn?.key(SETTLED)).toBe("run-1:1:0:w2");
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
  it("keys the event on the gate and its waiter and carries the gate's full timeout and action", () => {
    expect({ name: PENDING.name, id: PENDING.id, data: PENDING.data }).toEqual({
      name: "pipeline/gate.pending",
      id: "pipeline-gate-pending-run-1:1:0:w2",
      data: {
        runId: "run-1",
        gateKey: "run-1:1:0",
        conversationId: "conv-1",
        waiter: 2,
        timeoutMs: 7_200_000,
        onTimeout: { kind: "remind", maxReminders: 2, finalAction: "abort" },
      },
    });
  });
});

describe("createPipelineGateActivities", () => {
  function setup() {
    const runStore = mock<PipelineRunStore>();
    runStore.getRun.mockResolvedValue(undefined);
    runStore.getRunWithDefinition.mockResolvedValue(undefined);
    const owedEvents = mock<Pick<OwedEventStore, "record">>();
    owedEvents.record.mockResolvedValue([]);
    const wake = vi.fn().mockResolvedValue(undefined);
    const notifyConversation = vi.fn().mockResolvedValue(undefined);
    const activities = createPipelineGateActivities({
      runInTx: fakeRunInTx,
      runStore,
      deliveryRouter: { notifyConversation, historyChanged: vi.fn() },
      owedEvents,
      relay: { wake },
    });
    return { activities, runStore, wake, notifyConversation };
  }

  const RESOLVE = {
    runId: "run-1",
    gateKey: "run-1:1:0",
    decision: "approved" as const,
    waiter: null,
    resolverRunId: "pipeline-gate-resolver:resolved-1",
  };
  const parkedRun = {
    run: pipelineRunRow(parkedAt(PLAN_GATE, 0)),
    definition: {
      id: "def-1",
      userId: "user-1",
      name: "issue-to-pr",
      version: 1,
      sourceText: "source",
      compiled: validPipelineDefinition(),
      active: true,
      createdAt: new Date("2026-12-08T08:00:00Z"),
    },
  };

  it("notifies the run's conversation through the delivery router", async () => {
    const { activities, runStore, notifyConversation } = setup();
    runStore.getRunWithDefinition.mockResolvedValue(parkedRun);

    await inActivity("1", () =>
      activities.notifyPipelineGate({
        runId: "run-1",
        gateKey: "run-1:1:0",
        notice: { kind: "too_late" },
      }),
    );

    expect(notifyConversation).toHaveBeenCalledExactlyOnceWith(
      { kind: "pipeline_gate", key: "workflow:run:1" },
      "conv-1",
      expect.any(String),
    );
  });

  it("wakes the relay once a resolution has claimed the gate, and not otherwise", async () => {
    const { activities, runStore, wake } = setup();
    expect(await activities.resolvePipelineGate(RESOLVE)).toEqual({ kind: "not_found" });
    expect(wake).not.toHaveBeenCalled();

    runStore.getRunWithDefinition.mockResolvedValue(parkedRun);
    runStore.claimGate.mockResolvedValue({ kind: "transitioned" });
    expect(await activities.resolvePipelineGate(RESOLVE)).toMatchObject({ kind: "advanced" });
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("checks the gate through isGateParked", async () => {
    const { activities, runStore } = setup();

    expect(
      await activities.isPipelineGateParked({ runId: "run-1", gateKey: "run-1:1:0", waiter: 0 }),
    ).toBe(false);
    expect(runStore.getRun).toHaveBeenCalledWith(expect.anything(), "run-1");
  });
});
