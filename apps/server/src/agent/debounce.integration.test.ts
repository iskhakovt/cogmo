/**
 * The debounce router on the dev server, in real time: its orderless window
 * over `inbound/arrived`, and the run's trigger read and `inbound/ready`
 * emit, over a faked store.
 */

import { randomUUID } from "node:crypto";
import { tsToMs } from "@temporalio/common/time";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { createRegistry } from "../temporal/flow/define.js";
import { createDispatcher, type Dispatcher } from "../temporal/flow/dispatcher.js";
import { windowStateQuery } from "../temporal/flow/messages.js";
import type { FlowCaps, FlowEvent } from "../temporal/flow/types.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
  wait,
} from "../temporal/test/harness.js";
import { expectDefined } from "../test/assertions.js";
import { fakeRunInTx } from "../test/factories.js";
import type { NewestTriggerDeps } from "./debounce/newest-trigger.js";
import { createDebounceRouterActivities, debounceRouterFunction } from "./debounce.js";

const IDLE_MS = 400;
const MAX_WAIT_MS = 1_200;

/** Signals a window run takes before it continues as new. */
const SIGNALS_PER_RUN = 20;

const CAPS: FlowCaps = {
  lane: {
    jobsPerRun: 200,
    signalsPerRun: 2_000,
    backlogAlarm: 1_000,
    carryLimitBytes: 1_500_000,
  },
  window: { signalsPerRun: SIGNALS_PER_RUN },
};

/** A run's id as its window names it: the chain's first run id and the fire's count. */
const RUN_ID = /^debounce-router:[0-9a-f-]{36}:\d+$/;

/** Sortable ids, as UUIDv7s are: every later call orders above every earlier one. */
let sequence = 0;
function nextId(): string {
  sequence += 1;
  return `${String(Date.now()).padStart(15, "0")}-${String(sequence).padStart(8, "0")}`;
}

function arrived(conversationId: string, inboundMessageId: string): FlowEvent {
  return {
    name: "inbound/arrived",
    id: `inbound-arrived-${inboundMessageId}`,
    data: { conversationId, inboundMessageId },
  };
}

/** Each conversation's newest committed inbound, as the run's trigger read finds it. */
const newestInbound = new Map<string, string>();

let flow: FlowHarness;

beforeAll(async () => {
  const transportStore = mock<NewestTriggerDeps["transportStore"]>();
  transportStore.getNewestInboundId.mockImplementation(
    async (_tx, conversationId) => newestInbound.get(conversationId) ?? null,
  );
  flow = await startFlowHarness(
    [debounceRouterFunction({ idleTimeoutMs: IDLE_MS, maxWaitMs: MAX_WAIT_MS })],
    CAPS,
    { activities: { ...createDebounceRouterActivities({ runInTx: fakeRunInTx, transportStore }) } },
  );
});

afterAll(async () => {
  await flow?.close();
});

/** Commit an inbound, then announce it. */
async function arrive(conversationId: string, inboundMessageId: string): Promise<void> {
  await arriveThrough(flow.dispatcher, conversationId, inboundMessageId);
}

async function arriveThrough(
  dispatcher: Dispatcher,
  conversationId: string,
  inboundMessageId: string,
): Promise<void> {
  newestInbound.set(conversationId, inboundMessageId);
  const result = await dispatcher.emit([arrived(conversationId, inboundMessageId)]);
  expect(result.isOk()).toBe(true);
}

/** The `inbound/ready` wakes the runs published for one conversation. */
function wakes(conversationId: string) {
  return flow.published.filter(
    (event) => event.name === "inbound/ready" && event.data.conversationId === conversationId,
  );
}

/** The run that emitted a wake, from the wake's id. */
function runOf(wake: { id?: string | undefined }): string {
  const id = wake.id ?? "";
  expect(id).toMatch(/:emit-ready$/);
  const run = id.slice(0, -":emit-ready".length);
  expect(run).toMatch(RUN_ID);
  return run;
}

/** Hold until the conversation's window is handing a run on; a `slow-fire` key holds it a second. */
async function firing(conversationId: string): Promise<void> {
  const window = flow.temporal.client.workflow.getHandle(
    `debounce:debounce-router:${conversationId}`,
  );
  await until(async () => (await window.query(windowStateQuery)).status === "firing", 10_000);
}

