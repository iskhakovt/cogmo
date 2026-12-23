/**
 * `coding-task-execute` and `coding-task-execute-fix` on the dev server: the
 * execute run's command order for both triggers, the resume and create
 * paths, each exit's cleanup, the check outside the failure path, and the
 * run's own cancellation. The activities are fakes scripted per task; their
 * use cases are the unit tier's.
 */

import { randomUUID } from "node:crypto";
import { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ActivityOutcome } from "../../temporal/activity.js";
import {
  buildCodingTaskPlanApprovedEvent,
  buildCodingTaskPresubmitRefusedEvent,
} from "../../temporal/events.js";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../../temporal/test/harness.js";
import { expectDefined } from "../../test/assertions.js";
import { codingExecuteStateQuery } from "./execute.workflow.js";
import type { HandOffDisposition } from "./execute-outcomes.js";
import type { ReconcileCodingRunArgs } from "./reconcile-coding-run.js";
import { RECORDED_AT_SOURCE, type RunExit } from "./run-exit.js";
import type { CodingTaskActivities } from "./task-activities.js";
import { codingTaskFunctions } from "./task-functions.js";

/**
 * What a scripted activity does: its default, an exit, a recorded throw, a
 * plain throw, wait for its cancel, take `ms` before its default, (the
 * release) report `unconfirmed`, or (the check) fail its invariant.
 */
type Step =
  | { kind: "exit"; exit: RunExit }
  | { kind: "recorded"; exit: RunExit }
  | { kind: "throw" }
  | { kind: "until_cancelled" }
  | { kind: "sleep"; ms: number }
  | { kind: "unconfirmed" }
  | { kind: "invariant" };

type ActivityName = keyof CodingTaskActivities;

interface Script {
  steps: Partial<Record<ActivityName, Step>>;
  /** Whether `tryResumeTaskSandbox` finds the plan's container. */
  resumable: boolean;
  /** What `recordRunFailure` finds, when not the run's own failure. */
  failureExit?: RunExit;
  /** What `readHandOff` reads from the row. */
  handOff?: HandOffDisposition;
}

const scripts = new Map<string, Script>();
/** Each task's activity calls, in order, with their arguments. */
const calls = new Map<string, Array<{ name: ActivityName; args: unknown }>>();
const reconciles: ReconcileCodingRunArgs[] = [];

const PLAN_STATE = {
  taskId: "t",
  containerRowId: "row-plan",
  dockerId: "d-plan",
} as const;

const SESSION_COMPLETED = { tokens: { input: 120, output: 30 } };

const CREATED_STATE = {
  taskId: "t",
  containerRowId: "row-exec",
  dockerId: "d-exec",
} as const;

