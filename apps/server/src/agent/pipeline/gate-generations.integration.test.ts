/**
 * Gate waiters' generations over the real activities, the file's database, the
 * owed-event relay and the dev server: a resumed gate has one keyboard and one
 * resolution, whatever its earlier waiters do. Also a resolution whose result
 * is lost, and what a gate's logs and histories hold.
 */

import { randomUUID } from "node:crypto";
import { WorkflowNotFoundError } from "@temporalio/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { type Database, db as fileDb, transactor } from "../../db/index.js";
import { createLogger } from "../../logger.js";
import type { DefinedEvent } from "../../temporal/event-publisher.js";
import { buildPipelineGateTapEvent, pipelineGateKey } from "../../temporal/events.js";
import { FLOW_CAPS, flowWorkflowId } from "../../temporal/flow/dispatcher.js";
import {
  OWED_RELAY_BOUNDS,
  type OwedEventRelay,
  startOwedEventRelay,
} from "../../temporal/owed/relay.js";
import { createPublisher } from "../../temporal/publisher.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import {
  type FlowHarness,
  readableHistory,
  startFlowHarness,
  until,
} from "../../temporal/test/harness.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { mockTransportStore } from "../../test/factories.js";
import { HANDOVER_ID, handoverAfter } from "../../test/handovers.js";
import { captureLogLines } from "../../test/telegram/harness.js";
import type { ChannelActions } from "../../transport/channel-actions.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import {
  createPipelineGatePromptActivities,
  pipelineGatePromptFunction,
} from "../../transport/pipeline-gate-prompt.js";
import { rearmGateWaiters } from "../cutover/rearm-gate-waiters.js";
import {
  createPipelineGateActivities,
  gatePendingEvent,
  type PipelineGateActivities,
  pipelineGateFunctions,
} from "./gate-functions.js";
import { gateToken } from "./gate-keyboard.js";
import { loadGateQuestion } from "./gate-question.js";
import { resumePipelineRun } from "./resume-run.js";
import { DrizzlePipelineRunStore, DrizzlePipelineStore } from "./store/index.js";
import type { PipelineDefinition, Stage } from "./types.js";

const db: Database = fileDb;
const tx = transactor(db);
const runStore = new DrizzlePipelineRunStore();
const owedEvents = new DrizzleOwedEventStore();

/** Content only the activities may touch: no history, event or log line holds it. */
const PLANTED = ["planted-pipeline", "planted-gate", "planted-next", "planted instructions"];

let flow: FlowHarness;
let relay: OwedEventRelay;
let owner: { userId: string; conversationId: string };
const workerLines: string[] = [];
const relayed: DefinedEvent[] = [];
const notifyConversation = vi.fn<DeliveryRouter["notifyConversation"]>(async () => {});
const channelActions = mock<ChannelActions>();

/** Runs whose resolution fails before it commits, and those that commit and lose the result. */
const resolveFails = new Set<string>();
const resolveLosesResult = new Set<string>();
/** Runs whose inspection fails. */
const inspectFails = new Set<string>();

function faulty(real: PipelineGateActivities): PipelineGateActivities {
  return {
    ...real,
    resolvePipelineGate: async (args) => {
      if (resolveFails.has(args.runId)) throw new TypeError("connection terminated");
      const outcome = await real.resolvePipelineGate(args);
      if (resolveLosesResult.has(args.runId)) throw new TypeError("result lost");
      return outcome;
    },
    inspectFailedPipelineGate: async (args) => {
      if (inspectFails.has(args.runId)) throw new TypeError("connection terminated");
      return real.inspectFailedPipelineGate(args);
    },
  };
}

