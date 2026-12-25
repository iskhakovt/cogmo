/**
 * `coding-task-verify` on the dev server: the verify run's command order to
 * `pr_open` and to a hand-back, each exit's cleanup, the PR reconcile past
 * the push, a lost hand-off read from the row, and the run's own
 * cancellation. The activities are fakes scripted per task; their use cases
 * are the unit tier's.
 */

import { randomUUID } from "node:crypto";
import { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ActivityOutcome } from "../../temporal/activity.js";
import { buildCodingTaskCliDoneEvent } from "../../temporal/events.js";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../../temporal/test/harness.js";
import { expectDefined } from "../../test/assertions.js";
import type { HandOffDisposition } from "./execute-outcomes.js";
import type { PresubmitDecision } from "./presubmit-stage.js";
import type { RunExit } from "./run-exit.js";
import type { StageDecision } from "./stage-tree.js";
import type { CodingTaskActivities } from "./task-activities.js";
import { codingTaskFunctions } from "./task-functions.js";
import { codingVerifyStateQuery } from "./verify.workflow.js";
import type { VerifyDecision } from "./verify-stage.js";

/**
 * What a scripted activity does: its default, an exit, a plain throw, a plain
 * throw or a hang to its timeout on its first attempt only, wait for its
 * cancel, take `ms` before its default, fail as a worker shutdown stops it, or
 * (the release) report `unconfirmed`.
 */
type Step =
  | { kind: "exit"; exit: RunExit }
  | { kind: "throw" }
  | { kind: "throw_first" }
  | { kind: "hang_first" }
  | { kind: "worker_shutdown" }
  | { kind: "until_cancelled" }
  | { kind: "sleep"; ms: number }
  | { kind: "unconfirmed" };

type ActivityName = keyof CodingTaskActivities;

interface Script {
  steps: Partial<Record<ActivityName, Step>>;
  /** What `stageTree` decides, when not a commit staged. */
  stage?: StageDecision;
  /** How many of the first `stageTree` calls find the install's downloads out of reach. */
  unavailable?: number;
  /** The create, counted from 0, that finds the task cancelled. */
  cancelledAtCreate?: number;
  /** What `runVerify` decides of a suite that ran. */
  suite?: VerifyDecision;
  /** What `runPresubmit` decides. */
  decision?: PresubmitDecision;
  /** What `recordRunFailure` finds, when not the run's own failure. */
  failureExit?: RunExit;
  /** What `readVerifyHandOff` reads from the row. */
  handOff?: HandOffDisposition;
}

const scripts = new Map<string, Script>();
/** Each task's activity calls, in order, with their arguments. */
const calls = new Map<string, Array<{ name: ActivityName; args: unknown }>>();

const sessionState = (phase: string) => ({
  taskId: "t",
  containerRowId: `row-${phase}`,
  dockerId: `d-${phase}`,
});

const STAGED_SHA = "5".repeat(40);
const BRANCH_SHA = "a".repeat(40);
const PR_NUMBER = 7;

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
  if (step.kind === "throw") throw new Error(`${name} broke`);
  if (step.kind === "throw_first") {
    if (Context.current().info.attempt === 1) throw new Error(`${name} broke once`);
    return { ok: true, value };
  }
  if (step.kind === "worker_shutdown") {
    throw ApplicationFailure.create({ type: "WorkerShutdown", message: "WorkerShutdown" });
  }
  if (step.kind === "hang_first" && Context.current().info.attempt > 1) return { ok: true, value };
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

/** The value of a scripted call whose outcome isn't a `Result`. */
async function plain<T>(name: ActivityName, args: { taskId: string }, value: T): Promise<T> {
  const outcome = await scripted(name, args, value);
  if (!outcome.ok) throw new Error(`${name} is not scripted with an exit`);
  return outcome.value;
}

const notCalled = (name: ActivityName) => async (): Promise<never> => {
  throw new Error(`the verify run never calls ${name}`);
};

