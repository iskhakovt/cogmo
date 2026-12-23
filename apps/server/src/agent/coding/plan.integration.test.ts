/**
 * `coding-task-start` and `coding-task-run-failed` on the dev server: the
 * plan run's command order, each exit's cleanup, the catch's causes, its own
 * cancellation, and the lane's report of a run that failed at the top
 * reaching the reconcile with the run's token and phase. The activities are
 * fakes scripted per task; their use cases are the unit tier's.
 */

import { randomUUID } from "node:crypto";
import { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ActivityOutcome } from "../../temporal/activity.js";
import { buildCodingTaskStartEvent } from "../../temporal/events.js";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../../temporal/test/harness.js";
import { expectDefined } from "../../test/assertions.js";
import { codingRunStateQuery } from "./plan.workflow.js";
import type { ReconcileCodingRunArgs } from "./reconcile-coding-run.js";
import { RECORDED_AT_SOURCE, type RunExit } from "./run-exit.js";
import type { CodingTaskActivities } from "./task-activities.js";
import { codingTaskFunctions } from "./task-functions.js";

/**
 * What a scripted activity does: its default, an exit, a recorded throw, a
 * plain throw, wait for its cancel, fail with a recorded exit once cancelled,
 * take `ms` before its default, fail as a worker shutdown stops it, or (the
 * release) report `unconfirmed`.
 */
type Step =
  | { kind: "exit"; exit: RunExit }
  | { kind: "recorded"; exit: RunExit }
  | { kind: "throw" }
  | { kind: "until_cancelled" }
  | { kind: "fail_on_cancel"; exit: RunExit }
  | { kind: "sleep"; ms: number }
  | { kind: "worker_shutdown" }
  | { kind: "unconfirmed" };

type ActivityName = keyof CodingTaskActivities;

/** Each task's script, by activity. */
const scripts = new Map<string, Partial<Record<ActivityName, Step>>>();
/** Each task's activity calls, in order, with their arguments. */
const calls = new Map<string, Array<{ name: ActivityName; args: unknown }>>();
const reconciles: ReconcileCodingRunArgs[] = [];

const STATE = {
  taskId: "t",
  containerRowId: "row-1",
  dockerId: "d-1",
} as const;

async function scripted<T>(
  name: ActivityName,
  args: { taskId: string },
  value: T,
): Promise<ActivityOutcome<T, RunExit>> {
  const log = calls.get(args.taskId) ?? [];
  log.push({ name, args });
  calls.set(args.taskId, log);
  const step = scripts.get(args.taskId)?.[name];
  if (step === undefined) return { ok: true, value };
  if (step.kind === "exit") return { ok: false, error: step.exit };
  if (step.kind === "recorded") throw recordedAtSource(step.exit);
  if (step.kind === "throw") throw new Error(`${name} broke`);
  if (step.kind === "unconfirmed") return { ok: true, value };
  if (step.kind === "worker_shutdown") {
    throw ApplicationFailure.create({ type: "WorkerShutdown", message: "WorkerShutdown" });
  }
  if (step.kind === "sleep") {
    await new Promise((resolve) => setTimeout(resolve, step.ms));
    return { ok: true, value };
  }
  const context = Context.current();
  const beat = setInterval(() => context.heartbeat(), 200);
  try {
    await context.cancelled;
  } catch (cancelled) {
    if (step.kind === "until_cancelled") throw cancelled;
    throw recordedAtSource(step.exit);
  } finally {
    clearInterval(beat);
  }
  throw new Error("unreachable: a cancelled activity rejects");
}

function recordedAtSource(exit: RunExit): ApplicationFailure {
  return ApplicationFailure.create({
    type: RECORDED_AT_SOURCE,
    message: RECORDED_AT_SOURCE,
    nonRetryable: true,
    details: [{ kind: RECORDED_AT_SOURCE, exit }],
  });
}