async function scripted<T>(
  name: ActivityName,
  args: { taskId: string },
  value: T,
): Promise<ActivityOutcome<T, RunExit>> {
  const log = calls.get(args.taskId) ?? [];
  log.push({ name, args });
  calls.set(args.taskId, log);
  const step = scripts.get(args.taskId)?.steps[name];
  if (step === undefined || step.kind === "unconfirmed") return { ok: true, value };
  if (step.kind === "exit") return { ok: false, error: step.exit };
  if (step.kind === "recorded") throw recordedAtSource(step.exit);
  if (step.kind === "throw") throw new Error(`${name} broke`);
  if (step.kind === "invariant") {
    throw ApplicationFailure.create({
      type: "invariant",
      message: "invariant",
      nonRetryable: true,
      details: [{ kind: "invariant", missing: "session_id" }],
    });
  }
  if (step.kind === "sleep") {
    await new Promise((resolve) => setTimeout(resolve, step.ms));
    return { ok: true, value };
  }
  const context = Context.current();
  const beat = setInterval(() => context.heartbeat(), 200);
  try {
    await context.cancelled;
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
    return outcome.ok ? { kind: "owned" } : { kind: "lost", status: "executing" };
  },
  checkExecutable: (args) =>
    plain("checkExecutable", args, {
      session: args.trigger === "approved" ? ("resume" as const) : ("fix" as const),
    }),
  tryResumeTaskSandbox: (args) =>
    plain("tryResumeTaskSandbox", args, scripts.get(args.taskId)?.resumable ? PLAN_STATE : null),
  checkTaskCredentials: (args) => scripted("checkTaskCredentials", args, "present" as const),
  allocateTaskWorktree: (args) => scripted("allocateTaskWorktree", args, "allocated" as const),
  ensureTaskImage: (args) => plain("ensureTaskImage", args, undefined),
  createTaskSandbox: (args) => scripted("createTaskSandbox", args, CREATED_STATE),
  runPlanSession: (args) => scripted("runPlanSession", args, "completed" as const),
  parkPlan: (args) => scripted("parkPlan", args, "parked" as const),
  notifyPlanFinalized: (args) => plain("notifyPlanFinalized", args, undefined),
  runExecuteSession: (args) => scripted("runExecuteSession", args, SESSION_COMPLETED),
  handOffToVerify: (args) => scripted("handOffToVerify", args, "handed_off" as const),
  recordRunFailure: async (args) =>
    plain(
      "recordRunFailure",
      args,
      scripts.get(args.taskId)?.failureExit ??
        ({
          kind: "recorded",
          reason: args.cause.kind === "failed" ? "unexpected_error" : "run_terminated",
        } as const),
    ),
  readHandOff: (args) => plain("readHandOff", args, scripts.get(args.taskId)?.handOff ?? "moved"),
  releaseTaskSandbox: async (args) => {
    const removed = await plain("releaseTaskSandbox", args, "removed" as const);
    return scripts.get(args.taskId)?.steps.releaseTaskSandbox?.kind === "unconfirmed"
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

/** Start a task's execute run, scripted, and resolve to its workflow id. */
async function start(
  steps: Partial<Record<ActivityName, Step>>,
  opts: { trigger: "approved" | "fix" } & Omit<Script, "steps">,
): Promise<{ taskId: string; workflowId: string; token: () => Promise<string> }> {
  const taskId = randomUUID();
  const { trigger: _trigger, ...script } = opts;
  scripts.set(taskId, { steps, ...script });
  const event =
    opts.trigger === "approved"
      ? buildCodingTaskPlanApprovedEvent({ taskId, approvedAt: "2026-12-21T10:00:00.000Z" })
      : buildCodingTaskPresubmitRefusedEvent({ taskId, fixPass: 1 });
  (await flow.dispatcher.emit([event]))._unsafeUnwrap();
  const workflowId =
    opts.trigger === "approved"
      ? `coding-task-execute:plan-approved-${taskId}`
      : `coding-task-execute-fix:presubmit-refused-${taskId}-f1`;
  await until(async () => {
    try {
      await flow.temporal.client.workflow.getHandle(workflowId).describe();
      return true;
    } catch {
      return false;
    }
  }, 15_000);
  const token = async () => {
    const { runId } = await flow.temporal.client.workflow.getHandle(workflowId).describe();
    return `${workflowId}@${runId}`;
  };
  return { taskId, workflowId, token };
}

const APPROVED = { trigger: "approved", resumable: true } as const;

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

const RESUMED: ActivityName[] = [
  "claimCodingTask",
  "checkExecutable",
  "tryResumeTaskSandbox",
  "runExecuteSession",
  "handOffToVerify",
];

const CREATED: ActivityName[] = [
  "checkTaskCredentials",
  "ensureTaskImage",
  "createTaskSandbox",
  "runExecuteSession",
  "handOffToVerify",
];

const EXIT: ActivityName[] = ["releaseTaskSandbox", "teardownTaskWorktree", "notifyCodingStream"];

describe.concurrent("codingExecuteWorkflow", () => {
  it("resumes the plan's container, runs the session, hands off, then notifies", async () => {
    const { taskId, workflowId, token } = await start({}, APPROVED);

    expect(await result(workflowId)).toBe("pending_verify");

    expect(names(taskId)).toEqual([...RESUMED, "notifyCodingStream"]);
    const owner = { taskId, token: await token() };
    expect(argsOf(taskId, "claimCodingTask")).toEqual({ ...owner, claim: "execute" });
    expect(argsOf(taskId, "checkExecutable")).toEqual({ taskId, trigger: "approved" });
    expect(argsOf(taskId, "runExecuteSession")).toEqual({
      ...owner,
      state: PLAN_STATE,
      session: "resume",
      fixPass: 0,
    });
    expect(argsOf(taskId, "handOffToVerify")).toEqual({ ...owner, fixPass: 0 });
    expect(argsOf(taskId, "notifyCodingStream")).toEqual({
      taskId,
      phase: "execute",
      notice: "handed_off",
      tokens: SESSION_COMPLETED.tokens,
    });
    expect(
      await flow.temporal.client.workflow.getHandle(workflowId).query(codingExecuteStateQuery),
    ).toEqual({ phase: "notifying", sandbox: PLAN_STATE });
    await recordHistory(flow, "coding-task-execute", workflowId, null);
  });

  it("creates a container when the plan's is not this process's to resume", async () => {
    const { taskId, workflowId, token } = await start({}, { ...APPROVED, resumable: false });

    expect(await result(workflowId)).toBe("pending_verify");

    expect(names(taskId)).toEqual([...RESUMED.slice(0, 3), ...CREATED, "notifyCodingStream"]);
    const owner = { taskId, token: await token() };
    expect(argsOf(taskId, "createTaskSandbox")).toEqual({ ...owner, phase: "execute" });
    expect(argsOf(taskId, "runExecuteSession")).toMatchObject({ state: CREATED_STATE });
  });

  it("runs a fix pass in a new container, claiming and handing off at its pass", async () => {
    const { taskId, workflowId, token } = await start({}, { trigger: "fix", resumable: true });

    expect(await result(workflowId)).toBe("pending_verify");

    expect(names(taskId)).toEqual([
      "claimCodingTask",
      "checkExecutable",
      ...CREATED,
      "notifyCodingStream",
    ]);
    const owner = { taskId, token: await token() };
    expect(argsOf(taskId, "claimCodingTask")).toEqual({ ...owner, claim: "fix", fixPass: 1 });
    expect(argsOf(taskId, "checkExecutable")).toEqual({ taskId, trigger: "fix" });
    expect(argsOf(taskId, "runExecuteSession")).toEqual({
      ...owner,
      state: CREATED_STATE,
      session: "fix",
      fixPass: 1,
    });
    expect(argsOf(taskId, "handOffToVerify")).toEqual({ ...owner, fixPass: 1 });
    await recordHistory(flow, "coding-task-execute-fix", workflowId, null);
  });

  it("stops at a lost claim, running nothing else", async () => {
    const { taskId, workflowId } = await start(
      {
        claimCodingTask: {
          kind: "exit",
          exit: { kind: "left", via: "moved", status: "executing" },
        },
      },
      APPROVED,
    );

    expect(await result(workflowId)).toBe("skipped");
    expect(names(taskId)).toEqual(["claimCodingTask"]);
  });

  it("fails an invariant miss outside the exit, and the lane's report reconciles it", async ({
    expect,
  }) => {
    const { taskId, workflowId, token } = await start(
      { checkExecutable: { kind: "invariant" } },
      APPROVED,
    );

    await expect(result(workflowId)).rejects.toThrow();
    expect(names(taskId)).toEqual(["claimCodingTask", "checkExecutable"]);
    const runToken = await token();

    await until(() => reconciles.some((r) => r.taskId === taskId), 30_000);

    expect(reconciles.find((r) => r.taskId === taskId)).toEqual({
      functionId: "coding-task-execute",
      jobId: workflowId,
      childRunId: runToken.slice(workflowId.length + 1),
      reason: "failed",
      phase: "checking",
      taskId,
      approvedAt: "2026-12-21T10:00:00.000Z",
    });
  });

  it("exits a recorded session failure with the full cleanup and the failed notice", async () => {
    const { taskId, workflowId, token } = await start(
      { runExecuteSession: { kind: "exit", exit: { kind: "recorded", reason: "cli_exit_error" } } },
      APPROVED,
    );

    expect(await result(workflowId)).toBe("failed");
    expect(names(taskId)).toEqual([...RESUMED.slice(0, 4), ...EXIT]);
    expect(argsOf(taskId, "releaseTaskSandbox")).toEqual({ taskId, token: await token() });
    expect(argsOf(taskId, "notifyCodingStream")).toEqual({
      taskId,
      phase: "execute",
      notice: "failed",
    });
  });

  it("keeps the worktree when the sandbox's removal is unconfirmed", async () => {
    const { taskId, workflowId } = await start(
      {
        runExecuteSession: {
          kind: "exit",
          exit: { kind: "left", via: "ended", status: "cancelled" },
        },
        releaseTaskSandbox: { kind: "unconfirmed" },
      },
      APPROVED,
    );

    expect(await result(workflowId)).toBe("ended");
    expect(names(taskId).slice(-2)).toEqual(["releaseTaskSandbox", "notifyCodingStream"]);
    expect(argsOf(taskId, "notifyCodingStream")).toEqual({
      taskId,
      phase: "execute",
      notice: "ended",
    });
  });

  it("leaves a task a successor holds without cleaning anything up", async () => {
    const { taskId, workflowId } = await start(
      {
        runExecuteSession: {
          kind: "exit",
          exit: { kind: "left", via: "moved", status: "verifying" },
        },
      },
      APPROVED,
    );

    expect(await result(workflowId)).toBe("skipped");
    expect(names(taskId)).toEqual(RESUMED.slice(0, 4));
  });

  it("sends the handed-off notice once a lost hand-off is found parked, touching nothing else", async () => {
    const { taskId, workflowId, token } = await start(
      {
        handOffToVerify: {
          kind: "recorded",
          exit: { kind: "left", via: "moved", status: "pending_verify" },
        },
      },
      { ...APPROVED, handOff: "handed_off" },
    );

    expect(await result(workflowId)).toBe("pending_verify");
    expect(names(taskId)).toEqual([...RESUMED, "readHandOff", "notifyCodingStream"]);
    expect(argsOf(taskId, "readHandOff")).toEqual({ taskId, token: await token(), fixPass: 0 });
    expect(argsOf(taskId, "notifyCodingStream")).toMatchObject({ notice: "handed_off" });
    await recordHistory(flow, "coding-task-execute-lost-hand-off", workflowId, null);
  });

  it.each([
    { status: "pr_open", via: "ended" },
    { status: "verifying", via: "moved" },
  ] as const)(
    "exits as handed off when a lost hand-off's successor has reached $status",
    async ({ status, via }) => {
      const { taskId, workflowId } = await start(
        { handOffToVerify: { kind: "throw" } },
        { ...APPROVED, failureExit: { kind: "left", via, status }, handOff: "handed_off" },
      );

      expect(await result(workflowId)).toBe("pending_verify");
      expect(names(taskId)).toEqual([
        ...RESUMED,
        "recordRunFailure",
        "readHandOff",
        "notifyCodingStream",
      ]);
      expect(argsOf(taskId, "notifyCodingStream")).toMatchObject({ notice: "handed_off" });
    },
  );

  it("cleans up a lost hand-off's task that ended before a successor took it", async () => {
    const { taskId, workflowId } = await start(
      { handOffToVerify: { kind: "throw" } },
      {
        ...APPROVED,
        failureExit: { kind: "left", via: "ended", status: "cancelled" },
        handOff: "ended",
      },
    );

    expect(await result(workflowId)).toBe("ended");
    expect(names(taskId)).toEqual([...RESUMED, "recordRunFailure", "readHandOff", ...EXIT]);
    expect(argsOf(taskId, "notifyCodingStream")).toMatchObject({ notice: "ended" });
  });

  it("cleans up once when a Cancel lands between the failure write's read and the hand-off read", async () => {
    // The failure write saw the parked hand-off; the user cancelled before
    // verify claimed it, so the evidence read finds the task ended.
    const { taskId, workflowId } = await start(
      { handOffToVerify: { kind: "throw" } },
      {
        ...APPROVED,
        failureExit: { kind: "left", via: "moved", status: "pending_verify" },
        handOff: "ended",
      },
    );

    expect(await result(workflowId)).toBe("ended");
    expect(names(taskId)).toEqual([...RESUMED, "recordRunFailure", "readHandOff", ...EXIT]);
    expect(count(taskId, "releaseTaskSandbox")).toBe(1);
    expect(count(taskId, "notifyCodingStream")).toBe(1);
    expect(argsOf(taskId, "notifyCodingStream")).toMatchObject({ notice: "ended" });
  });

  it("records an activity's unrecorded failure by its type, then exits", async () => {
    const { taskId, workflowId, token } = await start(
      { createTaskSandbox: { kind: "throw" } },
      { ...APPROVED, resumable: false },
    );

    expect(await result(workflowId)).toBe("failed");
    expect(argsOf(taskId, "recordRunFailure")).toEqual({
      taskId,
      token: await token(),
      cause: { kind: "failed", activity: "createTaskSandbox", type: "Error" },
    });
    expect(names(taskId).slice(-3)).toEqual(EXIT);
  });

  it("fails the run once when an exit activity exhausts, without a second exit", async ({
    expect,
  }) => {
    const { taskId, workflowId } = await start(
      {
        runExecuteSession: { kind: "exit", exit: { kind: "recorded", reason: "cli_exit_error" } },
        notifyCodingStream: { kind: "throw" },
      },
      APPROVED,
    );

    await expect(result(workflowId)).rejects.toThrow();
    expect(count(taskId, "releaseTaskSandbox")).toBe(1);
    expect(count(taskId, "teardownTaskWorktree")).toBe(1);
    expect(count(taskId, "recordRunFailure")).toBe(0);
  });

  it("still sends the handed-off notice when the cancel arrives during the hand-off", async ({
    expect,
  }) => {
    const { taskId, workflowId } = await start(
      { handOffToVerify: { kind: "sleep", ms: 2_000 } },
      APPROVED,
    );
    const handle = flow.temporal.client.workflow.getHandle(workflowId);
    await until(() => names(taskId).includes("handOffToVerify"), 15_000);

    await handle.cancel();

    await expect(handle.result()).rejects.toThrow();
    expect((await handle.describe()).status.name).toBe("CANCELLED");
    expect(names(taskId)).toEqual([...RESUMED, "notifyCodingStream"]);
  });

  it("on its own cancellation, records it, runs the exit, and ends cancelled", async ({
    expect,
  }) => {
    const { taskId, workflowId } = await start(
      { runExecuteSession: { kind: "until_cancelled" } },
      APPROVED,
    );
    const handle = flow.temporal.client.workflow.getHandle(workflowId);
    await until(
      async () => (await handle.query(codingExecuteStateQuery)).phase === "executing",
      15_000,
    );
    await until(() => names(taskId).includes("runExecuteSession"), 15_000);

    await handle.cancel();

    await expect(handle.result()).rejects.toThrow();
    expect((await handle.describe()).status.name).toBe("CANCELLED");
    expect(argsOf(taskId, "recordRunFailure")).toMatchObject({ cause: { kind: "cancelled" } });
    expect(names(taskId).slice(-3)).toEqual(EXIT);
  });
});