const activities: CodingTaskActivities = {
  claimCodingTask: async (args) => {
    const outcome = await scripted("claimCodingTask", args, null);
    return outcome.ok ? { kind: "owned" } : { kind: "lost", status: "verifying" };
  },
  readVerifyTimeout: (args) => plain("readVerifyTimeout", args, 60),
  checkTaskCredentials: (args) => scripted("checkTaskCredentials", args, "present" as const),
  ensureTaskImage: (args) => plain("ensureTaskImage", args, undefined),
  createTaskSandbox: (args) => {
    const cancelledAt = scripts.get(args.taskId)?.cancelledAtCreate;
    if (cancelledAt !== undefined && count(args.taskId, "createTaskSandbox") === cancelledAt) {
      const exit = { kind: "left", via: "ended", status: "cancelled" } as const;
      return scripted("createTaskSandbox", args, null).then(() => ({ ok: false, error: exit }));
    }
    return scripted("createTaskSandbox", args, sessionState(args.phase));
  },
  stageTree: (args) => {
    const script = scripts.get(args.taskId);
    const waits = count(args.taskId, "stageTree") < (script?.unavailable ?? 0);
    // As the activity decides it: with no wait left, the task fails.
    if (waits && args.retryInSeconds === undefined) {
      const reason = "install_unavailable";
      return scripted("stageTree", args, null).then(() => ({
        ok: false,
        error: { kind: "recorded", reason },
      }));
    }
    return scripted(
      "stageTree",
      args,
      waits ? "unavailable" : (script?.stage ?? { sha: STAGED_SHA }),
    );
  },
  runVerify: (args) => scripted("runVerify", args, scripts.get(args.taskId)?.suite ?? "passed"),
  publishTree: (args) => scripted("publishTree", args, { branchSha: BRANCH_SHA }),
  commitAndPush: notCalled("commitAndPush"),
  releaseVerifySandbox: (args) => scripted("releaseVerifySandbox", args, "released" as const),
  runPresubmit: (args) =>
    scripted("runPresubmit", args, scripts.get(args.taskId)?.decision ?? "proceed"),
  handBackForFix: (args) => scripted("handBackForFix", args, "handed_off" as const),
  failPresubmit: async (args) => {
    const outcome = await scripted("failPresubmit", args, null);
    if (outcome.ok) throw new Error("failPresubmit is scripted with an exit");
    return outcome;
  },
  markPushed: (args) => scripted("markPushed", args, "advanced" as const),
  openPullRequest: (args) => scripted("openPullRequest", args, { prNumber: PR_NUMBER }),
  recordPrOpened: (args) => scripted("recordPrOpened", args, "advanced" as const),
  readVerifyHandOff: (args) =>
    plain("readVerifyHandOff", args, scripts.get(args.taskId)?.handOff ?? "moved"),
  reconcileTaskPr: (args) => plain("reconcileTaskPr", args, { prNumber: null }),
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
  releaseTaskSandbox: async (args) => {
    const removed = await plain("releaseTaskSandbox", args, "removed" as const);
    return scripts.get(args.taskId)?.steps.releaseTaskSandbox?.kind === "unconfirmed"
      ? "unconfirmed"
      : removed;
  },
  teardownTaskWorktree: (args) => plain("teardownTaskWorktree", args, "no_worktree" as const),
  allocateTaskWorktree: notCalled("allocateTaskWorktree"),
  runPlanSession: notCalled("runPlanSession"),
  checkExecutable: notCalled("checkExecutable"),
  tryResumeTaskSandbox: notCalled("tryResumeTaskSandbox"),
  runExecuteSession: notCalled("runExecuteSession"),
  handOffToVerify: notCalled("handOffToVerify"),
  readHandOff: notCalled("readHandOff"),
  parkPlan: notCalled("parkPlan"),
  notifyPlanFinalized: notCalled("notifyPlanFinalized"),
  notifyCodingStream: notCalled("notifyCodingStream"),
  reconcileCodingRun: async () => ({ kind: "failed_owned" }),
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

/** Start a task's verify run at `fixPass`, scripted, and resolve to its workflow id. */
async function start(
  fixPass: number,
  steps: Partial<Record<ActivityName, Step>>,
  opts: Omit<Script, "steps"> & { fastTimers?: boolean } = {},
): Promise<{ taskId: string; workflowId: string; token: () => Promise<string> }> {
  const { fastTimers, ...script } = opts;
  // The workflow id carries it to the fault interceptor.
  const taskId = `${fastTimers ? "fast-timers-" : ""}${randomUUID()}`;
  scripts.set(taskId, { steps, ...script });
  const event = buildCodingTaskCliDoneEvent({ taskId, fixPass });
  (await flow.dispatcher.emit([event]))._unsafeUnwrap();
  const workflowId = `coding-task-verify:${event.id}`;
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

function allArgsOf(taskId: string, name: ActivityName): unknown[] {
  return (calls.get(taskId) ?? []).filter((c) => c.name === name).map((c) => c.args);
}

/** The forward path through the pre-submit. */
const TO_PRESUBMIT: ActivityName[] = [
  "claimCodingTask",
  "readVerifyTimeout",
  "checkTaskCredentials",
  "ensureTaskImage",
  "createTaskSandbox",
  "stageTree",
  "createTaskSandbox",
  "runVerify",
  "createTaskSandbox",
  "publishTree",
  "releaseVerifySandbox",
  "runPresubmit",
];

/** The forward path through `name`'s first call. */
const upTo = (name: ActivityName): ActivityName[] =>
  TO_PRESUBMIT.slice(0, TO_PRESUBMIT.indexOf(name) + 1);

const PUBLISH: ActivityName[] = ["markPushed", "openPullRequest", "recordPrOpened"];

/** Every attempt of a hand-on write that never succeeds. */
const attempts = (name: ActivityName): ActivityName[] => Array(5).fill(name);

const EXIT: ActivityName[] = ["releaseTaskSandbox", "teardownTaskWorktree"];

describe.concurrent("codingVerifyWorkflow", () => {
  it("stages, runs the suite, publishes, releases, passes the pre-submit and parks at pr_open", async () => {
    const { taskId, workflowId, token } = await start(0, {});

    expect(await result(workflowId)).toBe("pr_open");

    expect(names(taskId)).toEqual([...TO_PRESUBMIT, ...PUBLISH]);
    const owner = { taskId, token: await token() };
    expect(argsOf(taskId, "claimCodingTask")).toEqual({ ...owner, claim: "verify", fixPass: 0 });
    expect(argsOf(taskId, "readVerifyTimeout")).toEqual({ taskId });
    expect(argsOf(taskId, "checkTaskCredentials")).toEqual({ ...owner, scope: "verify" });
    expect(allArgsOf(taskId, "createTaskSandbox")).toEqual([
      { ...owner, phase: "stage" },
      { ...owner, phase: "suite" },
      { ...owner, phase: "publish" },
    ]);
    expect(argsOf(taskId, "stageTree")).toEqual({
      ...owner,
      state: sessionState("stage"),
      fixPass: 0,
      retryInSeconds: 120,
    });
    expect(argsOf(taskId, "runVerify")).toEqual({
      ...owner,
      state: sessionState("suite"),
      timeoutSeconds: 60,
      fixPass: 0,
    });
    expect(argsOf(taskId, "publishTree")).toEqual({
      ...owner,
      state: sessionState("publish"),
      stagedSha: STAGED_SHA,
    });
    expect(argsOf(taskId, "releaseVerifySandbox")).toEqual(owner);
    expect(argsOf(taskId, "runPresubmit")).toEqual({
      ...owner,
      fixPass: 0,
      branchSha: BRANCH_SHA,
    });
    expect(argsOf(taskId, "markPushed")).toEqual(owner);
    expect(argsOf(taskId, "openPullRequest")).toEqual({ ...owner, branchSha: BRANCH_SHA });
    expect(argsOf(taskId, "recordPrOpened")).toEqual({
      ...owner,
      prNumber: PR_NUMBER,
      branchSha: BRANCH_SHA,
    });
    expect(
      await flow.temporal.client.workflow.getHandle(workflowId).query(codingVerifyStateQuery),
    ).toEqual({ phase: "recording_pr", sandbox: null });
    await recordHistory(flow, "coding-task-verify-sessions", workflowId, null);
  });

  it("hands a refused pre-submit back for a fix at its pass and parks at pending_fix", async () => {
    const { taskId, workflowId, token } = await start(1, {}, { decision: "hand_back" });

    expect(await result(workflowId)).toBe("pending_fix");

    expect(names(taskId)).toEqual([...TO_PRESUBMIT, "handBackForFix"]);
    const owner = { taskId, token: await token() };
    expect(argsOf(taskId, "claimCodingTask")).toEqual({ ...owner, claim: "verify", fixPass: 1 });
    expect(argsOf(taskId, "handBackForFix")).toEqual({ ...owner, fixPass: 1 });
  });

  it("hands a failed install back for a fix, its container released and no suite run", async () => {
    const { taskId, workflowId, token } = await start(1, {}, { stage: "hand_back" });

    expect(await result(workflowId)).toBe("pending_fix");

    expect(names(taskId)).toEqual([...upTo("stageTree"), "releaseVerifySandbox", "handBackForFix"]);
    const owner = { taskId, token: await token() };
    expect(argsOf(taskId, "stageTree")).toMatchObject({ fixPass: 1 });
    expect(argsOf(taskId, "handBackForFix")).toEqual({ ...owner, fixPass: 1 });
    await recordHistory(flow, "coding-task-verify-install-hand-back", workflowId, null);
  });

  it("repeats an install over the same worktree after each wait, and goes on once it passes", async () => {
    const { taskId, workflowId, token } = await start(1, {}, { unavailable: 2, fastTimers: true });

    expect(await result(workflowId)).toBe("pr_open");

    const tried: ActivityName[] = [
      "createTaskSandbox",
      "stageTree",
      "releaseVerifySandbox",
      "ensureTaskImage",
    ];
    const beforeStage = TO_PRESUBMIT.slice(0, TO_PRESUBMIT.indexOf("createTaskSandbox"));
    expect(names(taskId)).toEqual([
      ...beforeStage,
      ...tried,
      ...tried,
      ...TO_PRESUBMIT.slice(beforeStage.length),
      ...PUBLISH,
    ]);
    const owner = { taskId, token: await token() };
    expect(allArgsOf(taskId, "createTaskSandbox").slice(0, 3)).toEqual(
      Array(3).fill({ ...owner, phase: "stage" }),
    );
    expect(allArgsOf(taskId, "stageTree")).toEqual(
      [120, 900, 3600].map((retryInSeconds) => ({
        ...owner,
        state: sessionState("stage"),
        fixPass: 1,
        retryInSeconds,
      })),
    );
    await recordHistory(flow, "coding-task-verify-install-waits", workflowId, null);
  });

  it("fails a task whose install stays out of reach on its fifth try, with no fix pass", async () => {
    const { taskId, workflowId } = await start(
      0,
      {},
      { unavailable: Number.POSITIVE_INFINITY, fastTimers: true },
    );

    expect(await result(workflowId)).toBe("failed");

    expect(
      allArgsOf(taskId, "stageTree").map((args) => Reflect.get(Object(args), "retryInSeconds")),
    ).toEqual([120, 900, 3600, 7200, undefined]);
    expect(count(taskId, "releaseVerifySandbox")).toBe(4);
    expect(count(taskId, "handBackForFix")).toBe(0);
    expect(names(taskId).slice(-3)).toEqual(["stageTree", ...EXIT]);
  });

  it("cleans up a task cancelled during a wait at its next create", async () => {
    const { taskId, workflowId } = await start(
      0,
      {},
      { unavailable: 1, cancelledAtCreate: 1, fastTimers: true },
    );

    expect(await result(workflowId)).toBe("ended");
    expect(count(taskId, "stageTree")).toBe(1);
    expect(names(taskId).slice(-3)).toEqual(["createTaskSandbox", ...EXIT]);
  });

  it("ends a run cancelled during a wait, holding no sandbox meanwhile", async ({ expect }) => {
    const { taskId, workflowId } = await start(0, {}, { unavailable: 1 });
    const handle = flow.temporal.client.workflow.getHandle(workflowId);
    await until(
      async () => (await handle.query(codingVerifyStateQuery)).phase === "awaiting_install",
      15_000,
    );
    expect(await handle.query(codingVerifyStateQuery)).toEqual({
      phase: "awaiting_install",
      sandbox: null,
    });

    await handle.cancel();

    await expect(handle.result()).rejects.toThrow();
    expect((await handle.describe()).status.name).toBe("CANCELLED");
    expect(argsOf(taskId, "recordRunFailure")).toMatchObject({ cause: { kind: "cancelled" } });
    expect(names(taskId).slice(-2)).toEqual(EXIT);
  });

  it("hands a failed suite back for a fix, its container released and nothing published", async () => {
    const { taskId, workflowId, token } = await start(1, {}, { suite: "hand_back" });

    expect(await result(workflowId)).toBe("pending_fix");

    expect(names(taskId)).toEqual([...upTo("runVerify"), "releaseVerifySandbox", "handBackForFix"]);
    const owner = { taskId, token: await token() };
    expect(argsOf(taskId, "runVerify")).toMatchObject({ fixPass: 1 });
    expect(argsOf(taskId, "handBackForFix")).toEqual({ ...owner, fixPass: 1 });
    await recordHistory(flow, "coding-task-verify-suite-hand-back", workflowId, null);
  });

  it("parks at pending_fix when a failed suite's lost hand-back is found handed off", async () => {
    const { taskId, workflowId } = await start(
      0,
      { handBackForFix: { kind: "throw" } },
      {
        suite: "hand_back",
        failureExit: { kind: "left", via: "moved", status: "executing" },
        handOff: "handed_off",
      },
    );

    expect(await result(workflowId)).toBe("pending_fix");
    expect(names(taskId).slice(-2)).toEqual(["recordRunFailure", "readVerifyHandOff"]);
    expect(count(taskId, "releaseTaskSandbox")).toBe(0);
  });

  it("fails a pre-submit with no pass left and cleans up, with no PR to reconcile", async () => {
    const { taskId, workflowId, token } = await start(
      0,
      {
        failPresubmit: {
          kind: "exit",
          exit: { kind: "recorded", reason: "presubmit_refused" },
        },
      },
      { decision: "fail" },
    );

    expect(await result(workflowId)).toBe("failed");
    expect(names(taskId)).toEqual([...TO_PRESUBMIT, "failPresubmit", ...EXIT]);
    expect(argsOf(taskId, "failPresubmit")).toEqual({ taskId, token: await token() });
  });

  it("stops at a lost claim, running nothing else", async () => {
    const { taskId, workflowId } = await start(0, {
      claimCodingTask: { kind: "exit", exit: { kind: "left", via: "moved", status: "verifying" } },
    });

    expect(await result(workflowId)).toBe("skipped");
    expect(names(taskId)).toEqual(["claimCodingTask"]);
  });

  it("exits a failing suite with the cleanup and no PR reconcile", async () => {
    const { taskId, workflowId, token } = await start(0, {
      runVerify: { kind: "exit", exit: { kind: "recorded", reason: "verify_failed" } },
    });

    expect(await result(workflowId)).toBe("failed");
    expect(names(taskId)).toEqual([...upTo("runVerify"), ...EXIT]);
    expect(argsOf(taskId, "releaseTaskSandbox")).toEqual({ taskId, token: await token() });
  });

  it.each([
    { name: "stageTree", reason: "stage_failed" },
    { name: "publishTree", reason: "branch_conflict" },
  ] as const)(
    "exits a failed $name with the cleanup and no PR reconcile",
    async ({ name, reason }) => {
      const { taskId, workflowId } = await start(0, {
        [name]: { kind: "exit", exit: { kind: "recorded", reason } },
      });

      expect(await result(workflowId)).toBe("failed");
      expect(names(taskId)).toEqual([...upTo(name), ...EXIT]);
      if (name === "publishTree") {
        await recordHistory(flow, "coding-task-verify-publish-failed", workflowId, null);
      }
    },
  );

  it("stages and publishes once: a lost result fails the run", async () => {
    for (const name of ["stageTree", "runVerify", "publishTree"] as const) {
      const { taskId, workflowId } = await start(0, { [name]: { kind: "throw" } });

      expect(await result(workflowId)).toBe("failed");
      expect(count(taskId, name)).toBe(1);
      expect(argsOf(taskId, "recordRunFailure")).toMatchObject({
        cause: { kind: "failed", activity: name },
      });
      expect(count(taskId, "handBackForFix")).toBe(0);
    }
  });

  it.each(["markPushed", "openPullRequest"] as const)(
    "reconciles the PR of a task that failed at %s, after the cleanup",
    async (name) => {
      const { taskId, workflowId } = await start(0, {
        [name]: { kind: "exit", exit: { kind: "recorded", reason: "pr_open_failed" } },
      });

      expect(await result(workflowId)).toBe("failed");
      expect(names(taskId).slice(-3)).toEqual([...EXIT, "reconcileTaskPr"]);
      expect(argsOf(taskId, "reconcileTaskPr")).toEqual({ taskId });
    },
  );

  it("tries the release once, and a failed release exits the run without the pre-submit", async () => {
    const { taskId, workflowId } = await start(0, { releaseVerifySandbox: { kind: "throw" } });

    expect(await result(workflowId)).toBe("failed");
    expect(count(taskId, "releaseVerifySandbox")).toBe(1);
    expect(count(taskId, "runPresubmit")).toBe(0);
    expect(argsOf(taskId, "recordRunFailure")).toMatchObject({
      cause: { kind: "failed", activity: "releaseVerifySandbox" },
    });
    expect(names(taskId).slice(-2)).toEqual(EXIT);
  });

  it("retries a lost pre-submit and decides from the retry", async () => {
    const { taskId, workflowId } = await start(0, { runPresubmit: { kind: "throw_first" } });

    expect(await result(workflowId)).toBe("pr_open");
    expect(count(taskId, "runPresubmit")).toBe(2);
    expect(count(taskId, "recordRunFailure")).toBe(0);
  });

  it("retries a markPushed that timed out and goes on to the PR", async () => {
    const { taskId, workflowId } = await start(0, { markPushed: { kind: "hang_first" } });

    expect(await result(workflowId)).toBe("pr_open");
    expect(names(taskId)).toEqual([...TO_PRESUBMIT, "markPushed", ...PUBLISH]);
  });

  it("goes on to the PR when a markPushed worker shutdowns stopped is found pushed under the run's token", async () => {
    const { taskId, workflowId } = await start(
      0,
      { markPushed: { kind: "worker_shutdown" } },
      { handOff: "handed_off" },
    );

    expect(await result(workflowId)).toBe("pr_open");
    expect(names(taskId).slice(-4)).toEqual([
      "markPushed",
      "readVerifyHandOff",
      "openPullRequest",
      "recordPrOpened",
    ]);
    expect(count(taskId, "recordRunFailure")).toBe(0);
  });

  it("goes on to the PR when a lost markPushed is found pushed under the run's token", async () => {
    const { taskId, workflowId, token } = await start(
      0,
      { markPushed: { kind: "throw" } },
      { handOff: "handed_off" },
    );

    expect(await result(workflowId)).toBe("pr_open");
    expect(names(taskId)).toEqual([
      ...TO_PRESUBMIT,
      ...attempts("markPushed"),
      "readVerifyHandOff",
      "openPullRequest",
      "recordPrOpened",
    ]);
    expect(argsOf(taskId, "readVerifyHandOff")).toEqual({
      taskId,
      token: await token(),
      fixPass: 0,
      handOff: "pushed",
    });
    expect(count(taskId, "recordRunFailure")).toBe(0);
  });

  it("exits a lost markPushed the row does not show landed through the run's failure", async () => {
    const { taskId, workflowId } = await start(
      0,
      { markPushed: { kind: "throw" } },
      { handOff: "moved" },
    );

    expect(await result(workflowId)).toBe("failed");
    expect(argsOf(taskId, "recordRunFailure")).toMatchObject({
      cause: { kind: "failed", activity: "markPushed" },
    });
    expect(count(taskId, "openPullRequest")).toBe(0);
    expect(names(taskId).slice(-3)).toEqual([...EXIT, "reconcileTaskPr"]);
  });

  it("keeps the worktree when the sandbox's removal is unconfirmed", async () => {
    const { taskId, workflowId } = await start(0, {
      runVerify: { kind: "exit", exit: { kind: "left", via: "ended", status: "cancelled" } },
      releaseTaskSandbox: { kind: "unconfirmed" },
    });

    expect(await result(workflowId)).toBe("ended");
    expect(names(taskId).slice(-1)).toEqual(["releaseTaskSandbox"]);
    expect(count(taskId, "teardownTaskWorktree")).toBe(0);
  });

  it("leaves a task a successor holds without cleaning anything up", async () => {
    const { taskId, workflowId } = await start(0, {
      publishTree: { kind: "exit", exit: { kind: "left", via: "moved", status: "executing" } },
    });

    expect(await result(workflowId)).toBe("skipped");
    expect(names(taskId)).toEqual(upTo("publishTree"));
  });

  it("parks at pending_fix when a lost hand-back is found handed off, touching nothing else", async () => {
    const { taskId, workflowId, token } = await start(
      0,
      { handBackForFix: { kind: "throw" } },
      {
        decision: "hand_back",
        failureExit: { kind: "left", via: "moved", status: "executing" },
        handOff: "handed_off",
      },
    );

    expect(await result(workflowId)).toBe("pending_fix");
    expect(names(taskId)).toEqual([
      ...TO_PRESUBMIT,
      ...attempts("handBackForFix"),
      "recordRunFailure",
      "readVerifyHandOff",
    ]);
    expect(argsOf(taskId, "readVerifyHandOff")).toEqual({
      taskId,
      token: await token(),
      fixPass: 0,
      handOff: "pending_fix",
    });
  });

  it("parks at pr_open when a lost PR record is found recorded", async () => {
    const { taskId, workflowId } = await start(
      0,
      { recordPrOpened: { kind: "throw" } },
      {
        failureExit: { kind: "left", via: "ended", status: "pr_open" },
        handOff: "handed_off",
      },
    );

    expect(await result(workflowId)).toBe("pr_open");
    expect(names(taskId)).toEqual([
      ...TO_PRESUBMIT,
      "markPushed",
      "openPullRequest",
      ...attempts("recordPrOpened"),
      "recordRunFailure",
      "readVerifyHandOff",
    ]);
    expect(argsOf(taskId, "readVerifyHandOff")).toMatchObject({ handOff: "pr_open" });
  });

  it("cleans up a lost hand-back's task that ended before a fix pass took it", async () => {
    const { taskId, workflowId } = await start(
      0,
      { handBackForFix: { kind: "throw" } },
      {
        decision: "hand_back",
        failureExit: { kind: "left", via: "moved", status: "pending_fix" },
        handOff: "ended",
      },
    );

    expect(await result(workflowId)).toBe("ended");
    expect(names(taskId).slice(-3)).toEqual(["readVerifyHandOff", ...EXIT]);
    expect(count(taskId, "releaseTaskSandbox")).toBe(1);
  });

  it("records an activity's unrecorded failure by its type, then exits", async () => {
    const { taskId, workflowId, token } = await start(0, { createTaskSandbox: { kind: "throw" } });

    expect(await result(workflowId)).toBe("failed");
    expect(argsOf(taskId, "recordRunFailure")).toEqual({
      taskId,
      token: await token(),
      cause: { kind: "failed", activity: "createTaskSandbox", type: "Error" },
    });
    expect(names(taskId).slice(-2)).toEqual(EXIT);
  });

  it("fails the run once when an exit activity exhausts, without a second exit", async ({
    expect,
  }) => {
    const { taskId, workflowId } = await start(0, {
      openPullRequest: { kind: "exit", exit: { kind: "recorded", reason: "pr_open_failed" } },
      reconcileTaskPr: { kind: "throw" },
    });

    await expect(result(workflowId)).rejects.toThrow();
    expect(count(taskId, "releaseTaskSandbox")).toBe(1);
    expect(count(taskId, "teardownTaskWorktree")).toBe(1);
    expect(count(taskId, "reconcileTaskPr")).toBe(3);
    expect(count(taskId, "recordRunFailure")).toBe(0);
  });

  it("ends cancelled with no cleanup when the cancel arrives during the hand-back", async ({
    expect,
  }) => {
    const { taskId, workflowId } = await start(
      0,
      { handBackForFix: { kind: "sleep", ms: 2_000 } },
      { decision: "hand_back" },
    );
    const handle = flow.temporal.client.workflow.getHandle(workflowId);
    await until(() => names(taskId).includes("handBackForFix"), 15_000);

    await handle.cancel();

    await expect(handle.result()).rejects.toThrow();
    expect((await handle.describe()).status.name).toBe("CANCELLED");
    expect(names(taskId)).toEqual([...TO_PRESUBMIT, "handBackForFix"]);
  });

  it("on its own cancellation, records it, runs the exit, and ends cancelled", async ({
    expect,
  }) => {
    const { taskId, workflowId } = await start(0, { runVerify: { kind: "until_cancelled" } });
    const handle = flow.temporal.client.workflow.getHandle(workflowId);
    await until(
      async () => (await handle.query(codingVerifyStateQuery)).phase === "verifying",
      15_000,
    );
    await until(() => names(taskId).includes("runVerify"), 15_000);

    await handle.cancel();

    await expect(handle.result()).rejects.toThrow();
    expect((await handle.describe()).status.name).toBe("CANCELLED");
    expect(argsOf(taskId, "recordRunFailure")).toMatchObject({ cause: { kind: "cancelled" } });
    expect(names(taskId).slice(-2)).toEqual(EXIT);
  });
});
