/**
 * A gate checkpoint's functions on the dev server: the waiter's reminders and
 * timeout, its cancel by the gate's settlement and its check that the run is
 * still parked, the resolver's follow-ups and its failure path, and the
 * keyboard post. The activities are fakes that record their calls; the resolve
 * returns the outcome a test sets for its run.
 */

import { randomUUID } from "node:crypto";
import { WorkflowNotFoundError } from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/common";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { buildPipelineGateTapEvent, pipelineGateKey } from "../../inngest/events.js";
import { FLOW_CAPS, flowWorkflowId } from "../../temporal/flow/dispatcher.js";
import { laneStateQuery } from "../../temporal/flow/messages.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../../temporal/test/harness.js";
import { fakeRunInTx, mockTransportStore } from "../../test/factories.js";
import type { ChannelActions } from "../../transport/channel-actions.js";
import {
  createPipelineGatePromptActivities,
  pipelineGatePromptFunction,
} from "../../transport/pipeline-gate-prompt.js";
import {
  gatePendingEvent,
  type PipelineGateActivities,
  pipelineGateFunctions,
} from "./gate-functions.js";
import type { ResolveGateArgs, ResolveGateOutcome } from "./resolve-gate.js";
import type { Stage } from "./types.js";

let flow: FlowHarness;
const resolves: ResolveGateArgs[] = [];
const inspections: Array<Parameters<PipelineGateActivities["inspectFailedPipelineGate"]>[0]> = [];
const notices: Array<{ conversationId: string; text: string }> = [];
/** What a run's resolution returns; a run with none fails for good. */
const outcomes = new Map<string, ResolveGateOutcome>();
/** Notices that fail for good. */
const undeliverable = new Set<string>();
/** Runs that have left their gate; every other run reads as parked. */
const leftGate = new Set<string>();
const parkedChecks: string[] = [];

const base = { conversationId: "conv-1", pipelineName: "issue-to-pr" };

const activities: PipelineGateActivities = {
  resolvePipelineGate: async (args) => {
    resolves.push(args);
    const outcome = outcomes.get(args.runId);
    if (outcome === undefined) {
      throw ApplicationFailure.nonRetryable("connection terminated", "TypeError");
    }
    return outcome;
  },
  inspectFailedPipelineGate: async (args) => {
    inspections.push(args);
    return args.failParkedRunWith === null
      ? { kind: "parked" }
      : { kind: "failed", conversationId: "conv-1" };
  },
  isPipelineGateParked: async ({ runId }) => {
    parkedChecks.push(runId);
    return !leftGate.has(runId);
  },
  notifyPipelineGate: async (notice) => {
    if (undeliverable.has(notice.text)) {
      throw ApplicationFailure.nonRetryable("bot was blocked", "Error");
    }
    notices.push(notice);
  },
};

const channelActions = mock<ChannelActions>();
channelActions.perform.mockResolvedValue({
  kind: "performed",
  action: "post_pipeline_gate",
  outcome: "posted",
});

const promptActivities = createPipelineGatePromptActivities({
  runInTx: fakeRunInTx,
  transportStore: mockTransportStore({
    getActiveSessionsForConversation: vi
      .fn()
      .mockResolvedValue([{ channelId: "tg", platformAddress: "4242" }]),
  }),
  channelActions,
  gateInstructions: vi.fn().mockResolvedValue("Approve the plan?"),
});

beforeAll(async () => {
  flow = await startFlowHarness(
    [...pipelineGateFunctions(), pipelineGatePromptFunction],
    FLOW_CAPS,
    { activities: { ...activities, ...promptActivities } },
  );
});

afterAll(async () => {
  await flow?.close();
});

/** The workflow's status, or null while it hasn't started. */
async function statusOf(workflowId: string): Promise<string | null> {
  try {
    return (await flow.temporal.client.workflow.getHandle(workflowId).describe()).status.name;
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return null;
    throw error;
  }
}

/** The result of `workflowId`'s run, once it has started. */
async function resultOf(workflowId: string): Promise<unknown> {
  await until(async () => (await statusOf(workflowId)) !== null, 15_000);
  return flow.temporal.client.workflow.getHandle(workflowId).result();
}

function gate(
  onTimeout: NonNullable<Stage["gate"]>["onTimeout"],
  timeoutMs: number,
  conversationId = "conv-1",
) {
  const runId = randomUUID();
  const event = gatePendingEvent({
    runId,
    conversationId,
    pipelineName: "issue-to-pr",
    stageId: "approve",
    iteration: 0,
    gate: { timeout: "1m", onTimeout },
  });
  const pending = { name: event.name, id: event.id, data: { ...event.data, timeoutMs } };
  return { runId, gateKey: pipelineGateKey(runId, "approve", 0), pending };
}

