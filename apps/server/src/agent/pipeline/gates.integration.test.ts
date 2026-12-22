/**
 * A gate checkpoint's functions on the dev server: the waiter's reminders and
 * timeout, its cancel by the gate's settlement and its check that the run is
 * still parked, the resolver's follow-ups and its failure path, and the
 * keyboard post. The activities are fakes that record their calls; the resolve
 * returns the outcome a test sets for its run. `gate-generations.integration.test.ts`
 * runs the real ones over the store.
 */

import { randomUUID } from "node:crypto";
import { WorkflowNotFoundError } from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/common";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import {
  buildPipelineGateSettledEvent,
  buildPipelineGateTapEvent,
  pipelineGateKey,
} from "../../inngest/events.js";
import { FLOW_CAPS, flowWorkflowId } from "../../temporal/flow/dispatcher.js";
import { laneStateQuery } from "../../temporal/flow/messages.js";
import {
  type FlowHarness,
  readableHistory,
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
import type { GatePrompt } from "./load-gate-prompt.js";
import type { NotifyGateArgs } from "./notify-gate.js";
import type { ResolveGateArgs, ResolveGateOutcome } from "./resolve-gate.js";
import type { Stage } from "./types.js";

let flow: FlowHarness;
const resolves: ResolveGateArgs[] = [];
const inspections: Array<Parameters<PipelineGateActivities["inspectFailedPipelineGate"]>[0]> = [];
const notices: NotifyGateArgs[] = [];
/** What a run's resolution returns; a run with none fails for good. */
const outcomes = new Map<string, ResolveGateOutcome>();
/** Runs whose notices fail for good, by kind; a reminder by its number. */
const undeliverable = new Set<string>();
/** Runs that have left their gate; every other run reads as parked. */
const leftGate = new Set<string>();
/** Runs whose gate can't be checked. */
const uncheckable = new Set<string>();
const parkedChecks: Array<Parameters<PipelineGateActivities["isPipelineGateParked"]>[0]> = [];

/** What the prompt's activity loads for itself; no history may hold it. */
const PROMPT: GatePrompt = {
  pipelineName: "planted-pipeline",
  stageId: "planted-stage",
  prompt: "planted instructions",
};

const noticeKey = ({ runId, notice }: NotifyGateArgs) =>
  notice.kind === "reminder" ? `${runId}:reminder-${notice.index}` : `${runId}:${notice.kind}`;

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
    return args.timeout === null ? { kind: "parked" } : { kind: "failed" };
  },
  isPipelineGateParked: async (check) => {
    parkedChecks.push(check);
    if (uncheckable.has(check.runId)) {
      throw ApplicationFailure.nonRetryable("connection terminated", "Error");
    }
    return !leftGate.has(check.runId);
  },
  notifyPipelineGate: async (notice) => {
    if (undeliverable.has(noticeKey(notice))) {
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
  loadGatePrompt: vi.fn().mockResolvedValue(PROMPT),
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

function gate(onTimeout: NonNullable<Stage["gate"]>["onTimeout"], timeoutMs: number) {
  const runId = randomUUID();
  const event = gatePendingEvent({
    runId,
    conversationId: "conv-1",
    stageIndex: 1,
    iteration: 0,
    waiter: 0,
    gate: { timeout: "1m", onTimeout },
  });
  const pending = { name: event.name, id: event.id, data: { ...event.data, timeoutMs } };
  return { runId, gateKey: pipelineGateKey(runId, 1, 0), pending };
}

const noticesOf = (runId: string) => notices.filter((n) => n.runId === runId).map((n) => n.notice);

/** Check that `workflowId`'s history names nothing of its pipeline, then record it under `RECORD=1`. */
async function recordContentFree(name: string, workflowId: string): Promise<void> {
  const history = await flow.temporal.client.workflow.getHandle(workflowId).fetchHistory();
  const text = readableHistory(history);
  for (const content of [...Object.values(PROMPT), "Checkpoint timed out", "⏳"]) {
    expect(text).not.toContain(content);
  }
  await recordHistory(flow, name, workflowId, null);
}

const resolverId = (eventId: string) => flowWorkflowId("pipeline-gate-resolver", eventId);

describe("pipeline-gate-waiter", () => {
  it("reminds once per reminder, then emits the timeout's resolution, which the resolver applies", async () => {
    const { runId, gateKey, pending } = gate(
      { kind: "remind", maxReminders: 2, finalAction: "proceed" },
      200,
    );
    outcomes.set(runId, { kind: "advanced", stageIndex: 2, iteration: 0 });
    // A failed reminder is dropped; the waiter still times out.
    undeliverable.add(`${runId}:reminder-1`);
    expect((await flow.dispatcher.emit([pending])).isOk()).toBe(true);
    const waiterId = `pipeline-gate-waiter:${gateKey}:w0`;

    expect(await resultOf(waiterId)).toEqual({
      kind: "timed_out",
      gateKey,
      decision: "timeout_proceed",
    });
    // Checked before each reminder and before the timeout.
    expect(parkedChecks.filter((check) => check.runId === runId)).toEqual(
      Array.from({ length: 3 }, () => ({ runId, gateKey, waiter: 0 })),
    );

    const timeoutId = `${pending.id}:pipeline-gate-waiter:emit-timeout-resolution`;
    expect(await resultOf(resolverId(timeoutId))).toEqual({
      kind: "advanced",
      stageIndex: 2,
      iteration: 0,
    });
    // Claimed under the resolver's own workflow id.
    expect(resolves.filter((r) => r.runId === runId)).toEqual([
      {
        runId,
        gateKey,
        decision: "timeout_proceed",
        waiter: 0,
        resolverRunId: resolverId(timeoutId),
      },
    ]);
    expect(noticesOf(runId)).toEqual([
      { kind: "reminder", index: 2, total: 2 },
      { kind: "timeout_proceeding" },
    ]);
    // The follow-ups reach both engines: the stage runner is still on Inngest.
    expect(flow.inngestSent.filter((e) => e.name === "pipeline/stage.due")).toContainEqual(
      expect.objectContaining({ id: `pipeline-stage-due-${runId}-2-0` }),
    );
    // The post went out once, on the session's channel.
    await resultOf(`pipeline-gate-prompt:${pending.id}`);
    expect(
      channelActions.perform.mock.calls.filter(
        ([, action]) => action.kind === "post_pipeline_gate" && action.gateKey === gateKey,
      ),
    ).toEqual([
      ["tg", expect.objectContaining({ kind: "post_pipeline_gate", platformAddress: "4242" })],
    ]);
    await recordContentFree("pipeline-gate-waiter-timeout", waiterId);
    await recordContentFree("pipeline-gate-resolver", resolverId(timeoutId));
    await recordContentFree("pipeline-gate-prompt", `pipeline-gate-prompt:${pending.id}`);
  });

  it("ends without reminding or emitting once its run has left the gate unsettled", async () => {
    const { runId, gateKey, pending } = gate(
      { kind: "remind", maxReminders: 2, finalAction: "abort" },
      200,
    );
    leftGate.add(runId);
    expect((await flow.dispatcher.emit([pending])).isOk()).toBe(true);
    const waiterId = `pipeline-gate-waiter:${gateKey}:w0`;

    expect(await resultOf(waiterId)).toEqual({ kind: "left_gate", gateKey });
    expect(parkedChecks.filter((check) => check.runId === runId)).toHaveLength(1);
    expect(noticesOf(runId)).toEqual([]);
    const timeoutId = `${pending.id}:pipeline-gate-waiter:emit-timeout-resolution`;
    expect(await statusOf(resolverId(timeoutId))).toBeNull();
    await recordContentFree("pipeline-gate-waiter-left-gate", waiterId);
  });

  it("sends no reminder it can't check, and still lets the timeout through", async () => {
    const { runId, gateKey, pending } = gate(
      { kind: "remind", maxReminders: 1, finalAction: "abort" },
      200,
    );
    uncheckable.add(runId);
    outcomes.set(runId, { kind: "cancelled" });
    expect((await flow.dispatcher.emit([pending])).isOk()).toBe(true);

    expect(await resultOf(`pipeline-gate-waiter:${gateKey}:w0`)).toMatchObject({
      kind: "timed_out",
      decision: "timeout_abort",
    });
    const timeoutId = `${pending.id}:pipeline-gate-waiter:emit-timeout-resolution`;
    expect(await resultOf(resolverId(timeoutId))).toEqual({ kind: "cancelled" });
    expect(noticesOf(runId)).toEqual([{ kind: "cancelled", timedOut: true }]);
  });

  it("is cancelled by its own settlement and by no other waiter's, and emits nothing", async () => {
    const { runId, gateKey, pending } = gate({ kind: "abort" }, 60_000);
    const settle = async (waiter: number) => {
      const { name, id, data } = buildPipelineGateSettledEvent({ gateKey, waiter });
      expect((await flow.dispatcher.emit([{ name, id, data }])).isOk()).toBe(true);
    };
    expect((await flow.dispatcher.emit([pending])).isOk()).toBe(true);
    const waiterId = `pipeline-gate-waiter:${gateKey}:w0`;
    await until(async () => (await statusOf(waiterId)) === "RUNNING", 10_000);

    await settle(1);
    await settle(0);

    await until(async () => (await statusOf(waiterId)) === "CANCELLED", 15_000);
    const history = await flow.temporal.client.workflow.getHandle(waiterId).fetchHistory();
    expect(
      (history.events ?? []).filter((e) => e.workflowExecutionCancelRequestedEventAttributes),
    ).toHaveLength(1);
    expect(resolves.filter((r) => r.runId === runId)).toEqual([]);
  });
});

describe("pipeline-gate-resolver", () => {
  it("inspects a timeout whose resolution failed for good, failing the parked run, and says so", async () => {
    const runId = randomUUID();
    const gateKey = pipelineGateKey(runId, 1, 0);
    const id = `timeout-${runId}`;
    expect(
      (
        await flow.dispatcher.emit([
          {
            name: "pipeline/gate.resolved",
            id,
            data: {
              runId,
              gateKey,
              conversationId: "conv-1",
              decision: "timeout_abort",
              waiter: 0,
            },
          },
        ])
      ).isOk(),
    ).toBe(true);

    expect(await resultOf(resolverId(id))).toEqual({ kind: "failed" });
    expect(inspections.filter((i) => i.runId === runId)).toEqual([
      {
        runId,
        gateKey,
        resolverRunId: resolverId(id),
        timeout: { waiter: 0, failureType: "TypeError" },
      },
    ]);
    expect(noticesOf(runId)).toEqual([{ kind: "timeout_failed" }]);
    await recordContentFree("pipeline-gate-resolver-failed", resolverId(id));
  });

  it("leaves a still-parked run to its timeout when a tap's resolution fails, and tells the user", async () => {
    const runId = randomUUID();
    const gateKey = pipelineGateKey(runId, 1, 0);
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
      expect.objectContaining({ timeout: null }),
    ]);
    expect(noticesOf(runId)).toEqual([{ kind: "tap_failed" }]);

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
    const gateKey = pipelineGateKey(runId, 1, 0);
    outcomes.set(runId, { kind: "completed" });
    undeliverable.add(`${runId}:completed`);
    const tap = buildPipelineGateTapEvent({
      runId,
      gateKey,
      conversationId: "conv-1",
      decision: "approved",
    });
    expect(
      (await flow.dispatcher.emit([{ name: tap.name, id: tap.id, data: tap.data }])).isOk(),
    ).toBe(true);

    expect(await resultOf(resolverId(tap.id))).toEqual({ kind: "completed" });
    expect(await statusOf(resolverId(tap.id))).toBe("COMPLETED");
  });
});