beforeAll(async () => {
  owner = await seedConversation(tx);
  channelActions.perform.mockResolvedValue({
    kind: "performed",
    action: "post_question",
    outcome: "posted",
  });
  const gateActivities = createPipelineGateActivities({
    runInTx: tx,
    runStore,
    deliveryRouter: { notifyConversation, historyChanged: vi.fn() },
    owedEvents,
    relay: { wake: () => relay.wake() },
  });
  const promptActivities = createPipelineGatePromptActivities({
    runInTx: tx,
    transportStore: mockTransportStore({
      getActiveSessionsForConversation: vi
        .fn()
        .mockResolvedValue([{ channelId: "tg", platformAddress: "4242" }]),
    }),
    channelActions,
    loadGateQuestion: (args) => loadGateQuestion({ runInTx: tx, runStore }, args),
  });
  const workerLogger = createLogger({ write: (line: string) => workerLines.push(line) });
  workerLogger.level = "info";
  flow = await startFlowHarness(
    [...pipelineGateFunctions(), pipelineGatePromptFunction],
    FLOW_CAPS,
    { activities: { ...faulty(gateActivities), ...promptActivities }, logger: workerLogger },
  );
  const dispatching = createPublisher({ dispatcher: flow.dispatcher });
  relay = startOwedEventRelay({
    runInTx: tx,
    store: owedEvents,
    publisher: {
      send: async (events) => {
        relayed.push(...(Array.isArray(events) ? events : [events]));
        await dispatching.send(events);
      },
    },
    dispatcher: flow.dispatcher,
    bounds: OWED_RELAY_BOUNDS,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await relay?.stop();
  await flow?.close();
});

type Gate = NonNullable<Stage["gate"]>;

/** A run parked at its gate with waiter 0's event emitted, as a stage's job leaves it. */
async function parkedRun(gate: Gate) {
  const { userId, conversationId } = owner;
  const compiled: PipelineDefinition = {
    name: "planted-pipeline",
    trigger: { kind: "command", phrase: "go now" },
    stages: [
      { id: "planted-gate", kind: "gate", instructions: "planted instructions", gate },
      { id: "planted-next", kind: "agentic", instructions: "Build it." },
    ],
  };
  const run = await tx(async (trx) => {
    const definition = await new DrizzlePipelineStore().insertDefinition(trx, {
      userId,
      name: compiled.name,
      sourceText: "source",
      compiled,
    });
    const opened = await runStore.createRun(trx, {
      definitionId: definition.id,
      conversationId,
      stage: { id: "planted-gate", index: 0 },
      originTurnId: null,
    });
    await runStore.parkAtGate(trx, { runId: opened.id, stageIndex: 0, iteration: 0 });
    return opened;
  });
  const { name, id, data } = gatePendingEvent({
    runId: run.id,
    conversationId,
    stageIndex: 0,
    iteration: 0,
    waiter: 0,
    gate,
  });
  expect((await flow.dispatcher.emit([{ name, id, data }])).isOk()).toBe(true);
  return { runId: run.id, conversationId, gateKey: pipelineGateKey(run.id, 0, 0) };
}

async function statusOf(workflowId: string): Promise<string | null> {
  try {
    return (await flow.temporal.client.workflow.getHandle(workflowId).describe()).status.name;
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return null;
    throw error;
  }
}

async function resultOf(workflowId: string): Promise<unknown> {
  await until(async () => (await statusOf(workflowId)) !== null, 20_000);
  return flow.temporal.client.workflow.getHandle(workflowId).result();
}

const waiterId = (gateKey: string, waiter: number) => `pipeline-gate-waiter:${gateKey}:w${waiter}`;
/** The resolver of `waiter`'s timeout. */
const timeoutResolverId = (gateKey: string, waiter: number) =>
  flowWorkflowId(
    "pipeline-gate-resolver",
    `pipeline-gate-pending-${gateKey}:w${waiter}:pipeline-gate-waiter:emit-timeout-resolution`,
  );

async function resume(runId: string) {
  const next = await resumePipelineRun(
    { runInTx: tx, runStore, owedEvents },
    { runId, resumeId: randomUUID() },
  );
  await relay.wake();
  return next;
}

const readRun = async (runId: string) =>
  expectDefined(await tx((trx) => runStore.getRun(trx, runId)), "run");

const keyboards = (gateKey: string) =>
  channelActions.perform.mock.calls.filter(
    ([, action]) =>
      action.kind === "post_question" &&
      action.question.buttons[0]?.code.endsWith(`:${gateToken(gateKey)}`),
  );

const settlements = (gateKey: string) =>
  relayed
    .filter((e) => e.name === "pipeline/gate.settled" && e.id?.includes(gateKey))
    .map((e) => e.id);

const stagesDue = (runId: string) =>
  relayed.filter((e) => e.name === "pipeline/stage.due" && e.id?.includes(runId)).map((e) => e.id);

/** 1.8 s, long enough to act beside the waiter. */
const SHORT: Gate = { timeout: "0.03m", onTimeout: { kind: "proceed" } };

describe("a resumed gate", () => {
  it("starts again after its timeout's resolution and the inspection ran out", async () => {
    const { runId, gateKey } = await parkedRun(SHORT);
    resolveFails.add(runId);
    inspectFails.add(runId);
    await expect(resultOf(timeoutResolverId(gateKey, 0))).rejects.toThrow();
    expect(await statusOf(waiterId(gateKey, 0))).toBe("COMPLETED");
    expect((await readRun(runId)).status).toBe("waiting_gate");
    resolveFails.delete(runId);

    expect(await resume(runId)).toEqual({ kind: "moved", waiter: 1 });

    expect(await resultOf(timeoutResolverId(gateKey, 1))).toEqual({
      kind: "advanced",
      stageIndex: 1,
      iteration: 0,
    });
    await until(() => settlements(gateKey).length > 0, 10_000);
    expect(settlements(gateKey)).toEqual([`pipeline-gate-settled-${gateKey}:w1`]);
    expect(stagesDue(runId)).toEqual([`pipeline-stage-due-${runId}-1-0`]);
    expect(keyboards(gateKey)).toHaveLength(1);
  }, 60_000);

  it("resolves once, on its last waiter's timeout, after two resumes in a row", async () => {
    const { runId, gateKey } = await parkedRun(SHORT);
    await until(async () => (await statusOf(waiterId(gateKey, 0))) === "RUNNING", 10_000);
    await until(() => keyboards(gateKey).length === 1, 10_000);

    expect(await resume(runId)).toEqual({ kind: "moved", waiter: 1 });
    expect(await resume(runId)).toEqual({ kind: "moved", waiter: 2 });

    expect(await resultOf(waiterId(gateKey, 0))).toEqual({ kind: "left_gate", gateKey });
    expect(await resultOf(waiterId(gateKey, 1))).toEqual({ kind: "left_gate", gateKey });
    expect(await resultOf(timeoutResolverId(gateKey, 2))).toMatchObject({ kind: "advanced" });
    await until(() => settlements(gateKey).length > 0, 10_000);
    expect(settlements(gateKey)).toEqual([`pipeline-gate-settled-${gateKey}:w2`]);
    expect(stagesDue(runId)).toHaveLength(1);
    expect(keyboards(gateKey)).toHaveLength(1);
  }, 60_000);

  it("resolves once, on its last waiter, after two passes of a handover's re-arm", async () => {
    const { runId, gateKey } = await parkedRun(SHORT);
    await until(async () => (await statusOf(waiterId(gateKey, 0))) === "RUNNING", 10_000);
    await until(() => keyboards(gateKey).length === 1, 10_000);

    for (let pass = 0; pass < 2; pass++) {
      await rearmGateWaiters({ runInTx: tx, runStore, owedEvents }, handoverAfter(HANDOVER_ID));
    }
    await relay.wake();

    expect(await resultOf(waiterId(gateKey, 0))).toEqual({ kind: "left_gate", gateKey });
    expect(await resultOf(waiterId(gateKey, 1))).toEqual({ kind: "left_gate", gateKey });
    expect(await resultOf(timeoutResolverId(gateKey, 2))).toMatchObject({ kind: "advanced" });
    await until(() => settlements(gateKey).length > 0, 10_000);
    expect(settlements(gateKey)).toEqual([`pipeline-gate-settled-${gateKey}:w2`]);
    expect(stagesDue(runId)).toHaveLength(1);
    expect(keyboards(gateKey)).toHaveLength(1);
  }, 60_000);

  it("is left to its new waiter by the old one's late timeout, and settled by a tap", async () => {
    const { runId, gateKey } = await parkedRun({
      timeout: "1d",
      onTimeout: { kind: "abort" },
    });
    await until(() => keyboards(gateKey).length === 1, 10_000);
    await resume(runId);
    await until(async () => (await statusOf(waiterId(gateKey, 1))) === "RUNNING", 10_000);
    const lateId = `late-${runId}`;

    // Waiter 0 checked before the resume and emits its timeout after it.
    const late = await flow.dispatcher.emit([
      {
        name: "pipeline/gate.resolved",
        id: lateId,
        data: { runId, gateKey, decision: "timeout_abort", waiter: 0 },
      },
    ]);
    expect(late.isOk()).toBe(true);
    expect(await resultOf(flowWorkflowId("pipeline-gate-resolver", lateId))).toMatchObject({
      kind: "stale",
      status: "waiting_gate",
      appliedByThis: false,
    });
    expect((await readRun(runId)).status).toBe("waiting_gate");

    const tap = buildPipelineGateTapEvent({
      runId,
      gateKey,
      decision: "approved",
    });
    expect(
      (await flow.dispatcher.emit([{ name: tap.name, id: tap.id, data: tap.data }])).isOk(),
    ).toBe(true);
    await until(async () => (await statusOf(waiterId(gateKey, 1))) === "CANCELLED", 20_000);
    expect((await readRun(runId)).status).toBe("running");
    expect(settlements(gateKey)).toEqual([`pipeline-gate-settled-${gateKey}:w1`]);
    expect(keyboards(gateKey)).toHaveLength(1);
  }, 60_000);
});

describe("a resolution whose every result is lost", () => {
  it("still has its next stage emitted, and the inspection names its claim", async () => {
    const { runId, gateKey } = await parkedRun({
      timeout: "1d",
      onTimeout: { kind: "abort" },
    });
    resolveLosesResult.add(runId);
    const tap = buildPipelineGateTapEvent({
      runId,
      gateKey,
      decision: "approved",
    });
    expect(
      (await flow.dispatcher.emit([{ name: tap.name, id: tap.id, data: tap.data }])).isOk(),
    ).toBe(true);

    expect(await resultOf(flowWorkflowId("pipeline-gate-resolver", tap.id))).toEqual({
      kind: "stale",
      status: "running",
      stageIndex: 1,
      iteration: 0,
      gateStageIndex: 0,
      gateIteration: 0,
      nextStageIndex: 1,
      pastGate: true,
      appliedByThis: true,
    });
    // The claim owed both events in its own transaction.
    await until(() => stagesDue(runId).length > 0, 10_000);
    expect(stagesDue(runId)).toEqual([`pipeline-stage-due-${runId}-1-0`]);
    await until(async () => (await statusOf(waiterId(gateKey, 0))) === "CANCELLED", 45_000);
  }, 90_000);
});

describe("what a gate leaves behind", () => {
  it("logs and records ids, indexes and kinds, never the pipeline's content", async () => {
    const lines = captureLogLines();
    const { runId, gateKey } = await parkedRun({
      timeout: "0.02m",
      onTimeout: { kind: "remind", maxReminders: 1, finalAction: "abort" },
    });
    resolveFails.add(runId);
    await rearmGateWaiters({ runInTx: tx, runStore, owedEvents }, handoverAfter(HANDOVER_ID));
    await relay.wake();
    const resolver = timeoutResolverId(gateKey, 1);
    expect(await resultOf(resolver)).toEqual({ kind: "failed" });

    // The user does hear the names: each activity loaded them for itself.
    const heard = notifyConversation.mock.calls.map(([, , text]) => text).join("\n");
    expect(heard).toContain('Reminder 1 of 1: pipeline "planted-pipeline"');
    const prompt = `pipeline-gate-prompt:pipeline-gate-pending-${gateKey}:w0`;
    expect(await statusOf(prompt)).not.toBeNull();
    const lane = flowWorkflowId("lane:pipeline-gate-resolver", runId);
    const histories = await Promise.all(
      [waiterId(gateKey, 0), waiterId(gateKey, 1), resolver, prompt, lane].map(async (id) =>
        readableHistory(await flow.temporal.client.workflow.getHandle(id).fetchHistory()),
      ),
    );
    const events = JSON.stringify(relayed);
    for (const log of [lines, workerLines]) expect(log.join("")).toContain(runId);
    const logged = [...lines, ...workerLines].join("");
    for (const content of [...PLANTED, "⏳"]) {
      for (const text of [...histories, events, logged]) expect(text).not.toContain(content);
    }
  }, 60_000);
});