const resolverId = (eventId: string) => flowWorkflowId("pipeline-gate-resolver", eventId);

describe("pipeline-gate-waiter", () => {
  it("reminds once per reminder, then emits the timeout's resolution, which the resolver applies", async () => {
    const { runId, gateKey, pending } = gate(
      { kind: "remind", maxReminders: 2, finalAction: "proceed" },
      200,
    );
    outcomes.set(runId, { kind: "advanced", ...base, nextStage: "build", iteration: 0 });
    // A failed reminder is dropped; the waiter still times out.
    undeliverable.add(
      '⏳ Reminder 1 of 2: pipeline "issue-to-pr" is waiting for your decision at stage "approve".',
    );
    expect((await flow.dispatcher.emit([pending])).isOk()).toBe(true);
    const waiterId = `pipeline-gate-waiter:${gateKey}`;

    expect(await resultOf(waiterId)).toEqual({
      kind: "timed_out",
      gateKey,
      decision: "timeout_proceed",
    });
    // Checked before each reminder and before the timeout.
    expect(parkedChecks.filter((id) => id === runId)).toHaveLength(3);

    expect(notices).toContainEqual({
      conversationId: "conv-1",
      text: '⏳ Reminder 2 of 2: pipeline "issue-to-pr" is waiting for your decision at stage "approve".',
    });
    const timeoutId = `${pending.id}:pipeline-gate-waiter:emit-timeout-resolution`;
    expect(await resultOf(resolverId(timeoutId))).toEqual({
      kind: "advanced",
      ...base,
      nextStage: "build",
      iteration: 0,
    });
    // Claimed under the resolver's own workflow id.
    expect(resolves.filter((r) => r.runId === runId)).toEqual([
      { runId, gateKey, decision: "timeout_proceed", resolverRunId: resolverId(timeoutId) },
    ]);
    expect(notices).toContainEqual({
      conversationId: "conv-1",
      text: '⏱ Checkpoint timed out — pipeline "issue-to-pr" is proceeding to "build".',
    });
    // The follow-ups reach both engines: the stage runner is still on Inngest.
    expect(flow.inngestSent.filter((e) => e.name === "pipeline/stage.due")).toContainEqual(
      expect.objectContaining({ id: `pipeline-stage-due-${runId}-build-0` }),
    );
    // The post went out once, on the session's channel.
    expect(
      channelActions.perform.mock.calls.filter(
        ([, action]) => action.kind === "post_pipeline_gate" && action.gateKey === gateKey,
      ),
    ).toEqual([
      ["tg", expect.objectContaining({ kind: "post_pipeline_gate", platformAddress: "4242" })],
    ]);
    await recordHistory(flow, "pipeline-gate-waiter-timeout", waiterId, null);
    await recordHistory(flow, "pipeline-gate-resolver", resolverId(timeoutId), null);
    await recordHistory(flow, "pipeline-gate-prompt", `pipeline-gate-prompt:${pending.id}`, null);
  });

  it("ends without reminding or emitting once its run has left the gate unsettled", async () => {
    const { runId, gateKey, pending } = gate(
      { kind: "remind", maxReminders: 2, finalAction: "abort" },
      200,
      "conv-left",
    );
    leftGate.add(runId);
    expect((await flow.dispatcher.emit([pending])).isOk()).toBe(true);
    const waiterId = `pipeline-gate-waiter:${gateKey}`;

    expect(await resultOf(waiterId)).toEqual({ kind: "left_gate", gateKey });
    expect(parkedChecks.filter((id) => id === runId)).toHaveLength(1);
    expect(notices.filter((n) => n.conversationId === "conv-left")).toEqual([]);
    const timeoutId = `${pending.id}:pipeline-gate-waiter:emit-timeout-resolution`;
    expect(await statusOf(resolverId(timeoutId))).toBeNull();
    await recordHistory(flow, "pipeline-gate-waiter-left-gate", waiterId, null);
  });

  it("is cancelled once a tap's resolution settles the gate, and emits nothing", async () => {
    const { runId, gateKey, pending } = gate({ kind: "abort" }, 60_000);
    outcomes.set(runId, { kind: "cancelled", ...base });
    expect((await flow.dispatcher.emit([pending])).isOk()).toBe(true);
    const waiterId = `pipeline-gate-waiter:${gateKey}`;
    await until(async () => (await statusOf(waiterId)) === "RUNNING", 10_000);

    const tap = buildPipelineGateTapEvent({
      runId,
      gateKey,
      conversationId: "conv-1",
      decision: "cancelled",
    });
    expect(
      (await flow.dispatcher.emit([{ name: tap.name, id: tap.id, data: tap.data }])).isOk(),
    ).toBe(true);

    await until(async () => (await statusOf(waiterId)) === "CANCELLED", 15_000);
    expect(resolves.filter((r) => r.runId === runId).map((r) => r.decision)).toEqual(["cancelled"]);
    // The resolver sends its notice after the cancel that ends the waiter.
    const cancelNotice = '❌ Pipeline "issue-to-pr" cancelled.';
    await until(() => notices.some((n) => n.text === cancelNotice), 15_000);
    expect(notices).toContainEqual({ conversationId: "conv-1", text: cancelNotice });
  });
});

