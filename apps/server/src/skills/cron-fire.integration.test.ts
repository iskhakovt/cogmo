/**
 * `skill-cron-fire` on the flow layer, against the dev server: a fire runs on
 * its skill's lane, one at a time per skill; a rejection a retry may clear is
 * retried, then skipped; a failure the activity throws fails the run after
 * its retries, and the lane reports it; both ends fence the fire's key. The
 * activities are the real ones over a
 * mocked runner and store; `cron-fire.test.ts` pins the dispatch matrix, and
 * the runner's own tests the skill run. A skill id carrying `fast-retry`
 * shortens the retry interval through the test bundle's fault interceptor.
 */

import { randomUUID } from "node:crypto";
import { setTimeout as sleepFor } from "node:timers/promises";
import { WorkflowNotFoundError } from "@temporalio/client";
import { ActivityFailure } from "@temporalio/common";
import { err, ok } from "neverthrow";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { buildSkillCronFireEvent } from "../temporal/events.js";
import { defineFunction } from "../temporal/flow/define.js";
import { FLOW_CAPS, flowWorkflowId } from "../temporal/flow/dispatcher.js";
import {
  begun,
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
  wait,
} from "../temporal/test/harness.js";
import { expectDefined } from "../test/assertions.js";
import { fakeRunInTx, mockAgentStore, mockFilesService } from "../test/factories.js";
import { createSkillCronFireActivities, skillCronFireFunction } from "./cron-fire.js";
import type { SkillRunAs, SkillRunServices } from "./run-as.js";
import type { SkillRunner } from "./runner.js";
import type { SkillRow, SkillStore } from "./store/index.js";

const RUN_AS: SkillRunAs = {
  userId: "019d0000-0000-7000-8000-0000000000a7",
  profileId: "019d0000-0000-7000-8000-0000000000b7",
  service: { memory: mock<SkillRunServices["memory"]>(), files: mockFilesService() },
};

const ROW: SkillRow = {
  id: "skill-1",
  name: "morning-brief",
  tier: "wasm",
  riskTier: "auto",
  effects: [],
  scheduleId: "schedule-1",
  schedule: "0 9 * * *",
  nextRunAt: new Date("2026-06-02T09:00:00Z"),
  runAsUserId: RUN_AS.userId,
  runAsProfileId: RUN_AS.profileId,
  lastFiredAt: null,
  gitSha: "0123456789abcdef0123456789abcdef01234567",
  lockfileHash: null,
  inputs: { type: "object", properties: {} },
  outputs: null,
  disabled: false,
  createdAt: new Date("2026-05-01T00:00:00Z"),
};

const runner = mock<SkillRunner>();
const store = mock<SkillStore>();

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness(
    [
      skillCronFireFunction,
      defineFunction({
        id: "on-failure",
        trigger: "flow/function.failed",
        workflowType: "testHandlerWorkflow",
      }),
    ],
    FLOW_CAPS,
    {
      activities: {
        ...createSkillCronFireActivities({
          runner,
          runInTx: fakeRunInTx,
          store,
          agentStore: mockAgentStore(),
          clock: () => new Date(),
          resolveRunAs: async () => RUN_AS,
          sleep: (ms, signal) => sleepFor(ms, undefined, { signal }),
        }),
      },
    },
  );
});

afterAll(async () => {
  await flow?.close();
});

beforeEach(() => {
  runner.invoke.mockReset();
  store.skipKeyedRun.mockReset();
  store.getSkillById.mockResolvedValue(ROW);
  store.skipKeyedRun.mockResolvedValue({ kind: "inserted" });
});

/** Every message on an error's cause chain. */
/** The activities whose failure `error` carries, outermost first. History holds no error text. */
function failedActivities(error: unknown): string[] {
  const activities: string[] = [];
  for (let cause = error; cause instanceof Error; cause = cause.cause)
    if (cause instanceof ActivityFailure) activities.push(cause.activityType);
  return activities;
}

/** Emit one fire of `skillId` and return its run's workflow id. */
async function fire(skillId: string, scheduledFor: string): Promise<string> {
  const event = buildSkillCronFireEvent({
    skillId,
    gitSha: ROW.gitSha,
    scheduledFor,
  });
  expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
  return flowWorkflowId("skill-cron-fire", event.id);
}

/** The run's result, once the lane has started it. */
async function result(runId: string): Promise<unknown> {
  const handle = flow.temporal.client.workflow.getHandle(runId);
  await until(
    () =>
      handle.describe().then(
        () => true,
        (error: unknown) => {
          if (error instanceof WorkflowNotFoundError) return false;
          throw error;
        },
      ),
    15_000,
  );
  return handle.result();
}

