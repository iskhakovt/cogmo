/**
 * The writes that hand a coding task on, retried, on the dev server against
 * the file's database: each one's first attempt either fails before its
 * commit or commits and loses its result, and the task still advances once
 * with its event owed once; one that never succeeds fails the task and frees
 * its lane. The writes and the credentials gate are the real activities; the
 * sessions, the suite, the push and the PR's create are fakes.
 */

import { randomUUID } from "node:crypto";
import type { Octokit } from "@octokit/rest";
import { WorkflowFailedError } from "@temporalio/client";
import { sql as dsql, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import * as schema from "../../db/schemas.js";
import { type Transaction, type Transactor, transactor } from "../../db/transactor.js";
import { buildCodingTaskCliDoneEvent, buildCodingTaskStartEvent } from "../../temporal/events.js";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { type FlowHarness, startFlowHarness, until } from "../../temporal/test/harness.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import {
  fakeCodingSandbox,
  identitySecrets,
  idlePresubmitDeps,
  insertCodingTaskAt,
  REFUSED_PRESUBMIT_VERDICT,
} from "../../test/coding-fixtures.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import type { CodingBackend } from "./backend.js";
import { RECORD_PR_OPENED_TIMEOUT_MS } from "./github-budgets.js";
import type { PresubmitDecision } from "./presubmit-stage.js";
import { NULL_EXECUTE_STREAM, NULL_PLAN_STREAM } from "./progress-stream.js";
import { type CodingTaskStatus, DrizzleCodingStore } from "./store/index.js";
import { type CodingTaskActivities, createCodingTaskActivities } from "./task-activities.js";
import { codingTaskFunctions } from "./task-functions.js";

const BRANCH_SHA = "a".repeat(40);
const PR_NUMBER = 7;
/** Longer than a cancel takes to reach a heartbeating activity, so a hung read ends by its abort. */
const REQUEST_TIMEOUT_MS = 55_000;
const ASSIGNMENT = { type: "host-path", branch: "cogmo/t", worktreePath: "/worktrees/t" } as const;

/** Where the connection drops in a task's move to `to`. */
interface Fault {
  to: CodingTaskStatus;
  when: "before_commit" | "after_commit";
  /** The attempts still to fail. */
  remaining: number;
}

const faults = new Map<string, Fault>();
/** Transactions that commit and whose caller never learns it. */
const lost = new WeakSet<Transaction>();
/** Each task's moves that matched its row, faulted ones included. */
const moves = new Map<string, CodingTaskStatus[]>();

function dropOn(tx: Transaction, taskId: string, to: CodingTaskStatus): void {
  moves.set(taskId, [...(moves.get(taskId) ?? []), to]);
  const fault = faults.get(taskId);
  if (fault === undefined || fault.to !== to || fault.remaining === 0) return;
  fault.remaining--;
  if (fault.when === "before_commit") throw new Error("connection dropped");
  lost.add(tx);
}

class DroppingStore extends DrizzleCodingStore {
  override async transitionTaskStatus(
    ...args: Parameters<DrizzleCodingStore["transitionTaskStatus"]>
  ): ReturnType<DrizzleCodingStore["transitionTaskStatus"]> {
    const moved = await super.transitionTaskStatus(...args);
    const [tx, taskId, , to] = args;
    if (moved.kind === "transitioned") dropOn(tx, taskId, to);
    return moved;
  }

  override async transitionTaskPendingFix(
    ...args: Parameters<DrizzleCodingStore["transitionTaskPendingFix"]>
  ): ReturnType<DrizzleCodingStore["transitionTaskPendingFix"]> {
    const moved = await super.transitionTaskPendingFix(...args);
    const [tx, taskId] = args;
    if (moved.kind === "transitioned") dropOn(tx, taskId, "pending_fix");
    return moved;
  }
}