async function windowStatuses(conversationId: string): Promise<string[]> {
  const statuses: string[] = [];
  for await (const run of flow.temporal.client.workflow.list({
    query: `WorkflowId = "debounce:debounce-router:${conversationId}"`,
  })) {
    statuses.push(run.status.name);
  }
  return statuses;
}

interface FiredWindow {
  /** The workflow tasks that brought it an arrival. */
  arrivalTasks: number;
  /**
   * From its opening to when its last timer was due, by the workflow's clock.
   * Null for a window already overdue when the one before it had handed on.
   */
  due: number | null;
  /** From its opening to its handing the run on. */
  firedAfter: number;
}

/** Each window a workflow run held and fired, from the run's history. */
async function firedWindows(conversationId: string, runId: string): Promise<FiredWindow[]> {
  const { events } = await flow.temporal.client.workflow
    .getHandle(`debounce:debounce-router:${conversationId}`, runId)
    .fetchHistory();
  const fired: FiredWindow[] = [];
  let startedAt = 0;
  let now = 0;
  let arrived = false;
  let open: { at: number; arrivalTasks: number; dueAt: number | null } | null = null;
  for (const event of events ?? []) {
    if (event.workflowExecutionSignaledEventAttributes) arrived = true;
    if (event.workflowTaskStartedEventAttributes) startedAt = tsToMs(event.eventTime);
    // The workflow's clock is the start of the attempt that completed. The
    // first arrival handled opens the window, also while another hands on.
    if (event.workflowTaskCompletedEventAttributes) {
      now = startedAt;
      if (arrived) {
        open ??= { at: now, arrivalTasks: 0, dueAt: null };
        open.arrivalTasks += 1;
        arrived = false;
      }
    }
    if (event.timerStartedEventAttributes) {
      const length = tsToMs(event.timerStartedEventAttributes.startToFireTimeout);
      expectDefined(open, "open window").dueAt = now + length;
    }
    if (event.activityTaskScheduledEventAttributes) {
      const { at, arrivalTasks, dueAt } = expectDefined(open, "open window");
      fired.push({ arrivalTasks, due: dueAt === null ? null : dueAt - at, firedAfter: now - at });
      open = null;
    }
  }
  return fired;
}