/** The value of a scripted call whose outcome isn't a `Result`. */
async function plain<T>(name: ActivityName, args: { taskId: string }, value: T): Promise<T> {
  const outcome = await scripted(name, args, value);
  if (!outcome.ok) throw new Error(`${name} is not scripted with an exit`);
  return outcome.value;
}

/** The verify run's own activities, which this file's runs never call. */
type VerifyActivityName =
  | "readVerifyHandOff"
  | "readVerifyTimeout"
  | "stageTree"
  | "runVerify"
  | "publishTree"
  | "commitAndPush"
  | "releaseVerifySandbox"
  | "runPresubmit"
  | "handBackForFix"
  | "failPresubmit"
  | "markPushed"
  | "openPullRequest"
  | "recordPrOpened"
  | "reconcileTaskPr";

const activities: Omit<CodingTaskActivities, VerifyActivityName> = {
  claimCodingTask: async (args) => {
    const outcome = await scripted("claimCodingTask", args, null);
    return outcome.ok ? { kind: "owned" } : { kind: "lost", status: "planning" };
  },
  checkTaskCredentials: (args) => scripted("checkTaskCredentials", args, "present" as const),
  allocateTaskWorktree: (args) => scripted("allocateTaskWorktree", args, "allocated" as const),
  ensureTaskImage: (args) => plain("ensureTaskImage", args, undefined),
  createTaskSandbox: (args) => scripted("createTaskSandbox", args, STATE),
  runPlanSession: (args) => scripted("runPlanSession", args, "completed" as const),
  parkPlan: (args) => scripted("parkPlan", args, "parked" as const),
  checkExecutable: (args) => plain("checkExecutable", args, { session: "resume" as const }),
  tryResumeTaskSandbox: (args) => plain("tryResumeTaskSandbox", args, null),
  runExecuteSession: (args) => scripted("runExecuteSession", args, { tokens: null }),
  handOffToVerify: (args) => scripted("handOffToVerify", args, "handed_off" as const),
  readHandOff: (args) => plain("readHandOff", args, "moved" as const),
  notifyPlanFinalized: (args) => plain("notifyPlanFinalized", args, undefined),
  recordRunFailure: async (args) => {
    const outcome = await scripted("recordRunFailure", args, {
      kind: "recorded",
      reason: args.cause.kind === "failed" ? "unexpected_error" : "run_terminated",
    } as const);
    return outcome.ok ? outcome.value : outcome.error;
  },
  releaseTaskSandbox: async (args) => {
    const removed = await plain("releaseTaskSandbox", args, "removed" as const);
    return scripts.get(args.taskId)?.releaseTaskSandbox?.kind === "unconfirmed"
      ? "unconfirmed"
      : removed;
  },
  teardownTaskWorktree: (args) => plain("teardownTaskWorktree", args, "no_worktree" as const),
  notifyCodingStream: (args) => plain("notifyCodingStream", args, undefined),
  reconcileCodingRun: async (args) => {
    reconciles.push(args);
    return { kind: "failed_owned" };
  },
};

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness(codingTaskFunctions(), FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  await flow?.close();
});

const planRunId = (taskId: string) => `coding-task-start:task-start-${taskId}`;

/** Start a task's plan run, scripted, and resolve to its workflow id. */
async function start(script: Partial<Record<ActivityName, Step>>): Promise<{
  taskId: string;
  workflowId: string;
}> {
  const taskId = randomUUID();
  scripts.set(taskId, script);
  (await flow.dispatcher.emit([buildCodingTaskStartEvent({ taskId })]))._unsafeUnwrap();
  const workflowId = planRunId(taskId);
  await until(async () => {
    try {
      await flow.temporal.client.workflow.getHandle(workflowId).describe();
      return true;
    } catch {
      return false;
    }
  }, 15_000);
  return { taskId, workflowId };
}

function result(workflowId: string): Promise<unknown> {
  return flow.temporal.client.workflow.getHandle(workflowId).result();
}

function names(taskId: string): ActivityName[] {
  return (calls.get(taskId) ?? []).map((c) => c.name);
}

