/**
 * Lanes, the dispatcher's run ids and failure reports, on the dev server in
 * real time (design/orchestration-temporal.md → Lane, Event fan-out, Testing).
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { logger } from "../../logger.js";
import { expectDefined } from "../../test/assertions.js";
import {
  begun,
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
  wait,
} from "../test/harness.js";
import { defineFunction } from "./define.js";
import { laneStateQuery } from "./messages.js";
import type { FlowEvent } from "./types.js";

const functions = [
  defineFunction({
    id: "turn",
    trigger: "inbound/ready",
    workflowType: "testHandlerWorkflow",
    concurrency: { scope: "conversation-turn", key: (data) => data.conversationId, limit: 1 },
  }),
  defineFunction({
    id: "stage",
    trigger: "pipeline/stage.due",
    workflowType: "testHandlerWorkflow",
    concurrency: {
      scope: "conversation-turn",
      key: (data) => data.conversationId ?? data.runId,
      limit: 1,
    },
  }),
  defineFunction({
    id: "wide",
    trigger: "coding/task/start",
    workflowType: "testHandlerWorkflow",
    concurrency: { limit: 50 },
  }),
  defineFunction({
    id: "once",
    trigger: "coding/task/pushed",
    workflowType: "testHandlerWorkflow",
    idempotency: (event) => event.data.taskId,
  }),
  defineFunction({
    id: "pair",
    trigger: "conversation/idle",
    workflowType: "testHandlerWorkflow",
    concurrency: { key: (data) => data.conversationId, limit: 2 },
  }),
  defineFunction({
    id: "on-failure",
    trigger: "flow/function.failed",
    workflowType: "testHandlerWorkflow",
  }),
];

function ready(conversationId: string, turn: string): FlowEvent {
  return {
    name: "inbound/ready",
    id: `ready:${conversationId}:${turn}`,
    data: { conversationId, triggerInboundId: null },
  };
}

function stageDue(conversationId: string): FlowEvent {
  return {
    name: "pipeline/stage.due",
    id: `stage:${conversationId}`,
    data: { runId: "run-1", stageId: "s1", iteration: 0, conversationId },
  };
}

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness(functions, {
    lane: { jobsPerRun: 20, signalsPerRun: 2_000, backlogAlarm: 1_000, carryLimitBytes: 1_500_000 },
    window: { signalsPerRun: 2_000 },
  });
});

afterAll(async () => {
  await flow?.close();
});

async function emit(events: FlowEvent[]): Promise<void> {
  const result = await flow.dispatcher.emit(events);
  expect(result.isOk()).toBe(true);
}

function ended(workflowId: string): boolean {
  return flow.journal.some((entry) => entry.mark === "end" && entry.workflowId === workflowId);
}

/** The runs of `workflowId` the server's visibility store lists. */
async function runsOf(workflowId: string): Promise<string[]> {
  const statuses: string[] = [];
  for await (const run of flow.temporal.client.workflow.list({
    query: `WorkflowId = "${workflowId}"`,
  })) {
    statuses.push(run.status.name);
  }
  return statuses;
}