describe("debounce router", () => {
  it("emits one inbound/ready for a burst, a period after its newest inbound, under the run its window names", async () => {
    const conv = randomUUID();
    const [first, second] = [nextId(), nextId()];
    await arrive(conv, first);
    await wait(IDLE_MS / 2);
    await arrive(conv, second);
    const lastAt = Date.now();

    await until(() => wakes(conv).length === 1, 10_000);
    const firedAt = Date.now();
    await wait(IDLE_MS * 2);

    expect(wakes(conv)).toEqual([
      {
        name: "inbound/ready",
        id: expect.stringMatching(/:0:emit-ready$/),
        data: { conversationId: conv, triggerInboundId: second, origin: "window" },
      },
    ]);
    expect(firedAt - lastAt).toBeGreaterThanOrEqual(IDLE_MS - 60);
    await recordHistory(
      flow,
      "debounce-router",
      runOf(expectDefined(wakes(conv)[0], "wake")),
      null,
    );
  });

  it("fires at the ceiling while inbounds keep arriving", async ({ signal }) => {
    // A quiet period as long as the ceiling, so that every arrival after a
    // window's first would put its fire past the ceiling. A stall can leave an
    // arrival after the first wake, which rightly gets a wake of its own, so
    // neither the wakes nor the wall clock are asserted.
    const dispatcher = createDispatcher({
      client: flow.temporal.client.workflow,
      taskQueue: flow.taskQueue,
      registry: createRegistry([
        debounceRouterFunction({ idleTimeoutMs: MAX_WAIT_MS, maxWaitMs: MAX_WAIT_MS }),
      ]),
      // More than the test can send, so that one run's history holds every timer.
      caps: { ...CAPS, window: { signalsPerRun: 2_000 } },
    });
    // A stall can also fire a window before its second arrival or its first timer, which shows
    // nothing about the ceiling: another conversation then has its turn.
    let extended = false;
    while (!extended && !signal.aborted) {
      const conv = randomUUID();
      // Without a ceiling this lasts until the test times out.
      while (wakes(conv).length === 0 && !signal.aborted) {
        await arriveThrough(dispatcher, conv, nextId());
        await wait(IDLE_MS / 2);
      }
      const [, runId] = runOf(expectDefined(wakes(conv)[0], "wake")).split(":");
      const windows = await firedWindows(conv, expectDefined(runId, "window run id"));
      const [extendedWindow] = windows.filter(
        ({ arrivalTasks, due }) => arrivalTasks > 1 && due !== null,
      );
      if (extendedWindow === undefined) continue;
      extended = true;
      // A stalled runner can hand the run on late, so lateness is read from the timer.
      expect(extendedWindow.due).toBe(MAX_WAIT_MS);
      expect(extendedWindow.firedAfter).toBeGreaterThanOrEqual(MAX_WAIT_MS);
    }
    expect(extended).toBe(true);
  });

  it("wakes with the conversation's newest inbound when a late arrival opens the window", async () => {
    const conv = randomUUID();
    const late = nextId();
    const newest = nextId();
    newestInbound.set(conv, newest);
    const result = await flow.dispatcher.emit([arrived(conv, late)]);
    expect(result.isOk()).toBe(true);

    await until(() => wakes(conv).length === 1, 10_000);

    expect(wakes(conv)).toEqual([
      expect.objectContaining({
        data: { conversationId: conv, triggerInboundId: newest, origin: "window" },
      }),
    ]);
  });

  it("wakes again for a lower-id inbound that arrives while the window hands its run on", async () => {
    const conv = `slow-fire-${randomUUID()}`;
    // Allocated first, committed after the newer inbound's wake.
    const late = nextId();
    const newer = nextId();
    await arrive(conv, newer);
    await firing(conv);
    const window = flow.temporal.client.workflow.getHandle(`debounce:debounce-router:${conv}`);
    expect(await window.query(windowStateQuery)).toMatchObject({ status: "firing", fires: 0 });
    const result = await flow.dispatcher.emit([arrived(conv, late)]);
    expect(result.isOk()).toBe(true);

    await until(() => wakes(conv).length === 2, 10_000);
    const [first, second] = wakes(conv).map(runOf);
    expect(first).not.toBe(second);
    await until(async () => (await window.query(windowStateQuery)).fires === 2, 10_000);
    await recordHistory(flow, "window-orderless", `debounce:debounce-router:${conv}`, null);
  });

  it("wakes for a late lower-id inbound relayed in one batch with a redelivered newer one", async () => {
    const conv = randomUUID();
    const late = nextId();
    const newer = nextId();
    await arrive(conv, newer);
    await until(() => wakes(conv).length === 1, 10_000);

    // The relay republishes the newer arrival beside the late one in one pass.
    const result = await flow.dispatcher.emit([arrived(conv, late), arrived(conv, newer)]);
    expect(result.isOk()).toBe(true);

    await until(() => wakes(conv).length === 2, 10_000);
    await wait(IDLE_MS * 2);
    expect(wakes(conv)).toHaveLength(2);
  });

  it("names each fire's run apart across a continue-as-new", async () => {
    const conv = `slow-fire-${randomUUID()}`;
    await arrive(conv, nextId());
    await firing(conv);
    // Enough arrivals while it fires that the reopened window continues as new before its next fire.
    for (let n = 0; n < SIGNALS_PER_RUN + 5; n += 1) {
      await arrive(conv, nextId());
    }

    await until(() => wakes(conv).length === 2, 15_000);
    const [first, second] = wakes(conv).map(runOf);
    expect(first).toMatch(/:0$/);
    expect(second).toBe(`${expectDefined(first, "first run").slice(0, -":0".length)}:1`);
    expect(await windowStatuses(conv)).toContain("CONTINUED_AS_NEW");
    await recordHistory(
      flow,
      "window-orderless-continue-as-new",
      `debounce:debounce-router:${conv}`,
      "CONTINUED_AS_NEW",
    );
  });

  it("costs one extra wake for an arrival delivered again after its window fired", async () => {
    const conv = randomUUID();
    const inbound = nextId();
    await arrive(conv, inbound);
    await until(() => wakes(conv).length === 1, 10_000);

    await arrive(conv, inbound);
    await until(() => wakes(conv).length === 2, 10_000);
    await wait(IDLE_MS * 3);

    expect(wakes(conv)).toHaveLength(2);
  });
});