describe("skill-cron-fire", () => {
  it("runs a fire as the skill's run-as identity, under the fire's key", {
    timeout: 30_000,
  }, async () => {
    runner.invoke.mockResolvedValue(ok({ runId: "run-1", status: "success", output: {} }));
    const skillId = `skill-${randomUUID()}`;
    const scheduledFor = "2026-06-01T09:00:00.000Z";

    const runId = await fire(skillId, scheduledFor);

    expect(await result(runId)).toEqual({
      status: "completed",
      runId: "run-1",
      runStatus: "success",
    });
    expect(runner.invoke).toHaveBeenCalledExactlyOnceWith({
      name: ROW.name,
      inputs: {},
      trigger: "cron",
      idempotencyKey: `skill-cron:${skillId}:${scheduledFor}`,
      runAs: RUN_AS,
      claim: expect.any(Function),
      signal: expect.any(AbortSignal),
    });
    // Retries are spaced 15 s, then 30 s.
    const history = await flow.temporal.client.workflow.getHandle(runId).fetchHistory();
    const scheduled = expectDefined(
      history.events?.find((e) => e.activityTaskScheduledEventAttributes)
        ?.activityTaskScheduledEventAttributes,
      "the dispatch activity",
    );
    expect(Number(scheduled.retryPolicy?.initialInterval?.seconds)).toBe(15);
    expect(scheduled.retryPolicy).toMatchObject({ backoffCoefficient: 2, maximumAttempts: 3 });
  });

  it("retries wasm packages a retry may fetch, then skips the fire on the last attempt", {
    timeout: 30_000,
  }, async () => {
    runner.invoke.mockResolvedValue(
      err({
        kind: "wasm_packages_unavailable",
        name: ROW.name,
        error: { kind: "prefetch_failed", message: "cdn down" },
      }),
    );

    const runId = await fire(`skill-fast-retry-${randomUUID()}`, "2026-06-01T09:00:00.000Z");

    expect(await result(runId)).toEqual({
      status: "skipped",
      reason: "wasm_packages_unavailable",
    });
    expect(runner.invoke).toHaveBeenCalledTimes(3);
    expect(store.skipKeyedRun).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        skipReason: "wasm_packages_unavailable",
        message: "wasm packages unavailable: prefetch_failed",
      }),
    );
    await recordHistory(flow, "skill-cron-fire-skipped", runId, null);
  });

  it("keeps the skip when the closing fence fails its attempts", { timeout: 30_000 }, async () => {
    runner.invoke.mockResolvedValue(
      err({
        kind: "wasm_packages_unavailable",
        name: ROW.name,
        error: { kind: "prefetch_failed", message: "cdn down" },
      }),
    );
    store.skipKeyedRun.mockRejectedValue(new Error("database unreachable"));

    const runId = await fire(`skill-fast-retry-${randomUUID()}`, "2026-06-01T09:00:00.000Z");

    expect(await result(runId)).toMatchObject({
      status: "skipped",
      reason: "wasm_packages_unavailable",
    });
    expect(store.skipKeyedRun).toHaveBeenCalledTimes(5);
  });

  it("fails with the dispatch's own failure when the closing fence fails too", {
    timeout: 30_000,
  }, async () => {
    runner.invoke.mockRejectedValue(new Error("docker daemon unreachable"));
    store.skipKeyedRun.mockRejectedValue(new Error("database unreachable"));

    const runId = await fire(`skill-fast-retry-${randomUUID()}`, "2026-06-01T09:00:00.000Z");

    const failure = await result(runId).then(
      () => expect.unreachable("the fire should fail"),
      (error: unknown) => failedActivities(error),
    );
    expect(failure).toEqual(["dispatchSkillCronFire"]);
    expect(store.skipKeyedRun).toHaveBeenCalledTimes(5);
  });

  it("fences the fire's key when the fire is cancelled", { timeout: 30_000 }, async () => {
    runner.invoke.mockImplementation(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const skillId = `skill-${randomUUID()}`;

    const runId = await fire(skillId, "2026-06-01T09:00:00.000Z");
    await until(() => runner.invoke.mock.calls.length === 1, 15_000);
    await flow.temporal.client.workflow.getHandle(runId).cancel();

    await expect(result(runId)).rejects.toThrow();
    expect(store.skipKeyedRun).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        idempotencyKey: `skill-cron:${skillId}:2026-06-01T09:00:00.000Z`,
        skipReason: "cancelled",
      }),
    );
  });

  it("fails the run once a thrown failure outlasts the retries, and the lane reports it", {
    timeout: 30_000,
  }, async () => {
    runner.invoke.mockRejectedValue(new Error("docker daemon unreachable"));
    const skillId = `skill-fast-retry-${randomUUID()}`;

    const runId = await fire(skillId, "2026-06-01T09:00:00.000Z");

    await expect(result(runId)).rejects.toThrow();
    expect(runner.invoke).toHaveBeenCalledTimes(3);
    // The closing activity fences the fire's key against a stalled attempt.
    expect(store.skipKeyedRun).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        idempotencyKey: `skill-cron:${skillId}:2026-06-01T09:00:00.000Z`,
        skipReason: "handler_failed",
      }),
    );
    await until(() => begun(flow.journal, `on-failure:failed:${runId}`).length === 1, 15_000);
    const [report] = begun(flow.journal, `on-failure:failed:${runId}`);
    expect(expectDefined(report, "report").data).toMatchObject({
      functionId: "skill-cron-fire",
      jobId: runId,
      reason: "failed",
    });
    // The failure path issues every command the workflow has: the dispatch and its fence.
    await recordHistory(flow, "skill-cron-fire", runId, null);
  });

  it("runs two fires of one skill one at a time", { timeout: 30_000 }, async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    runner.invoke.mockImplementationOnce(async () => {
      await held;
      return ok({ runId: "run-a", status: "success", output: {} });
    });
    runner.invoke.mockResolvedValueOnce(ok({ runId: "run-b", status: "success", output: {} }));
    const skillId = `skill-${randomUUID()}`;

    const first = await fire(skillId, "2026-06-01T09:00:00.000Z");
    const second = await fire(skillId, "2026-06-01T09:01:00.000Z");

    await until(() => runner.invoke.mock.calls.length === 1, 15_000);
    await wait(1_000);
    expect(runner.invoke).toHaveBeenCalledOnce();
    release();
    expect(await result(first)).toMatchObject({ runId: "run-a" });
    expect(await result(second)).toMatchObject({ runId: "run-b" });
    expect(runner.invoke.mock.calls.map(([opts]) => opts.idempotencyKey)).toEqual([
      `skill-cron:${skillId}:2026-06-01T09:00:00.000Z`,
      `skill-cron:${skillId}:2026-06-01T09:01:00.000Z`,
    ]);
  });
});