describe("pipeline-gate-resolver", () => {
  it("inspects a timeout whose resolution failed for good, failing the parked run, and says so", async () => {
    const runId = randomUUID();
    const gateKey = pipelineGateKey(runId, "approve", 0);
    const id = `timeout-${runId}`;
    expect(
      (
        await flow.dispatcher.emit([
          {
            name: "pipeline/gate.resolved",
            id,
            data: { runId, gateKey, conversationId: "conv-1", decision: "timeout_abort" },
          },
        ])
      ).isOk(),
    ).toBe(true);

    expect(await resultOf(resolverId(id))).toEqual({
      kind: "failed",
      conversationId: "conv-1",
    });
    expect(inspections.filter((i) => i.runId === runId)).toEqual([
      {
        runId,
        gateKey,
        resolverRunId: resolverId(id),
        failParkedRunWith: { reason: "gate_resolution_error", detail: "TypeError" },
      },
    ]);
    expect(notices).toContainEqual({
      conversationId: "conv-1",
      text: "❌ A pipeline checkpoint's timeout couldn't be applied, so the run has stopped.",
    });
    await recordHistory(flow, "pipeline-gate-resolver-failed", resolverId(id), null);
  });

  it("leaves a still-parked run to its timeout when a tap's resolution fails, and tells the user", async () => {
    const runId = randomUUID();
    const gateKey = pipelineGateKey(runId, "approve", 0);
    const tap = buildPipelineGateTapEvent({
      runId,
      gateKey,
      conversationId: "conv-1",
      decision: "approved",
    });
    expect(
      (await flow.dispatcher.emit([{ name: tap.name, id: tap.id, data: tap.data }])).isOk(),
    ).toBe(true);

    expect(await resultOf(resolverId(tap.id))).toEqual({
      kind: "parked",
    });
    expect(inspections.filter((i) => i.runId === runId)).toEqual([
      expect.objectContaining({ failParkedRunWith: null }),
    ]);
    expect(notices.map((n) => n.text)).toContain(
      "⚠️ Your decision at this checkpoint couldn't be applied. The checkpoint is still open and will resolve on its timeout.",
    );

    // The same button again is the same event id, so the same resolver run id,
    // which the server refuses while it retains the first: nothing is retried.
    const lane = flow.temporal.client.workflow.getHandle(
      flowWorkflowId("lane:pipeline-gate-resolver", runId),
    );
    await until(async () => (await lane.describe()).status.name === "COMPLETED", 15_000);
    expect(
      (await flow.dispatcher.emit([{ name: tap.name, id: tap.id, data: tap.data }])).isOk(),
    ).toBe(true);
    await until(async () => (await lane.query(laneStateQuery)).duplicates === 1, 15_000);
    expect(resolves.filter((r) => r.runId === runId)).toHaveLength(1);
  });

  it("completes a committed resolution though its notice can't be delivered", async () => {
    const runId = randomUUID();
    const gateKey = pipelineGateKey(runId, "approve", 0);
    outcomes.set(runId, {
      kind: "completed",
      conversationId: "conv-1",
      pipelineName: "undeliverable",
    });
    undeliverable.add('✅ Pipeline "undeliverable" completed.');
    const tap = buildPipelineGateTapEvent({
      runId,
      gateKey,
      conversationId: "conv-1",
      decision: "approved",
    });
    expect(
      (await flow.dispatcher.emit([{ name: tap.name, id: tap.id, data: tap.data }])).isOk(),
    ).toBe(true);

    expect(await resultOf(resolverId(tap.id))).toEqual({
      kind: "completed",
      conversationId: "conv-1",
      pipelineName: "undeliverable",
    });
    expect(await statusOf(resolverId(tap.id))).toBe("COMPLETED");
  });
});