describe("lane", () => {
  it("serializes two functions sharing a scope, in arrival order", async () => {
    const conv = randomUUID();
    for (const event of [ready(conv, "t1"), stageDue(conv), ready(conv, "t2")]) {
      flow.plans.set(event.id, { sleepMs: 300, fail: null });
      await emit([event]);
    }
    await until(() => ended(`turn:ready:${conv}:t2`), 15_000);

    const marks = flow.journal
      .filter((entry) => entry.workflowId.includes(conv))
      .map((entry) => `${entry.mark} ${entry.workflowId}`);
    expect(marks).toEqual([
      `begin turn:ready:${conv}:t1`,
      `end turn:ready:${conv}:t1`,
      `begin stage:stage:${conv}`,
      `end stage:stage:${conv}`,
      `begin turn:ready:${conv}:t2`,
      `end turn:ready:${conv}:t2`,
    ]);
  });

  it("keeps one copy of a redelivered event queued, and runs it once", async () => {
    const conv = randomUUID();
    flow.plans.set(ready(conv, "t1").id, { sleepMs: 1_500, fail: null });
    await emit([ready(conv, "t1")]);
    await until(() => begun(flow.journal, `turn:ready:${conv}:t1`).length === 1, 10_000);
    await emit([ready(conv, "t2")]);
    await emit([ready(conv, "t2")]);

    const lane = flow.temporal.client.workflow.getHandle(`lane:conversation-turn:${conv}`);
    const state = await lane.query(laneStateQuery);
    expect(state.queued).toEqual([`turn:ready:${conv}:t2`]);

    await until(() => ended(`turn:ready:${conv}:t2`), 10_000);
    await emit([ready(conv, "t2")]);
    await wait(1_000);
    expect(begun(flow.journal, `turn:ready:${conv}:t2`)).toHaveLength(1);
  });

  it("reports each failed job with its reason, and releases its slot", async () => {
    const conv = randomUUID();
    const [failing, cancelled, terminated, last] = ["f1", "f2", "f3", "f4"].map((turn) =>
      ready(conv, turn),
    );
    if (!failing || !cancelled || !terminated || !last) throw new Error("four events");
    flow.plans.set(failing.id, { sleepMs: 0, fail: "boom" });
    flow.plans.set(cancelled.id, { sleepMs: 30_000, fail: null });
    flow.plans.set(terminated.id, { sleepMs: 30_000, fail: null });
    await emit([failing, cancelled, terminated, last]);

    const client = flow.temporal.client.workflow;
    await until(() => begun(flow.journal, `turn:${cancelled.id}`).length === 1, 10_000);
    await client.getHandle(`turn:${cancelled.id}`).cancel();
    await until(() => begun(flow.journal, `turn:${terminated.id}`).length === 1, 10_000);
    await client.getHandle(`turn:${terminated.id}`).terminate("test");
    await until(() => ended(`turn:${last.id}`), 10_000);

    const reportOf = (event: FlowEvent) => `on-failure:failed:turn:${event.id}`;
    await until(
      () =>
        [failing, cancelled, terminated].every(
          (event) => begun(flow.journal, reportOf(event)).length === 1,
        ),
      10_000,
    );
    const report = (event: FlowEvent) => {
      const entry = expectDefined(begun(flow.journal, reportOf(event))[0], "report");
      return { eventId: entry.eventId, data: entry.data };
    };
    // Each report names the child's execution: its id, and the run id in the event's.
    const expected = (event: FlowEvent, reason: string, failure: unknown) => ({
      eventId: expect.stringMatching(new RegExp(`^failed:turn:${event.id}@[0-9a-f-]{36}$`)),
      data: {
        functionId: "turn",
        jobId: `turn:${event.id}`,
        childRunId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        event,
        reason,
        failure,
      },
    });
    expect(report(failing)).toEqual(
      expected(failing, "failed", { type: "boom", details: [{ kind: "boom" }] }),
    );
    expect(report(cancelled)).toEqual(expected(cancelled, "cancelled", null));
    expect(report(terminated)).toEqual(expected(terminated, "terminated", null));

    await recordHistory(flow, "lane-failures", `lane:conversation-turn:${conv}`, null);
  });

  it("keeps a redelivered running job's slot, and its run alive", async () => {
    const conv = randomUUID();
    const first: FlowEvent = {
      name: "conversation/idle",
      id: `idle:${conv}:1`,
      data: { conversationId: conv },
    };
    flow.plans.set(first.id, { sleepMs: 1_500, fail: null });
    await emit([first]);
    await until(() => begun(flow.journal, `pair:${first.id}`).length === 1, 10_000);
    await emit([first]);
    await wait(300);

    const lane = flow.temporal.client.workflow.getHandle(`lane:pair:${conv}`);
    const state = await lane.query(laneStateQuery);
    expect([state.running, state.queued]).toEqual([[`pair:${first.id}`], []]);
    await until(() => ended(`pair:${first.id}`), 10_000);
    expect(begun(flow.journal, `pair:${first.id}`)).toHaveLength(1);
  });

  it("reports a child that timed out and one it couldn't start, and releases their slots", async () => {
    const conv = randomUUID();
    const timedOut = ready(conv, "timeout-child");
    const unstarted = ready(conv, "lane-error");
    const last = ready(conv, "after");
    flow.plans.set(timedOut.id, { sleepMs: 30_000, fail: null });
    await emit([timedOut, unstarted, last]);

    await until(() => ended(`turn:${last.id}`), 15_000);
    const reportOf = (event: FlowEvent) => `on-failure:failed:turn:${event.id}`;
    await until(
      () =>
        [timedOut, unstarted].every((event) => begun(flow.journal, reportOf(event)).length === 1),
      10_000,
    );
    const report = (event: FlowEvent) =>
      expectDefined(begun(flow.journal, reportOf(event))[0], "report").data;
    expect(report(timedOut)).toEqual({
      functionId: "turn",
      jobId: `turn:${timedOut.id}`,
      childRunId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      event: timedOut,
      reason: "timed_out",
      failure: null,
    });
    expect(report(unstarted)).toEqual({
      functionId: "turn",
      jobId: `turn:${unstarted.id}`,
      event: unstarted,
      reason: "lane_error",
      failure: null,
    });
    expect(begun(flow.journal, `turn:${unstarted.id}`)).toEqual([]);
  });

  it("logs a failure it couldn't report, and moves on", async () => {
    const conv = randomUUID();
    const failing = ready(conv, "unreported");
    const last = ready(conv, "after");
    flow.plans.set(failing.id, { sleepMs: 0, fail: "boom" });
    flow.refusedReports.add(`turn:${failing.id}`);
    const errors = vi.spyOn(logger, "error");
    try {
      await emit([failing, last]);

      await until(() => ended(`turn:${last.id}`), 15_000);
      await until(
        () =>
          errors.mock.calls.some(
            ([meta, message]) =>
              message === "lane job failure unreported" &&
              typeof meta === "object" &&
              meta !== null &&
              "jobId" in meta &&
              meta.jobId === `turn:${failing.id}`,
          ),
        10_000,
      );
      expect(begun(flow.journal, `on-failure:failed:turn:${failing.id}`)).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it("continues as new carrying its queue, and keeps a job enqueued during the continue-as-new", async () => {
    const batch = randomUUID();
    const late: FlowEvent = {
      name: "coding/task/start",
      id: `late:${batch}`,
      data: { taskId: "late" },
    };
    flow.holds.set("lane:wide", async (command) => {
      if (command !== "continue_as_new") return;
      await emit([late]);
      await wait(300);
    });
    const events = Array.from({ length: 50 }, (_, n): FlowEvent => {
      const id = `start:${batch}:${n}`;
      flow.plans.set(id, { sleepMs: 300, fail: null });
      return { name: "coding/task/start", id, data: { taskId: String(n) } };
    });
    for (const event of events) await emit([event]);

    await until(() => [...events, late].every((event) => ended(`wide:${event.id}`)), 60_000);
    expect(flow.holds.has("lane:wide")).toBe(false);
    await until(async () => (await runsOf("lane:wide")).includes("CONTINUED_AS_NEW"), 10_000);
    await recordHistory(flow, "lane-continue-as-new", "lane:wide", "CONTINUED_AS_NEW");
  });

  it("refuses a lane's completion while an enqueue is buffered, and runs the job in the same run", async () => {
    const conv = randomUUID();
    const laneId = `lane:conversation-turn:${conv}`;
    flow.holds.set(laneId, async (command) => {
      if (command !== "complete") return;
      await emit([ready(conv, "c2")]);
      await wait(300);
    });
    await emit([ready(conv, "c1")]);

    await until(() => ended(`turn:ready:${conv}:c2`), 15_000);
    expect(flow.holds.has(laneId)).toBe(false);
    await until(async () => (await runsOf(laneId)).includes("COMPLETED"), 10_000);
    expect(await runsOf(laneId)).toEqual(["COMPLETED"]);
    await recordHistory(flow, "lane-buffered-completion", laneId, null);
  });
});

describe("run ids", () => {
  it("runs an idempotent function once per key, across event ids", async () => {
    const taskId = randomUUID();
    const pushed = (n: number): FlowEvent => ({
      name: "coding/task/pushed",
      id: `pushed:${taskId}:${n}`,
      data: { taskId, branchSha: `sha${n}` },
    });
    await emit([pushed(1)]);
    await emit([pushed(2)]);
    await until(() => ended(`once:${taskId}`), 10_000);
    await emit([pushed(3)]);
    await wait(800);
    expect(begun(flow.journal, `once:${taskId}`)).toHaveLength(1);
  });

  it("lands a retried fan-out on the same workflows", async () => {
    const conv = randomUUID();
    const taskId = randomUUID();
    const batch: FlowEvent[] = [
      ready(conv, "r1"),
      { name: "coding/task/pushed", id: `pushed:${taskId}`, data: { taskId, branchSha: "a" } },
    ];
    await emit(batch);
    await emit(batch);
    await until(() => ended(`turn:ready:${conv}:r1`) && ended(`once:${taskId}`), 10_000);
    await emit(batch);
    await wait(800);
    expect(begun(flow.journal, `turn:ready:${conv}:r1`)).toHaveLength(1);
    expect(begun(flow.journal, `once:${taskId}`)).toHaveLength(1);
  });
});