let flow: FlowHarness;
let pg: ReturnType<typeof postgres>;
let runInTx: Transactor;
const store = new DrizzleCodingStore();
const secretsStore = identitySecrets();
/** What `runPresubmit` decides for the running test. */
let decision: PresubmitDecision = "proceed";
/** The exit's cleanup calls, by task. */
const cleanups: Array<{ taskId: string; name: string }> = [];

/** Told of each PR read when the running test has every read hang until it is aborted. */
let onHungRead: (() => void) | null = null;

/** A partial client: `recordPrOpened` calls `pulls.get` alone. */
function octokit(): Octokit {
  return {
    pulls: {
      get: async ({ request: { signal } }: { request: { signal: AbortSignal } }) => {
        if (onHungRead !== null) {
          onHungRead();
          await new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          );
        }
        return {
          data: {
            number: PR_NUMBER,
            html_url: `https://github.com/example/fixture/pull/${PR_NUMBER}`,
            created_at: "2026-12-21T10:00:00Z",
            head: { sha: BRANCH_SHA },
          },
        };
      },
    },
  } as unknown as Octokit;
}

beforeAll(async () => {
  pg = postgres(fileDatabaseUrl(), { max: 4 });
  runInTx = transactor(drizzle(pg, { schema }));
  const dropping: Transactor = async (cb) => {
    let ran: Transaction | undefined;
    const value = await runInTx((tx) => {
      ran = tx;
      return cb(tx);
    });
    if (ran !== undefined && lost.has(ran)) throw new Error("connection dropped at commit");
    return value;
  };
  const real = createCodingTaskActivities({
    runInTx: dropping,
    store: new DroppingStore(),
    owedEvents: new DrizzleOwedEventStore(),
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
    planStream: () => NULL_PLAN_STREAM,
    executeStream: () => NULL_EXECUTE_STREAM,
    sandbox: fakeCodingSandbox().sandbox,
    backend: mock<CodingBackend>(),
    secretsStore,
    devbaseImage: "ignored",
    defaultResourceLimits: { cpus: 1, memory_bytes: 1 << 30, pids: 64 },
    taskTtlMs: 60_000,
    worktreesDir: "/worktrees",
    askpassBaseDir: "/askpass",
    presubmit: idlePresubmitDeps(),
    octokitFactory: octokit,
    githubRequestTimeoutMs: REQUEST_TIMEOUT_MS,
  });
  const activities: CodingTaskActivities = {
    ...real,
    allocateTaskWorktree: async () => ({ ok: true, value: "allocated" }),
    ensureTaskImage: async () => undefined,
    createTaskSandbox: async ({ taskId }) => ({
      ok: true,
      value: { taskId, containerRowId: "row-1", dockerId: "docker-1" },
    }),
    runPlanSession: async ({ taskId, token }) => {
      await runInTx((tx) => store.setOwnedTaskFields(tx, taskId, token, { plan: "1. step" }));
      return { ok: true, value: "completed" };
    },
    runVerify: async () => ({ ok: true, value: "passed" }),
    stageTree: async () => ({ ok: true, value: { sha: BRANCH_SHA } }),
    publishTree: async () => ({ ok: true, value: { branchSha: BRANCH_SHA } }),
    releaseVerifySandbox: async () => ({ ok: true, value: "released" }),
    runPresubmit: async ({ taskId, token, fixPass }) => {
      if (decision === "hand_back") {
        await runInTx((tx) =>
          store.setTaskPresubmitVerdict(tx, taskId, {
            ...REFUSED_PRESUBMIT_VERDICT,
            runId: token,
            fixPass,
          }),
        );
      }
      return { ok: true, value: decision };
    },
    openPullRequest: async () => ({ ok: true, value: { prNumber: PR_NUMBER } }),
    reconcileTaskPr: async () => ({ prNumber: null }),
    releaseTaskSandbox: async ({ taskId }) => {
      cleanups.push({ taskId, name: "releaseTaskSandbox" });
      return "removed";
    },
    teardownTaskWorktree: async ({ taskId }) => {
      cleanups.push({ taskId, name: "teardownTaskWorktree" });
      return "no_worktree";
    },
  };
  flow = await startFlowHarness(codingTaskFunctions(), FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  await flow?.close();
  await pg?.end();
});

beforeEach(() => {
  decision = "proceed";
  onHungRead = null;
});

/** A queued task whose gate clears in the plan run, so its park owes `plan-approved`. */
async function automatedTask(): Promise<string> {
  return runInTx(async (tx) => {
    const repo = await store
      .insertRepo(tx, {
        name: `hand-on-${randomUUID()}`,
        localPath: "/srv/repo",
        defaultBranch: "main",
        remoteUrl: "https://github.com/example/fixture.git",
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
      triggerSource: "evolution",
      triggerRef: "ref-1",
      backend: "claude",
    });
    return task.id;
  });
}

/** Emit the trigger and wait for the run it starts. */
async function ran(
  event: ReturnType<typeof buildCodingTaskStartEvent | typeof buildCodingTaskCliDoneEvent>,
  functionId: "coding-task-start" | "coding-task-verify",
): Promise<unknown> {
  (await flow.dispatcher.emit([event]))._unsafeUnwrap();
  const handle = flow.temporal.client.workflow.getHandle(`${functionId}:${event.id}`);
  await until(async () => {
    try {
      await handle.describe();
      return true;
    } catch {
      return false;
    }
  }, 15_000);
  return handle.result();
}

const planned = (taskId: string) => ran(buildCodingTaskStartEvent({ taskId }), "coding-task-start");
const verified = (taskId: string) =>
  ran(buildCodingTaskCliDoneEvent({ taskId, fixPass: 0 }), "coding-task-verify");

async function owedNames(taskId: string): Promise<string[]> {
  const rows = await runInTx((tx) =>
    tx
      .select({ name: dsql<string>`${owedEvents.event}->>'name'` })
      .from(owedEvents)
      .where(eq(dsql`${owedEvents.event}->'data'->>'taskId'`, taskId))
      .orderBy(owedEvents.id),
  );
  return rows.map((r) => r.name);
}

const row = async (taskId: string) =>
  expectDefined(await runInTx((tx) => store.getTask(tx, taskId)), "the task");

/** How often the task's row matched a move to `to`: twice when the first rolled back, once when it committed. */
const matched = (taskId: string, to: CodingTaskStatus) =>
  (moves.get(taskId) ?? []).filter((move) => move === to).length;

const cleaned = (taskId: string) => cleanups.filter((c) => c.taskId === taskId).map((c) => c.name);

describe.each([
  { when: "before_commit", matches: 2 },
  { when: "after_commit", matches: 1 },
] as const)("a hand-on write whose first attempt drops $when", ({ when, matches }) => {
  it("parks the plan once, plan-approved owed once", async () => {
    const taskId = await automatedTask();
    faults.set(taskId, { to: "awaiting_approval", when, remaining: 1 });

    expect(await planned(taskId)).toBe("awaiting_approval");

    expect(await row(taskId)).toMatchObject({ status: "awaiting_approval", failureReason: null });
    expect(await owedNames(taskId)).toEqual(["coding/task/plan-approved"]);
    expect(matched(taskId, "awaiting_approval")).toBe(matches);
    expect(cleaned(taskId)).toEqual([]);
  });

  it("hands a refused task back once, presubmit-refused owed once", async () => {
    decision = "hand_back";
    const taskId = await insertCodingTaskAt(runInTx, store, "pending_verify", ASSIGNMENT);
    faults.set(taskId, { to: "pending_fix", when, remaining: 1 });

    expect(await verified(taskId)).toBe("pending_fix");

    expect(await row(taskId)).toMatchObject({ status: "pending_fix", presubmitFixPasses: 1 });
    expect(await owedNames(taskId)).toEqual(["coding/task/presubmit-refused"]);
    expect(matched(taskId, "pending_fix")).toBe(matches);
    expect(cleaned(taskId)).toEqual([]);
  });

  it.each(["pushed", "pr_open"] as const)(
    "publishes the task once through a drop at %s, its event owed once",
    async (to) => {
      const taskId = await insertCodingTaskAt(runInTx, store, "pending_verify", ASSIGNMENT);
      faults.set(taskId, { to, when, remaining: 1 });

      expect(await verified(taskId)).toBe("pr_open");

      const task = await row(taskId);
      expect(task).toMatchObject({ status: "pr_open", failureReason: null });
      expect(task.prMetadata?.number).toBe(PR_NUMBER);
      expect(await owedNames(taskId)).toEqual(["coding/task/pr-opened"]);
      expect(matched(taskId, to)).toBe(matches);
      expect(cleaned(taskId)).toEqual([]);
    },
  );
});

describe("recordPrOpened's timeouts", () => {
  it("leave no time for a retry after an attempt times out", async () => {
    const taskId = await insertCodingTaskAt(runInTx, store, "pending_verify", ASSIGNMENT);
    const event = buildCodingTaskCliDoneEvent({ taskId, fixPass: 0 });
    await ran(event, "coding-task-verify");

    const { events } = await flow.temporal.client.workflow
      .getHandle(`coding-task-verify:${event.id}`)
      .fetchHistory();
    const scheduled = expectDefined(
      events
        ?.map((e) => e.activityTaskScheduledEventAttributes)
        .find((a) => a?.activityType?.name === "recordPrOpened"),
      "recordPrOpened's schedule",
    );
    expect(scheduled.retryPolicy?.maximumAttempts).toBe(5);
    expect(scheduled.startToCloseTimeout).toEqual(scheduled.scheduleToCloseTimeout);
    expect(Number(scheduled.scheduleToCloseTimeout?.seconds)).toBe(
      RECORD_PR_OPENED_TIMEOUT_MS / 1000,
    );
  });
});

describe("an operator's cancel during recordPrOpened", () => {
  it("ends the run cancelled and the task run_terminated, not pr_open_failed", async () => {
    const taskId = await insertCodingTaskAt(runInTx, store, "pending_verify", ASSIGNMENT);
    const reading = new Promise<void>((resolve) => {
      onHungRead = resolve;
    });
    const event = buildCodingTaskCliDoneEvent({ taskId, fixPass: 0 });
    const run = ran(event, "coding-task-verify");
    const ended = expect(run).rejects.toThrow(WorkflowFailedError);

    await reading;
    await flow.temporal.client.workflow.getHandle(`coding-task-verify:${event.id}`).cancel();

    await ended;
    expect(await row(taskId)).toMatchObject({ status: "failed", failureReason: "run_terminated" });
    expect(await owedNames(taskId)).toEqual(["coding/task/failed"]);
    expect(cleaned(taskId)).toContain("releaseTaskSandbox");
  });
});

describe("a run's other retries", () => {
  it("reads the credentials again after a read that failed once", async () => {
    const taskId = await automatedTask();
    secretsStore.getSecret.mockRejectedValueOnce(new Error("connection dropped"));

    expect(await planned(taskId)).toBe("awaiting_approval");
    expect((await row(taskId)).failureReason).toBeNull();
  });

  it("fails the task, cleans up and frees the lane once a write is out of attempts", async () => {
    const taskId = await automatedTask();
    faults.set(taskId, { to: "awaiting_approval", when: "before_commit", remaining: 100 });

    expect(await planned(taskId)).toBe("failed");

    expect(matched(taskId, "awaiting_approval")).toBe(5);
    expect(await row(taskId)).toMatchObject({
      status: "failed",
      failureReason: "unexpected_error",
      failureDetail: "parkPlan failed: Error",
    });
    expect(await owedNames(taskId)).toEqual(["coding/task/failed"]);
    expect(cleaned(taskId)).toEqual(["releaseTaskSandbox", "teardownTaskWorktree"]);
    const lane = flow.temporal.client.workflow.getHandle(`lane:coding-task-start:${taskId}`);
    await until(async () => (await lane.describe()).status.name === "COMPLETED", 30_000);
  });
});
