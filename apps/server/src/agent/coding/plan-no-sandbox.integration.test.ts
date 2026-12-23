/**
 * The coding runs on a worker registered as boot registers it with no coding
 * sandbox: only `createCodingTaskStoreActivities`, against the file's
 * database. A run fails its task at the first sandbox activity, and its exit
 * still releases and sends the failure notice.
 */

import { randomBytes } from "node:crypto";
import type { WorkflowHandle } from "@temporalio/client";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../../db/schemas.js";
import { type Transactor, transactor } from "../../db/transactor.js";
import {
  buildCodingTaskPlanApprovedEvent,
  buildCodingTaskStartEvent,
} from "../../temporal/events.js";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { type FlowHarness, startFlowHarness, until } from "../../temporal/test/harness.js";
import { expectOk } from "../../test/assertions.js";
import { parkCodingTaskAt } from "../../test/coding-fixtures.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import { NULL_EXECUTE_STREAM, NULL_PLAN_STREAM } from "./progress-stream.js";
import { DrizzleCodingStore } from "./store/index.js";
import { createCodingTaskStoreActivities } from "./task-activities.js";
import { codingTaskFunctions } from "./task-functions.js";

let flow: FlowHarness;
let sql: ReturnType<typeof postgres>;
let runInTx: Transactor;
const store = new DrizzleCodingStore();
/** Each task's stream notices, in order. */
const notices = new Map<string, string[]>();

beforeAll(async () => {
  sql = postgres(fileDatabaseUrl(), { max: 2 });
  runInTx = transactor(drizzle(sql, { schema }));
  const activities = createCodingTaskStoreActivities({
    runInTx,
    store,
    owedEvents: new DrizzleOwedEventStore(),
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
    executeStream: (taskId) => ({
      ...NULL_EXECUTE_STREAM,
      fail: async (reason) => {
        notices.set(taskId, [...(notices.get(taskId) ?? []), reason]);
      },
    }),
    planStream: (taskId) => ({
      ...NULL_PLAN_STREAM,
      fail: async (reason) => {
        notices.set(taskId, [...(notices.get(taskId) ?? []), reason]);
      },
    }),
  });
  flow = await startFlowHarness(codingTaskFunctions(), FLOW_CAPS, { activities });
});

afterAll(async () => {
  await flow?.close();
  await sql?.end();
});

async function queuedTask(): Promise<string> {
  return runInTx(async (tx) => {
    const repo = await store
      .insertRepo(tx, {
        name: `no-sandbox-${randomBytes(4).toString("hex")}`,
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

async function started(workflowId: string): Promise<WorkflowHandle> {
  const handle = flow.temporal.client.workflow.getHandle(workflowId);
  await until(async () => {
    try {
      await handle.describe();
      return true;
    } catch {
      return false;
    }
  }, 15_000);
  return handle;
}

describe("codingPlanWorkflow with no coding sandbox", () => {
  it("fails the task at its first sandbox activity, and the exit still sends the notice", async () => {
    const taskId = await queuedTask();
    const event = buildCodingTaskStartEvent({ taskId });
    (await flow.dispatcher.emit([event]))._unsafeUnwrap();
    const handle = await started(`coding-task-start:${event.id}`);

    expect(await handle.result()).toBe("failed");

    const row = await runInTx((tx) => store.getTask(tx, taskId));
    expect(row?.status).toBe("failed");
    expect(row?.failureReason).toBe("unexpected_error");
    expect(row?.failureDetail).toContain("checkTaskCredentials");
    expect(notices.get(taskId)).toHaveLength(1);
  });
});

describe("codingExecuteWorkflow with no coding sandbox", () => {
  it("fails an approved task at its first sandbox activity, and the exit still sends the notice", async () => {
    const taskId = await queuedTask();
    await parkCodingTaskAt(runInTx, store, taskId, "awaiting_approval");
    await runInTx(async (tx) => {
      await store.setTaskSessionId(tx, taskId, "sess-1");
      await store.setTaskWorktreeAssignment(tx, taskId, {
        type: "host-path",
        branch: `cogmo/${taskId}`,
        worktreePath: `/wt/${taskId}`,
      });
    });
    const approved = await runInTx((tx) => store.approvePlanIfPending(tx, taskId, new Date()));
    expect(approved.kind).toBe("approved");
    const event = buildCodingTaskPlanApprovedEvent({
      taskId,
      approvedAt: new Date().toISOString(),
    });
    (await flow.dispatcher.emit([event]))._unsafeUnwrap();
    const handle = await started(`coding-task-execute:${event.id}`);

    expect(await handle.result()).toBe("failed");

    const row = await runInTx((tx) => store.getTask(tx, taskId));
    expect(row?.status).toBe("failed");
    expect(row?.failureReason).toBe("unexpected_error");
    expect(row?.failureDetail).toContain("tryResumeTaskSandbox");
    expect(notices.get(taskId)).toHaveLength(1);
  });
});
