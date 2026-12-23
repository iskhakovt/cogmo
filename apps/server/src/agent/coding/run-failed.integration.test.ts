/**
 * `coding-task-run-failed` on the dev server, its reconcile against the
 * file's database: the lane's report of a terminated coding run fails the
 * task its execution owns, or the task still at its trigger, once; a report
 * leaves a task the run already handed off alone. The coding run is the test
 * handler under `coding-task-start`'s id and lane, so the report is the one a
 * plan run's would be.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../../db/schemas.js";
import { type Transactor, transactor } from "../../db/transactor.js";
import { buildCodingTaskStartEvent } from "../../temporal/events.js";
import { defineFunction } from "../../temporal/flow/define.js";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { begun, type FlowHarness, startFlowHarness, until } from "../../temporal/test/harness.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import { reconcileCodingRun } from "./reconcile-coding-run.js";
import { DrizzleCodingStore } from "./store/index.js";
import { codingTaskFunctions } from "./task-functions.js";

let flow: FlowHarness;
let sql: ReturnType<typeof postgres>;
let runInTx: Transactor;
const store = new DrizzleCodingStore();
const owedEvents = new DrizzleOwedEventStore();

beforeAll(async () => {
  sql = postgres(fileDatabaseUrl(), { max: 2 });
  runInTx = transactor(drizzle(sql, { schema }));
  const deps = {
    runInTx,
    store,
    owedEvents,
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
  };
  const runFailed = expectDefined(
    codingTaskFunctions().find((fn) => fn.id === "coding-task-run-failed"),
    "coding-task-run-failed",
  );
  flow = await startFlowHarness(
    [
      defineFunction({
        id: "coding-task-start",
        trigger: "coding/task/start",
        workflowType: "testHandlerWorkflow",
        concurrency: { key: (data) => data.taskId, limit: 1 },
      }),
      runFailed,
    ],
    FLOW_CAPS,
    { activities: { reconcileCodingRun: (args) => reconcileCodingRun(deps, args) } },
  );
});

afterAll(async () => {
  await flow?.close();
  await sql?.end();
});

async function queuedTask(): Promise<string> {
  return runInTx(async (tx) => {
    const repo = await store
      .insertRepo(tx, {
        name: `run-failed-${randomBytes(4).toString("hex")}`,
        localPath: "/srv/repo",
        defaultBranch: "main",
        remoteUrl: "git@github.com:user/repo.git",
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand: "true",
        authorRunsCode: true,
        verifyInstallCommand: null,
        taskTokenBudget: 1000,
        taskWallTimeSeconds: 60,
        maxConcurrentTasks: 1,
      })
      .then(expectOk);
    const task = await store.insertTask(tx, {
      repoId: repo.id,
      goal: "g",
      triggerSource: "user",
      backend: "claude",
    });
    return task.id;
  });
}

/** Start the task's run, held asleep, and resolve to its job id and run id once it began. */
async function startHeld(taskId: string): Promise<{ jobId: string; runId: string }> {
  const event = buildCodingTaskStartEvent({ taskId });
  flow.plans.set(event.id, { sleepMs: 120_000, fail: null });
  (await flow.dispatcher.emit([event]))._unsafeUnwrap();
  const jobId = `coding-task-start:${event.id}`;
  await until(() => begun(flow.journal, jobId).length > 0, 15_000);
  const { runId } = await flow.temporal.client.workflow.getHandle(jobId).describe();
  return { jobId, runId };
}

/** Terminate the run and resolve to the report's reconcile verdict. */
async function terminate(run: { jobId: string; runId: string }): Promise<unknown> {
  await flow.temporal.client.workflow.getHandle(run.jobId).terminate("test");
  const reportRun = `coding-task-run-failed:failed:${run.jobId}@${run.runId}`;
  await until(async () => {
    try {
      await flow.temporal.client.workflow.getHandle(reportRun).describe();
      return true;
    } catch {
      return false;
    }
  }, 15_000);
  return flow.temporal.client.workflow.getHandle(reportRun).result();
}

async function owed(taskId: string): Promise<string[]> {
  const due = await runInTx((tx) => owedEvents.listDue(tx, { afterId: null, limit: 1000 }));
  return due.flatMap((d) =>
    d.kind === "parsed" && d.row.eventId === `task-failed-${taskId}` ? [d.row.eventId] : [],
  );
}

describe("codingRunFailedWorkflow", () => {
  it("fails a task its terminated execution owns, run_terminated, announced once", async () => {
    const taskId = await queuedTask();
    const run = await startHeld(taskId);
    await runInTx((tx) =>
      store.transitionTaskStatus(tx, taskId, "queued", "planning", {
        claim: `${run.jobId}@${run.runId}`,
      }),
    );

    expect(await terminate(run)).toEqual({ kind: "failed_owned" });

    const row = await runInTx((tx) => store.getTask(tx, taskId));
    expect(row?.status).toBe("failed");
    expect(row?.failureReason).toBe("run_terminated");
    expect(row?.failureDetail).toBe(`coding-task-start run ${run.jobId} ended: terminated`);
    expect(await owed(taskId)).toEqual([`task-failed-${taskId}`]);
  });

  it("fails a task still queued when its run ended before the claim", async () => {
    const taskId = await queuedTask();
    const run = await startHeld(taskId);

    expect(await terminate(run)).toEqual({ kind: "failed_at_trigger" });

    expect((await runInTx((tx) => store.getTask(tx, taskId)))?.status).toBe("failed");
    expect(await owed(taskId)).toEqual([`task-failed-${taskId}`]);
  });

  it("leaves a task its run already handed off", async () => {
    const taskId = await queuedTask();
    const run = await startHeld(taskId);
    const token = `${run.jobId}@${run.runId}`;
    await runInTx(async (tx) => {
      await store.transitionTaskStatus(tx, taskId, "queued", "planning", { claim: token });
      await store.setOwnedTaskFields(tx, taskId, token, { plan: "1. step" });
      await store.transitionTaskStatus(tx, taskId, "planning", "awaiting_approval", {
        claimant: token,
      });
    });

    expect(await terminate(run)).toEqual({ kind: "unchanged" });

    expect((await runInTx((tx) => store.getTask(tx, taskId)))?.status).toBe("awaiting_approval");
    expect(await owed(taskId)).toEqual([]);
  });

  it("starts for no other function's report", async () => {
    const id = randomUUID();
    (
      await flow.dispatcher.emit([
        {
          name: "flow/function.failed",
          id: `failed:other:${id}`,
          data: {
            functionId: "observer",
            jobId: `observer:${id}`,
            event: buildCodingTaskStartEvent({ taskId: id }),
            reason: "failed",
            failure: null,
          },
        },
      ])
    )._unsafeUnwrap();

    await expect(
      flow.temporal.client.workflow
        .getHandle(`coding-task-run-failed:failed:other:${id}`)
        .describe(),
    ).rejects.toThrow();
  });
});
