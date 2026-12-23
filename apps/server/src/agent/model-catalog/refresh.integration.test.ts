/**
 * The model catalog refresh on the flow layer, against the dev server: an
 * operator's request and a Schedule tick each run the refresh on the
 * function's lane, an unavailable source retries, and a rejected one fails the
 * run once, which the lane reports. The refresh itself is a fake;
 * `refresh-model-catalog.test.ts` pins it.
 */

import { randomUUID } from "node:crypto";
import { WorkflowNotFoundError } from "@temporalio/client";
import { defaultPayloadConverter } from "@temporalio/common";
import { err, ok, type Result } from "neverthrow";
import type { Logger } from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { buildModelCatalogRefreshRequested } from "../../temporal/events.js";
import {
  createRegistry,
  defineFunction,
  type RegisteredFunction,
} from "../../temporal/flow/define.js";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import { reconcileSchedules } from "../../temporal/flow/schedules.js";
import {
  begun,
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../../temporal/test/harness.js";
import { expectDefined } from "../../test/assertions.js";
import { createModelCatalogActivities } from "./activities.js";
import { modelCatalogRefresh } from "./refresh-function.js";
import type { ModelCatalogRefreshError, ModelCatalogRefreshed } from "./refresh-model-catalog.js";

const refreshed: ModelCatalogRefreshed = {
  models: 3_180,
  fetchedAt: "2026-09-28T06:17:00.000Z",
  added: ["claude-sonnet-5-5"],
  addedCount: 1,
  openRouter: { kind: "off" },
};

const refresh = vi.fn<() => Promise<Result<ModelCatalogRefreshed, ModelCatalogRefreshError>>>(
  async () => ok(refreshed),
);

/** The declared function with its Schedule paused, so only the test's trigger ticks it. */
const underTest: RegisteredFunction = {
  ...modelCatalogRefresh,
  cron: { schedule: "0 0 1 1 *", paused: true },
};

const functions = [
  underTest,
  defineFunction({
    id: "on-failure",
    trigger: "flow/function.failed",
    workflowType: "testHandlerWorkflow",
  }),
];

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness(functions, FLOW_CAPS, {
    activities: {
      ...createModelCatalogActivities({ refresh, log: mock<Pick<Logger, "info" | "warn">>() }),
    },
  });
});

afterAll(async () => {
  if (flow === undefined) return;
  await reconcile([]);
  await flow.close();
});

function reconcile(registered: RegisteredFunction[]) {
  return reconcileSchedules({
    schedules: flow.temporal.client.schedule,
    taskQueue: flow.taskQueue,
    registry: createRegistry(registered),
  });
}

/** Request a refresh as `cogmo model refresh` does, and return its run's workflow id. */
async function request(): Promise<string> {
  const event = buildModelCatalogRefreshRequested(randomUUID());
  expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
  return `model-catalog-refresh:${event.id}`;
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

describe("model-catalog-refresh", () => {
  it("runs the refresh for an operator's request", async () => {
    const runId = await request();

    await result(runId);
    expect(refresh).toHaveBeenCalledTimes(1);
    // History holds the refresh's counts, without the model keys it added.
    const history = await flow.temporal.client.workflow.getHandle(runId).fetchHistory();
    const results = (history.events ?? [])
      .flatMap((event) => event.activityTaskCompletedEventAttributes?.result?.payloads ?? [])
      .map((payload) => defaultPayloadConverter.fromPayload(payload));
    expect(results).toContainEqual({
      ok: true,
      value: {
        models: refreshed.models,
        fetchedAt: refreshed.fetchedAt,
        addedCount: 1,
        openRouter: { kind: "off" },
      },
    });
    await recordHistory(flow, "model-catalog-refresh", runId, null);
  });

  it("runs the refresh for a Schedule tick, as job <functionId>:#cron:<scheduled time>", async () => {
    expect((await reconcile([underTest])).created).toEqual(["cron:model-catalog-refresh"]);

    await flow.temporal.client.schedule.getHandle("cron:model-catalog-refresh").trigger();

    await until(() => refresh.mock.calls.length === 1, 15_000);
    const ticks: string[] = [];
    await until(async () => {
      for await (const run of flow.temporal.client.workflow.list({
        query: `WorkflowId STARTS_WITH "model-catalog-refresh:#cron:"`,
      }))
        ticks.push(run.workflowId);
      return ticks.length > 0;
    }, 15_000);
    expect(ticks).toHaveLength(1);
    await flow.temporal.client.workflow.getHandle(expectDefined(ticks[0], "tick")).result();
  });

  it("retries an unavailable source", { timeout: 60_000 }, async () => {
    refresh.mockResolvedValueOnce(
      err({ kind: "unavailable", message: "https://registry.test returned 502" }),
    );
    const runId = await request();

    await result(runId);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("fails a rejected source's run without retrying, and the lane reports it", async () => {
    refresh.mockResolvedValueOnce(
      err({ kind: "rejected", message: "the LiteLLM registry is not a JSON object" }),
    );
    const runId = await request();

    await expect(result(runId)).rejects.toThrow();
    expect(refresh).toHaveBeenCalledTimes(1);
    await until(() => begun(flow.journal, `on-failure:failed:${runId}`).length === 1, 15_000);
    const [report] = begun(flow.journal, `on-failure:failed:${runId}`);
    expect(expectDefined(report, "report").data).toMatchObject({
      functionId: "model-catalog-refresh",
      jobId: runId,
      reason: "failed",
      failure: { type: "rejected" },
    });
  });
});
