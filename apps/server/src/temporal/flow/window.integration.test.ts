/**
 * Debounce windows, ordered cancels and one-shot waiters on the dev server,
 * in real time (design/orchestration-temporal.md → Debounce window, Event
 * fan-out).
 */

import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { historyToJSON } from "@temporalio/common/proto-utils";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectDefined } from "../../test/assertions.js";
import { begun, type FlowHarness, startFlowHarness, until, wait } from "../test/harness.js";
import { defineFunction } from "./define.js";
import type { FlowEvent } from "./types.js";

const PERIOD_MS = 300;
const CEILING_MS = 1_500;
const IDLE_MS = 600;

const functions = [
  defineFunction({
    id: "router",
    trigger: "inbound/arrived",
    workflowType: "testHandlerWorkflow",
    debounce: {
      key: (data) => data.conversationId,
      order: (data) => data.inboundMessageId,
      periodMs: PERIOD_MS,
      timeoutMs: CEILING_MS,
    },
  }),
  defineFunction({
    id: "idle",
    trigger: "response/ready",
    workflowType: "testHandlerWorkflow",
    debounce: {
      key: (data) => data.conversationId,
      order: (data) => data.messageId,
      periodMs: IDLE_MS,
      timeoutMs: null,
    },
    cancelOn: {
      event: "inbound/arrived",
      key: (data) => data.conversationId,
      order: (data) => data.inboundMessageId,
    },
  }),
  defineFunction({
    id: "flood",
    trigger: "coding/task/plan-approved",
    workflowType: "testHandlerWorkflow",
    debounce: {
      key: (data) => data.taskId,
      order: (data) => data.approvedAt,
      periodMs: 2_000,
      timeoutMs: null,
    },
  }),
  defineFunction({
    id: "waiter",
    trigger: "conversation/boundary/pending",
    workflowType: "testHandlerWorkflow",
    idempotency: (event) => event.data.boundaryId,
    cancelOn: { event: "conversation/boundary/resolved", key: (data) => data.boundaryId },
  }),
];

/** Sortable ids, as UUIDv7s are: every later call orders above every earlier one. */
let sequence = 0;
function nextId(): string {
  sequence += 1;
  return `${String(Date.now()).padStart(15, "0")}-${String(sequence).padStart(8, "0")}`;
}

function arrived(conversationId: string, inboundMessageId: string): FlowEvent {
  return {
    name: "inbound/arrived",
    id: `arrived:${inboundMessageId}`,
    data: { conversationId, inboundMessageId },
  };
}

function replied(conversationId: string, messageId: string): FlowEvent {
  return { name: "response/ready", id: `ready:${messageId}`, data: { conversationId, messageId } };
}

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness(functions);
});

afterAll(async () => {
  await flow?.close();
});

async function emit(events: FlowEvent[]): Promise<void> {
  const result = await flow.dispatcher.emit(events);
  expect(result.isOk()).toBe(true);
}

/** Begin entries of `functionId`'s runs for one conversation or task. */
function runsFor(functionId: string, key: string) {
  return begun(flow.journal, `${functionId}:`).filter((entry) =>
    JSON.stringify(entry.data).includes(key),
  );
}

describe("debounce window", () => {
  it("collapses a burst into one run with the newest event, a period after the last arrival", async () => {
    const conv = randomUUID();
    const ids = Array.from({ length: 5 }, () => nextId());
    for (const id of ids) {
      await emit([arrived(conv, id)]);
      await wait(50);
    }
    const lastAt = Date.now();
    await until(() => runsFor("router", conv).length === 1, 10_000);
    await wait(PERIOD_MS * 2);

    const runs = runsFor("router", conv);
    expect(runs.map((run) => run.eventId)).toEqual([`arrived:${ids.at(-1)}`]);
    expect(expectDefined(runs[0], "run").at - lastAt).toBeGreaterThanOrEqual(PERIOD_MS - 60);

    if (process.env.RECORD === "1") {
      const history = await flow.temporal.client.workflow
        .getHandle(`debounce:router:${conv}`)
        .fetchHistory();
      writeFileSync(
        new URL("../../../test/fixtures/temporal/window.history.json", import.meta.url),
        `${historyToJSON(history)}\n`,
      );
    }
  });

  it("fires at the ceiling during a steady stream, and gives the last arrival a run", async () => {
    const conv = randomUUID();
    const startedAt = Date.now();
    let last = "";
    while (Date.now() - startedAt < CEILING_MS * 2) {
      last = nextId();
      await emit([arrived(conv, last)]);
      await wait(PERIOD_MS / 2);
    }
    const streamEndedAt = Date.now();
    await until(
      () => runsFor("router", conv).some((run) => run.eventId === `arrived:${last}`),
      10_000,
    );
    const runs = runsFor("router", conv);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    // Without the ceiling, a quiet period never comes while the stream lasts.
    expect(expectDefined(runs[0], "first run").at).toBeLessThan(streamEndedAt);
  });

  it("drops an arrival ordered at or below the newest", async () => {
    const conv = randomUUID();
    const older = nextId();
    const newer = nextId();
    await emit([arrived(conv, newer)]);
    await emit([arrived(conv, older)]);
    await until(() => runsFor("router", conv).length === 1, 10_000);
    await wait(PERIOD_MS * 2);
    expect(runsFor("router", conv).map((run) => run.eventId)).toEqual([`arrived:${newer}`]);
  });

  it("carries the newest arrival across continue-as-new", async () => {
    const taskId = randomUUID();
    const stamps = Array.from({ length: 2_050 }, (_, n) => `${String(n).padStart(6, "0")}`);
    for (let start = 0; start < stamps.length; start += 50) {
      await Promise.all(
        stamps.slice(start, start + 50).map((approvedAt) =>
          emit([
            {
              name: "coding/task/plan-approved",
              id: `approved:${taskId}:${approvedAt}`,
              data: { taskId, approvedAt },
            },
          ]),
        ),
      );
    }
    await until(() => runsFor("flood", taskId).length === 1, 20_000);
    await wait(2_500);
    expect(runsFor("flood", taskId).map((run) => run.eventId)).toEqual([
      `approved:${taskId}:${stamps.at(-1)}`,
    ]);
    const statuses: string[] = [];
    for await (const run of flow.temporal.client.workflow.list({
      query: `WorkflowId = "debounce:flood:${taskId}"`,
    })) {
      statuses.push(run.status.name);
    }
    expect(statuses).toContain("CONTINUED_AS_NEW");
  });
});

describe("timer cancel", () => {
  it("cancels an open window with a newer cancel", async () => {
    const conv = randomUUID();
    await emit([replied(conv, nextId())]);
    await wait(100);
    await emit([arrived(conv, nextId())]);
    await wait(IDLE_MS * 2);
    expect(runsFor("idle", conv)).toEqual([]);
  });

  it("drops a cancel ordered below the window's newest event", async () => {
    const conv = randomUUID();
    const stale = nextId();
    const reply = nextId();
    await emit([replied(conv, reply)]);
    await wait(100);
    await emit([arrived(conv, stale)]);
    await until(() => runsFor("idle", conv).length === 1, 10_000);
    expect(runsFor("idle", conv).map((run) => run.eventId)).toEqual([`ready:${reply}`]);
  });
});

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