function count(taskId: string, name: ActivityName): number {
  return names(taskId).filter((n) => n === name).length;
}

function argsOf(taskId: string, name: ActivityName): unknown {
  return expectDefined(
    (calls.get(taskId) ?? []).find((c) => c.name === name),
    `${name}'s call`,
  ).args;
}

const FORWARD: ActivityName[] = [
  "claimCodingTask",
  "checkTaskCredentials",
  "allocateTaskWorktree",
  "ensureTaskImage",
  "createTaskSandbox",
  "runPlanSession",
  "parkPlan",
];

describe.concurrent("codingPlanWorkflow", () => {
  it("claims, plans and parks, then notifies, every write under the run's token", async () => {
    const { taskId, workflowId } = await start({});

    expect(await result(workflowId)).toBe("awaiting_approval");

    expect(names(taskId)).toEqual([...FORWARD, "notifyPlanFinalized"]);
    const { runId } = await flow.temporal.client.workflow.getHandle(workflowId).describe();
    const token = `${workflowId}@${runId}`;
    expect(argsOf(taskId, "claimCodingTask")).toEqual({ taskId, token, claim: "plan" });
    expect(argsOf(taskId, "runPlanSession")).toEqual({ taskId, token });
    expect(argsOf(taskId, "parkPlan")).toEqual({ taskId, token });
    expect(argsOf(taskId, "notifyPlanFinalized")).toEqual({ taskId });
    expect(
      await flow.temporal.client.workflow.getHandle(workflowId).query(codingRunStateQuery),
    ).toEqual({ phase: "notifying", sandbox: STATE });
    await recordHistory(flow, "coding-task-start", workflowId, null);
  });

  it("stops at a lost claim, running nothing else", async () => {
    const { taskId, workflowId } = await start({
      claimCodingTask: { kind: "exit", exit: { kind: "left", via: "moved", status: "planning" } },
    });

    expect(await result(workflowId)).toBe("skipped");
    expect(names(taskId)).toEqual(["claimCodingTask"]);
  });

  it("exits at a recorded credentials failure, releasing the sandbox and keeping no worktree", async () => {
    const { taskId, workflowId } = await start({
      checkTaskCredentials: {
        kind: "exit",
        exit: { kind: "recorded", reason: "credentials_unavailable" },
      },
    });

    expect(await result(workflowId)).toBe("failed");
    expect(names(taskId)).toEqual([
      "claimCodingTask",
      "checkTaskCredentials",
      "releaseTaskSandbox",
      "notifyCodingStream",
    ]);
    const { runId } = await flow.temporal.client.workflow.getHandle(workflowId).describe();
    expect(argsOf(taskId, "releaseTaskSandbox")).toEqual({
      taskId,
      token: `${workflowId}@${runId}`,
    });
    expect(argsOf(taskId, "notifyCodingStream")).toEqual({
      taskId,
      phase: "plan",
      notice: "failed",
    });
  });

  it("exits a task ended under the session with the full cleanup and the ended notice", async () => {
    const { taskId, workflowId } = await start({
      runPlanSession: { kind: "exit", exit: { kind: "left", via: "ended", status: "cancelled" } },
    });

    expect(await result(workflowId)).toBe("ended");
    expect(names(taskId)).toEqual([
      ...FORWARD.slice(0, 6),
      "releaseTaskSandbox",
      "teardownTaskWorktree",
      "notifyCodingStream",
    ]);
    expect(argsOf(taskId, "notifyCodingStream")).toEqual({
      taskId,
      phase: "plan",
      notice: "ended",
    });
  });

  it("keeps the worktree when the sandbox's removal is unconfirmed", async () => {
    const { taskId, workflowId } = await start({
      runPlanSession: { kind: "exit", exit: { kind: "recorded", reason: "cli_exit_error" } },
      releaseTaskSandbox: { kind: "unconfirmed" },
    });

    expect(await result(workflowId)).toBe("failed");
    expect(names(taskId).slice(-2)).toEqual(["releaseTaskSandbox", "notifyCodingStream"]);
    await recordHistory(flow, "coding-task-start-kept-worktree", workflowId, null);
  });

  it("leaves a task a successor holds without cleaning anything up", async () => {
    const { taskId, workflowId } = await start({
      runPlanSession: { kind: "exit", exit: { kind: "left", via: "moved", status: "executing" } },
    });

    expect(await result(workflowId)).toBe("skipped");
    expect(names(taskId)).toEqual(FORWARD.slice(0, 6));
    await recordHistory(flow, "coding-task-start-left", workflowId, null);
  });

  it("takes the exit a throw recorded at source carries, recording nothing again", async () => {
    const { taskId, workflowId } = await start({
      runPlanSession: { kind: "recorded", exit: { kind: "recorded", reason: "unexpected_error" } },
    });

    expect(await result(workflowId)).toBe("failed");
    expect(names(taskId)).toEqual([
      ...FORWARD.slice(0, 6),
      "releaseTaskSandbox",
      "teardownTaskWorktree",
      "notifyCodingStream",
    ]);
  });

  it("notifies the plan once a lost hand-off is found parked, touching nothing else", async () => {
    const { taskId, workflowId } = await start({
      parkPlan: { kind: "throw" },
      recordRunFailure: {
        kind: "exit",
        exit: { kind: "left", via: "moved", status: "awaiting_approval" },
      },
    });

    expect(await result(workflowId)).toBe("awaiting_approval");
    expect(count(taskId, "parkPlan")).toBe(5);
    expect(names(taskId).slice(-2)).toEqual(["recordRunFailure", "notifyPlanFinalized"]);
    expect(count(taskId, "releaseTaskSandbox")).toBe(0);
    await recordHistory(flow, "coding-task-start-lost-hand-off", workflowId, null);
  });

  it("fails the run once when an exit activity exhausts, without a second exit", async ({
    expect,
  }) => {
    const { taskId, workflowId } = await start({
      checkTaskCredentials: {
        kind: "exit",
        exit: { kind: "recorded", reason: "credentials_unavailable" },
      },
      notifyCodingStream: { kind: "throw" },
    });

    await expect(result(workflowId)).rejects.toThrow();
    expect(count(taskId, "releaseTaskSandbox")).toBe(1);
    expect(count(taskId, "teardownTaskWorktree")).toBe(0);
    expect(count(taskId, "recordRunFailure")).toBe(0);
  });

  it("ends cancelled when the cancel arrives during the exit", async ({ expect }) => {
    const { taskId, workflowId } = await start({
      runPlanSession: { kind: "throw" },
      releaseTaskSandbox: { kind: "sleep", ms: 2_000 },
    });
    const handle = flow.temporal.client.workflow.getHandle(workflowId);
    await until(() => names(taskId).includes("releaseTaskSandbox"), 15_000);

    await handle.cancel();

    await expect(handle.result()).rejects.toThrow();
    expect((await handle.describe()).status.name).toBe("CANCELLED");
    expect(names(taskId).slice(-3)).toEqual([
      "releaseTaskSandbox",
      "teardownTaskWorktree",
      "notifyCodingStream",
    ]);
  });

  it("still sends the plan's notice when the cancel arrives during the hand-off", async ({
    expect,
  }) => {
    const { taskId, workflowId } = await start({ parkPlan: { kind: "sleep", ms: 2_000 } });
    const handle = flow.temporal.client.workflow.getHandle(workflowId);
    await until(() => names(taskId).includes("parkPlan"), 15_000);

    await handle.cancel();

    await expect(handle.result()).rejects.toThrow();
    expect((await handle.describe()).status.name).toBe("CANCELLED");
    expect(names(taskId)).toEqual([...FORWARD, "notifyPlanFinalized"]);
  });

  it("ends cancelled when an activity answers the cancel with a mapped failure", async ({
    expect,
  }) => {
    const { taskId, workflowId } = await start({
      runPlanSession: {
        kind: "fail_on_cancel",
        exit: { kind: "recorded", reason: "unexpected_error" },
      },
    });
    const handle = flow.temporal.client.workflow.getHandle(workflowId);
    await until(() => names(taskId).includes("runPlanSession"), 15_000);

    await handle.cancel();

    await expect(handle.result()).rejects.toThrow();
    expect((await handle.describe()).status.name).toBe("CANCELLED");
    expect(count(taskId, "recordRunFailure")).toBe(0);
    expect(names(taskId).slice(-3)).toEqual([
      "releaseTaskSandbox",
      "teardownTaskWorktree",
      "notifyCodingStream",
    ]);
  });

  it("records an activity's unrecorded failure by its type, with ids only", async () => {
    const { taskId, workflowId } = await start({ createTaskSandbox: { kind: "throw" } });

    expect(await result(workflowId)).toBe("failed");
    const { runId } = await flow.temporal.client.workflow.getHandle(workflowId).describe();
    expect(argsOf(taskId, "recordRunFailure")).toEqual({
      taskId,
      token: `${workflowId}@${runId}`,
      cause: { kind: "failed", activity: "createTaskSandbox", type: "Error" },
    });
    expect(names(taskId).slice(-3)).toEqual([
      "releaseTaskSandbox",
      "teardownTaskWorktree",
      "notifyCodingStream",
    ]);
  });

  it("keeps the worktree of an allocation a worker shutdown stopped, and records it lost", async () => {
    const { taskId, workflowId } = await start({
      allocateTaskWorktree: { kind: "worker_shutdown" },
    });

    expect(await result(workflowId)).toBe("failed");
    expect(names(taskId)).toEqual([
      ...FORWARD.slice(0, 3),
      "recordRunFailure",
      "releaseTaskSandbox",
      "notifyCodingStream",
    ]);
    expect(argsOf(taskId, "recordRunFailure")).toMatchObject({
      cause: { kind: "lost", activity: "allocateTaskWorktree" },
    });
  });

  it("on its own cancellation, records it, runs the exit, and ends cancelled", async ({
    expect,
  }) => {
    const { taskId, workflowId } = await start({ runPlanSession: { kind: "until_cancelled" } });
    const handle = flow.temporal.client.workflow.getHandle(workflowId);
    await until(async () => (await handle.query(codingRunStateQuery)).phase === "planning", 15_000);
    await until(() => names(taskId).includes("runPlanSession"), 15_000);

    await handle.cancel();

    await expect(handle.result()).rejects.toThrow();
    expect((await handle.describe()).status.name).toBe("CANCELLED");
    expect(argsOf(taskId, "recordRunFailure")).toMatchObject({ cause: { kind: "cancelled" } });
    expect(names(taskId).slice(-3)).toEqual([
      "releaseTaskSandbox",
      "teardownTaskWorktree",
      "notifyCodingStream",
    ]);
    await recordHistory(flow, "coding-task-start-cancelled", workflowId, null);
  });
});

describe.concurrent("codingRunFailedWorkflow", () => {
  it("reconciles a run that failed at the top with its token's run id and its phase", async ({
    expect,
  }) => {
    // The exit's own record fails out of its attempts: the failure reaches the top.
    const { taskId, workflowId } = await start({
      createTaskSandbox: { kind: "throw" },
      recordRunFailure: { kind: "throw" },
    });
    await expect(result(workflowId)).rejects.toThrow();
    const { runId } = await flow.temporal.client.workflow.getHandle(workflowId).describe();

    await until(() => reconciles.some((r) => r.taskId === taskId), 30_000);

    expect(reconciles.find((r) => r.taskId === taskId)).toEqual({
      functionId: "coding-task-start",
      jobId: workflowId,
      childRunId: runId,
      reason: "failed",
      phase: "exiting",
      taskId,
    });
    await recordHistory(
      flow,
      "coding-task-run-failed",
      `coding-task-run-failed:failed:${workflowId}@${runId}`,
      null,
    );
  });
});
