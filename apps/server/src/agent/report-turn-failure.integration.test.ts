/**
 * `report-turn-failure` on the dev server: the lane's report of a
 * `handle-message` job that failed before its Fail. The job is the test
 * handler under `handle-message`'s id, trigger and lane, so its report is the
 * one a turn workflow's would be; Fail is a fake that records its calls and
 * answers the verdict the test set for the conversation.
 */

import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildTurnWakeEvent } from "../temporal/events.js";
import { FLOW_CAPS } from "../temporal/flow/dispatcher.js";
import {
  begun,
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../temporal/test/harness.js";
import { TURN_ACTIVITY_OPTIONS } from "./handle-message/activity-options.js";
import { createTurnReportActivities } from "./handle-message/report-turn-failure.js";
import type {
  ConversationNotFound,
  FailTurnAndArmArgs,
  FailTurnVerdict,
  NotifyTurnFailureArgs,
} from "./handle-message/turn-activities.js";
import { turnFunctions } from "./turn-functions.js";

let flow: FlowHarness;
/** Fail's verdict by conversation; a conversation with none was deleted. */
const verdicts = new Map<string, FailTurnVerdict>();
const failTurnAndArm = vi.fn(
  async (args: FailTurnAndArmArgs): Promise<Result<FailTurnVerdict, ConversationNotFound>> => {
    const verdict = verdicts.get(args.conversationId);
    return verdict === undefined ? err({ kind: "conversation_not_found" }) : ok(verdict);
  },
);
const notifyTurnFailure = vi.fn(async (_args: NotifyTurnFailureArgs): Promise<void> => {});

beforeAll(async () => {
  const functions = turnFunctions()
    .filter((fn) => fn.id === "handle-message" || fn.id === "report-turn-failure")
    .map((fn) =>
      fn.id === "handle-message" ? { ...fn, workflowType: "testHandlerWorkflow" } : fn,
    );
  flow = await startFlowHarness(functions, FLOW_CAPS, {
    activities: { ...createTurnReportActivities({ failTurnAndArm }), notifyTurnFailure },
  });
});

afterAll(async () => {
  await flow?.close();
});

interface Job {
  conversationId: string;
  jobId: string;
}

/**
 * A `turn/wake` for a fresh conversation whose job fails with `fail` (an
 * `ApplicationFailure` type) at once, or, with `fail` null, sleeps until the
 * test ends it.
 */
async function startTurn(verdict: FailTurnVerdict | null, fail: string | null): Promise<Job> {
  const conversationId = randomUUID();
  if (verdict !== null) verdicts.set(conversationId, verdict);
  const event = buildTurnWakeEvent({
    id: `inbound-ready-${randomUUID()}`,
    data: { conversationId, triggerInboundId: null },
  });
  flow.plans.set(event.id, { sleepMs: fail === null ? 120_000 : 0, fail });
  (await flow.dispatcher.emit([event]))._unsafeUnwrap();
  const jobId = `handle-message:${event.id}`;
  await until(() => begun(flow.journal, jobId).length > 0, 15_000);
  return { conversationId, jobId };
}

/** The report of `job`'s run, and its result once it closes. */
async function report(job: Job): Promise<{ workflowId: string; result: unknown }> {
  const { runId } = await flow.temporal.client.workflow.getHandle(job.jobId).describe();
  const workflowId = `report-turn-failure:failed:${job.jobId}@${runId}`;
  await until(async () => {
    try {
      await flow.temporal.client.workflow.getHandle(workflowId).describe();
      return true;
    } catch {
      return false;
    }
  }, 15_000);
  return { workflowId, result: await flow.temporal.client.workflow.getHandle(workflowId).result() };
}

function failCalls(conversationId: string): FailTurnAndArmArgs[] {
  return failTurnAndArm.mock.calls.flatMap(([args]) =>
    args.conversationId === conversationId ? [args] : [],
  );
}

function notices(conversationId: string): NotifyTurnFailureArgs[] {
  return notifyTurnFailure.mock.calls.flatMap(([args]) =>
    args.conversationId === conversationId ? [args] : [],
  );
}

/** The names of the events published for a conversation. */
function publishedFor(conversationId: string): string[] {
  return flow.published.flatMap((event) =>
    "conversationId" in event.data && event.data.conversationId === conversationId
      ? [event.name]
      : [],
  );
}

describe("reportTurnFailureWorkflow", () => {
  it("fails a turn whose workflow died held with the failure's kind, arms, notifies once and publishes nothing", async () => {
    const turnId = randomUUID();
    const armed: FailTurnVerdict = { kind: "armed", turnId };
    const job = await startTurn(armed, "auth");

    const { workflowId, result } = await report(job);

    expect(result).toEqual(armed);
    expect(failCalls(job.conversationId)).toEqual([
      {
        conversationId: job.conversationId,
        executionKey: job.jobId,
        kind: "auth",
        writeKey: `failed:${job.jobId}`,
      },
    ]);
    expect(publishedFor(job.conversationId)).toEqual([]);
    expect(notices(job.conversationId)).toEqual([{ conversationId: job.conversationId, turnId }]);
    await recordHistory(flow, "report-turn-failure", workflowId, null);
  });

  it("returns Fail's verdict when the notice runs out of attempts", async () => {
    const armed: FailTurnVerdict = { kind: "armed", turnId: randomUUID() };
    notifyTurnFailure.mockRejectedValue(new Error("notice failed"));
    onTestFinished(() => {
      notifyTurnFailure.mockResolvedValue(undefined);
    });
    const job = await startTurn(armed, "auth");

    expect((await report(job)).result).toEqual(armed);
    expect(notices(job.conversationId)).toHaveLength(
      TURN_ACTIVITY_OPTIONS.notifyTurnFailure.retry.maximumAttempts,
    );
  });

  it("fails a turn whose workflow died with a type that is no kind as internal", async () => {
    const turnId = randomUUID();
    const job = await startTurn({ kind: "armed", turnId }, "TypeError");

    await report(job);

    expect(failCalls(job.conversationId).map((call) => call.kind)).toEqual(["internal"]);
    expect(notices(job.conversationId)).toEqual([{ conversationId: job.conversationId, turnId }]);
  });

  it("notifies for no turn when the job died before admission, and emits nothing", async () => {
    const job = await startTurn({ kind: "no_turn" }, "internal");

    expect((await report(job)).result).toEqual({ kind: "no_turn" });

    expect(notices(job.conversationId)).toEqual([
      { conversationId: job.conversationId, turnId: null },
    ]);
    expect(publishedFor(job.conversationId)).toEqual([]);
  });

  it("fails a terminated job's held turn terminated and notifies its turn", async () => {
    const turnId = randomUUID();
    const job = await startTurn({ kind: "failed", turnId, stageRun: null }, null);

    await flow.temporal.client.workflow.getHandle(job.jobId).terminate("test");

    expect((await report(job)).result).toEqual({ kind: "failed", turnId, stageRun: null });
    expect(failCalls(job.conversationId).map((call) => call.kind)).toEqual(["terminated"]);
    expect(notices(job.conversationId)).toEqual([{ conversationId: job.conversationId, turnId }]);
    expect(publishedFor(job.conversationId)).toEqual([]);
  });

  it("fails a cancelled job's turn cancelled and sends no notice: the workflow's cancel exit sent it", async () => {
    const turnId = randomUUID();
    const job = await startTurn({ kind: "failed", turnId, stageRun: null }, null);

    await flow.temporal.client.workflow.getHandle(job.jobId).cancel();

    expect((await report(job)).result).toEqual({ kind: "failed", turnId, stageRun: null });
    expect(failCalls(job.conversationId).map((call) => call.kind)).toEqual(["cancelled"]);
    expect(notices(job.conversationId)).toEqual([]);
  });

  it("sends no notice for a cancelled or terminated job that opened no turn", async () => {
    const cancelled = await startTurn({ kind: "no_turn" }, null);
    const terminated = await startTurn({ kind: "no_turn" }, null);

    await flow.temporal.client.workflow.getHandle(cancelled.jobId).cancel();
    await flow.temporal.client.workflow.getHandle(terminated.jobId).terminate("test");

    for (const job of [cancelled, terminated]) {
      expect((await report(job)).result).toEqual({ kind: "no_turn" });
      expect(notices(job.conversationId)).toEqual([]);
    }
  });

  it("only logs a turn already terminal, and stops at a deleted conversation", async () => {
    const settled = await startTurn(
      { kind: "settled", turnId: randomUUID(), status: "completed" },
      "internal",
    );
    const deleted = await startTurn(null, "internal");

    expect((await report(settled)).result).toMatchObject({ kind: "settled" });
    expect((await report(deleted)).result).toEqual({ kind: "conversation_not_found" });

    for (const job of [settled, deleted]) {
      expect(notices(job.conversationId)).toEqual([]);
      expect(publishedFor(job.conversationId)).toEqual([]);
    }
  });

  it("starts for no other function's report", async () => {
    const id = randomUUID();
    const wake = buildTurnWakeEvent({
      id: `inbound-ready-${id}`,
      data: { conversationId: id, triggerInboundId: null },
    });
    (
      await flow.dispatcher.emit([
        {
          name: "flow/function.failed",
          id: `failed:other:${id}`,
          data: {
            functionId: "route-wake",
            jobId: `route-wake:${id}`,
            event: wake,
            reason: "failed",
            failure: null,
          },
        },
      ])
    )._unsafeUnwrap();

    await expect(
      flow.temporal.client.workflow.getHandle(`report-turn-failure:failed:other:${id}`).describe(),
    ).rejects.toThrow();
    expect(failCalls(id)).toEqual([]);
  });
});
